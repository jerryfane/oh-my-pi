import * as fs from "node:fs";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import { hasFsCode } from "@oh-my-pi/pi-utils/fs-error";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { isPidAlive } from "@oh-my-pi/pi-utils/pid";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { DAEMON_RESTARTING, DAEMON_SHUTTING_DOWN } from "../daemon/client";
import { daemonDir, daemonEndpoint } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import type * as LiveProjectMove from "./live-project-move";
import { SESSION_LEASES_KIND, type MoveControl, type SessionOwnerInfo } from "./move-control";

export interface LeaseOwnerSnapshot {
	pid: number;
	profile: string;
}
export type LeaseReplyResult = boolean | boolean[] | LeaseOwnerSnapshot | null | undefined;
export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo; holder?: string } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } }
	| { method: "owner"; params: { profile: string; key: string } };
export type LeaseReply = { result: LeaseReplyResult } | { error: string; transient?: boolean };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string }
	| ({ type: "request" } & LeaseRequest)
	| ({ type: "asyncRequest"; id: string } & LeaseRequest)
	| { type: "ack"; id: string; error?: string }
	| { type: "close" };
export type LeaseWorkerEvent =
	| { type: "ready" }
	| { type: "asyncReply"; id: string; reply: LeaseReply }
	| { type: "control"; id: string; control: MoveControl }
	| { type: "lost"; error: string }
	| { type: "closed" };

const DEFAULT_WORKER_BOOT_TIMEOUT_MS = 20_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const WORKER_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_RECLAIM_GRACE_MS = 15_000;
/** Default bounded startup wait across daemon timeouts, restarts, and slow reaps (2.5 minutes). */
const DEFAULT_STARTUP_CLAIM_TIMEOUT_MS = 150_000;
/** Default grace period when the daemon reports another live PID holding the session (covers slow shutdown). */
const DEFAULT_LIVE_HOLDER_GRACE_MS = 15_000;
const DEFAULT_INITIAL_BACKOFF_MS = 100;
const DEFAULT_MAX_BACKOFF_MS = 2_000;

function testMsOverride(envKey: string, fallback: number): number {
	if (isBunTestRuntime()) {
		const override = Number(process.env[envKey]);
		if (Number.isFinite(override) && override > 0) return override;
	}
	return fallback;
}

function workerBootTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_WORKER_BOOT_TIMEOUT_MS", DEFAULT_WORKER_BOOT_TIMEOUT_MS);
}

function requestTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_REQUEST_TIMEOUT_MS", DEFAULT_REQUEST_TIMEOUT_MS);
}

function reclaimGraceMs(): number {
	return testMsOverride("OMP_TEST_LEASE_RECLAIM_GRACE_MS", DEFAULT_RECLAIM_GRACE_MS);
}

function startupClaimTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_STARTUP_TIMEOUT_MS", DEFAULT_STARTUP_CLAIM_TIMEOUT_MS);
}

function liveHolderGraceMsDefault(): number {
	return testMsOverride("OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS", DEFAULT_LIVE_HOLDER_GRACE_MS);
}

class TransientLeaseError extends Error {}

export type SessionLeaseClaimFailureReason = "held-by-live-process" | "timeout";

/** Structured error raised when a bounded startup lease claim fails closed. */
export class SessionLeaseClaimError extends Error {
	readonly key: string;
	readonly reason: SessionLeaseClaimFailureReason;
	readonly holderPid?: number;
	readonly elapsedMs: number;

	constructor(
		key: string,
		reason: SessionLeaseClaimFailureReason,
		options: { holderPid?: number; elapsedMs: number; detail?: string; cause?: unknown },
	) {
		const label = key.startsWith("session:") ? `Session ${key.slice(8)}` : `Lease ${key}`;
		const seconds = Math.max(1, Math.round(options.elapsedMs / 1_000));
		const message =
			reason === "held-by-live-process" && options.holderPid
				? `${label} is held by another live omp process (pid ${options.holderPid}) after waiting ${seconds}s.`
				: options.detail
					? `Could not claim ${label.toLowerCase()} after ${seconds}s: ${options.detail}.`
					: `Could not claim ${label.toLowerCase()} after ${seconds}s.`;
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SessionLeaseClaimError";
		this.key = key;
		this.reason = reason;
		this.holderPid = options.holderPid;
		this.elapsedMs = options.elapsedMs;
	}
}

export function isTransientLeaseError(error: unknown): boolean {
	return isTransientDaemonError(error);
}

function isRetryableClaimError(error: unknown): boolean {
	if (isTransientDaemonError(error)) return true;
	return error instanceof Error && error.message.startsWith("Another project move is in progress for ");
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.reject(new Error("Session lease claim aborted"));
	if (ms <= 0) return Promise.resolve();
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const onAbort = () => {
		clearTimeout(timer);
		reject(new Error("Session lease claim aborted"));
	};
	const timer = setTimeout(() => {
		signal?.removeEventListener("abort", onAbort);
		resolve();
	}, ms);
	timer.unref?.();
	signal?.addEventListener("abort", onAbort, { once: true });
	return promise;
}

function isTransientDaemonError(error: unknown): boolean {
	if (error instanceof TransientLeaseError) return true;
	if (
		hasFsCode(error, "ECONNRESET") ||
		hasFsCode(error, "EPIPE") ||
		hasFsCode(error, "ECONNREFUSED") ||
		hasFsCode(error, "ENOENT")
	) {
		return true;
	}
	if (!(error instanceof Error)) return false;
	const msg = error.message;
	return (
		msg === DAEMON_SHUTTING_DOWN ||
		msg === DAEMON_RESTARTING ||
		msg === "Session lease daemon connection was lost" ||
		msg === "Daemon connection closed" ||
		msg === "Daemon connection is unavailable" ||
		msg.startsWith("Daemon attach connection closed") ||
		msg.includes("closed the connection before the welcome") ||
		msg.includes("closed the connection during the hello")
	);
}

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, connection lost, handoff wait ms, worker ready]
	readonly #replies: MessagePort;
	readonly #ready = Promise.withResolvers<void>();
	#readySettled = false;
	readonly #pendingAsync = new Map<
		string,
		{ resolve: (value: LeaseReplyResult) => void; reject: (error: Error) => void }
	>();
	#controls: Promise<void> = Promise.resolve();
	#closed = false;
	#terminated = false;
	#terminateTimer: Timer | undefined;
	#hasFrozenMove = false;

	constructor(
		readonly endpoint: string,
		dir: string,
		tcp: string | undefined,
	) {
		const entry = workerHostEntry();
		this.#worker = entry
			? new Worker(entry, { type: "module", argv: [SESSION_LEASE_WORKER_ARG] })
			: new Worker(new URL("./lease-worker.ts", import.meta.url).href, { type: "module" });
		this.#worker.unref();
		const { port1, port2 } = new MessageChannel();
		this.#replies = port1;
		// Prevent unhandled rejection if the bridge closes before any async caller awaits `#ready.promise`.
		this.#ready.promise.catch(() => {});
		this.#worker.addEventListener("message", (event: MessageEvent<LeaseWorkerEvent>) => {
			const message = event.data;
			if (message.type === "ready") {
				if (!this.#readySettled) {
					this.#readySettled = true;
					this.#ready.resolve();
				}
				return;
			}
			if (message.type === "asyncReply") {
				const pending = this.#pendingAsync.get(message.id);
				if (!pending) return;
				this.#pendingAsync.delete(message.id);
				if ("error" in message.reply) {
					pending.reject(
						message.reply.transient
							? new TransientLeaseError(message.reply.error)
							: new Error(message.reply.error),
					);
				} else {
					pending.resolve(message.reply.result);
				}
				return;
			}
			if (message.type === "closed") {
				this.#terminateWorker();
				return;
			}
			if (message.type === "lost") this.close();
			else this.#controls = this.#controls.then(() => this.#apply(message.id, message.control));
		});
		this.#worker.addEventListener("close", () => {
			this.#terminated = true;
			this.close();
		});
		this.#worker.addEventListener("error", () => this.close());
		this.#worker.postMessage(
			{ type: "init", replies: port2, state: this.#state, dir, tcp } satisfies LeaseWorkerInput,
			[port2],
		);
	}

	#terminateWorker(): void {
		if (this.#terminated) return;
		this.#terminated = true;
		if (this.#terminateTimer) {
			clearTimeout(this.#terminateTimer);
			this.#terminateTimer = undefined;
		}
		this.#worker.terminate();
	}

	async #apply(id: string, control: MoveControl): Promise<void> {
		try {
			if (control.phase === "freeze") {
				for (const id of control.ids) {
					if (heldKeys.get(`session:${id}`)?.rawHolders) {
						throw new Error(`Session ${id} has an uncooperative session holder`);
					}
				}
				this.#hasFrozenMove = true;
			}
			// The runtime depends on storage. Load it in the claiming realm only on an inbound move.
			const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
			await applyMoveControl(control);
			if (control.phase === "thaw") this.#hasFrozenMove = false;
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id } satisfies LeaseWorkerInput);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id, error: detail } satisfies LeaseWorkerInput);
			else logger.error("Session move notification failed after the connection closed", { error: detail });
		}
	}

	close(options?: { timedOut?: boolean }): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		if (Atomics.load(this.#state, 3) === 0) {
			Atomics.store(this.#state, 3, -1);
			Atomics.notify(this.#state, 3);
		}
		const lostError = new TransientLeaseError("Session lease daemon connection was lost");
		if (!this.#readySettled) {
			this.#readySettled = true;
			this.#ready.reject(lostError);
		}
		for (const pending of this.#pendingAsync.values()) pending.reject(lostError);
		this.#pendingAsync.clear();
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#replies.close();
		if (!this.#terminated) {
			try {
				// Ask the worker to destroy its started native IpcConnections before terminating
				// so the daemon sees EOF immediately instead of holding leaked sockets until exit.
				this.#worker.postMessage({ type: "close" } satisfies LeaseWorkerInput);
				this.#terminateTimer = setTimeout(() => this.#terminateWorker(), WORKER_CLOSE_TIMEOUT_MS).unref();
			} catch {
				this.#terminateWorker();
			}
		} else if (this.#terminateTimer) {
			clearTimeout(this.#terminateTimer);
			this.#terminateTimer = undefined;
		}
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
		if (!this.#hasFrozenMove) {
			const reclaimUntil = options?.timedOut ? Date.now() + reclaimGraceMs() : undefined;
			for (const held of heldKeys.values()) {
				if (held.client === this && held.managed && !held.error) {
					if (reclaimUntil !== undefined) {
						held.reclaimUntil = Math.max(held.reclaimUntil ?? 0, reclaimUntil);
					}
					// Keep `held.client = this` (lost) so writes still fail closed until
					// a successor daemon accepts re-enrollment.
					watchOffline(held, this.endpoint);
				}
			}
		}
	}

	/** The daemon connection is gone; the daemon dropped every claim made through it. */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) !== 0;
	}

	assertConnected(): void {
		if (this.lost) throw new Error("Session lease daemon connection was lost");
	}

	request(request: LeaseRequest): LeaseReplyResult {
		this.assertConnected();
		// Wait for cold Worker boot separately so Worker startup under load never consumes the RPC budget.
		if (Atomics.load(this.#state, 3) === 0) {
			const booted = Atomics.wait(this.#state, 3, 0, workerBootTimeoutMs());
			if (booted === "timed-out" || this.lost) {
				this.close({ timedOut: true });
				throw new TransientLeaseError(`Session lease ${request.method} timed out`);
			}
		}
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage({ type: "request", ...request } satisfies LeaseWorkerInput);
		if (Atomics.wait(this.#state, 0, seen, requestTimeoutMs()) === "timed-out") {
			const handoff = Atomics.load(this.#state, 2);
			if (!handoff || Atomics.wait(this.#state, 0, seen, handoff) === "timed-out") {
				// The daemon could still have acquired a lease. Closing its connection reclaims it.
				this.close({ timedOut: true });
				throw new TransientLeaseError(`Session lease ${request.method} timed out`);
			}
		}
		const reply: LeaseReply | undefined = receiveMessageOnPort(this.#replies)?.message;
		if (!reply) throw new TransientLeaseError("Session lease daemon connection was lost");
		if ("error" in reply) {
			if (reply.transient) throw new TransientLeaseError(reply.error);
			throw new Error(reply.error);
		}
		return reply.result;
	}

	async #waitForReadyAsync(signal?: AbortSignal): Promise<void> {
		if (Atomics.load(this.#state, 3) === 1) return;
		this.assertConnected();
		if (signal?.aborted) throw new Error("Session lease claim aborted");
		const bootTimeout = workerBootTimeoutMs();
		const { promise: guard, reject } = Promise.withResolvers<never>();
		const onAbort = () => reject(new Error("Session lease claim aborted"));
		const timer = setTimeout(() => {
			this.close({ timedOut: true });
			reject(new TransientLeaseError("Session lease worker startup timed out"));
		}, bootTimeout);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			await Promise.race([this.#ready.promise, guard]);
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener("abort", onAbort);
		}
	}

	async requestAsync(
		request: LeaseRequest,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<LeaseReplyResult> {
		this.assertConnected();
		const signal = options?.signal;
		await this.#waitForReadyAsync(signal);
		this.assertConnected();
		if (signal?.aborted) throw new Error("Session lease claim aborted");

		const id = crypto.randomUUID();
		const timeout = options?.timeoutMs ?? requestTimeoutMs();
		Atomics.store(this.#state, 2, 0);

		const { promise, resolve, reject } = Promise.withResolvers<LeaseReplyResult>();
		let timer: Timer | undefined;
		let extendedForHandoff = false;
		const cleanup = () => {
			if (timer) {
				clearTimeout(timer);
				timer = undefined;
			}
			signal?.removeEventListener("abort", onAbort);
			this.#pendingAsync.delete(id);
		};
		const settleResolve = (value: LeaseReplyResult) => {
			cleanup();
			resolve(value);
		};
		const settleReject = (error: Error) => {
			cleanup();
			reject(error);
		};
		const onAbort = () => settleReject(new Error("Session lease claim aborted"));
		const armTimeout = (ms: number) => {
			timer = setTimeout(() => {
				if (!extendedForHandoff) {
					const handoff = Atomics.load(this.#state, 2);
					if (handoff > 0) {
						extendedForHandoff = true;
						armTimeout(handoff);
						return;
					}
				}
				this.close({ timedOut: true });
				settleReject(new TransientLeaseError(`Session lease ${request.method} timed out`));
			}, ms);
			timer.unref?.();
		};

		this.#pendingAsync.set(id, { resolve: settleResolve, reject: settleReject });
		signal?.addEventListener("abort", onAbort, { once: true });
		armTimeout(timeout);
		try {
			this.#worker.postMessage({ type: "asyncRequest", id, ...request } satisfies LeaseWorkerInput);
		} catch (error) {
			settleReject(error instanceof Error ? error : new TransientLeaseError(String(error)));
		}
		return promise;
	}
}

const bridges = new Map<string, LeaseBridge>();
function daemonTarget() {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, tcp };
}

function bridge({ endpoint, socket, tcp } = daemonTarget()): LeaseBridge | undefined {
	const existing = bridges.get(endpoint);
	if (existing) {
		if (!existing.lost) return existing;
		existing.close();
	}
	// The test runner must never reach the user's daemon, only one a test isolated via the env.
	if (!tcp && isBunTestRuntime() && !process.env[DAEMON_DIR_ENV]) return undefined;
	// No daemon to probe; avoid even creating a thread in an offline Unix process.
	if (!tcp && process.platform !== "win32" && !fs.lstatSync(socket, { throwIfNoEntry: false })) return undefined;
	const client = new LeaseBridge(endpoint, daemonDir(), tcp);
	bridges.set(endpoint, client);
	return client;
}

export interface LeaseHandle {
	assertHeld(): void;
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	holder?: string;
	session?: SessionOwnerInfo;
	client?: LeaseBridge;
	share: boolean;
	managed: boolean;
	refs: number;
	rawHolders: number;
	reclaimUntil?: number;
	error?: Error;
}
const heldKeys = new Map<string, HeldLease>();
const offline = new Map<HeldLease, string>();
// A managed descriptor can outlive the session's initial offline registration.
// A refused enrollment must also stop that descriptor from writing unlocked.
const failedProfiles = new Map<string, Set<HeldLease>>();
let retry: Timer | undefined;

function stopEmptyRetry(): void {
	if (!offline.size && retry) {
		clearInterval(retry);
		retry = undefined;
	}
}

function failEnrollment(lease: HeldLease, error: unknown): void {
	lease.error = error instanceof Error ? error : new Error(String(error));
	let failed = failedProfiles.get(lease.profile);
	if (!failed) failedProfiles.set(lease.profile, (failed = new Set()));
	failed.add(lease);
	logger.error("Could not enroll an offline session lease", { error: lease.error.message });
}

function enrollOffline(client: LeaseBridge): void {
	for (const [lease, endpoint] of offline) {
		if (endpoint !== client.endpoint) continue;
		try {
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session, holder: lease.holder },
			});
			if (granted === null) return; // Endpoint present but still no running daemon (or shutting down).
			if (!granted) {
				if (lease.reclaimUntil !== undefined && Date.now() < lease.reclaimUntil) {
					// Our own previous connection timed out and may still be reaping on an
					// overloaded or older daemon. Keep the lease in `offline` (writes remain
					// fail-closed via the lost client) and retry until the grace window expires.
					continue;
				}
				throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			}
			lease.reclaimUntil = undefined;
			lease.client = client;
		} catch (error) {
			if (isTransientDaemonError(error)) {
				if (client.lost) client.close();
				return;
			}
			failEnrollment(lease, error);
		}
		offline.delete(lease);
	}
	stopEmptyRetry();
}

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	// A CLI can start its daemon lazily, after a draft has already opened.
	// Idle drafts have no later append on which to notice that transition.
	if (!retry)
		retry = setInterval(() => {
			const target = daemonTarget();
			try {
				const client = bridge(target);
				if (client) enrollOffline(client);
			} catch (error) {
				if (isTransientDaemonError(error)) return;
				for (const [pending, address] of offline) {
					if (address !== target.endpoint) continue;
					failEnrollment(pending, error);
					offline.delete(pending);
				}
				stopEmptyRetry();
			}
		}, 500).unref();
}

function hasLostOfflineLease(profile: string): boolean {
	for (const lease of offline.keys()) {
		if (lease.profile === profile && lease.client?.lost) return true;
	}
	return false;
}

function tryReenrollLost(lease: HeldLease): void {
	if (!lease.managed || !lease.client?.lost) return;
	// Ensure the lost bridge has run close() so managed leases are queued in `offline`
	// and removed from `bridges` even before the worker's async "lost" message is pumped.
	lease.client.close();
	if (!offline.has(lease)) return;
	const target = daemonTarget();
	if (offline.get(lease) !== target.endpoint) return;
	const fresh = bridge(target);
	if (fresh && !fresh.lost) enrollOffline(fresh);
}

async function enrollOfflineAsync(
	client: LeaseBridge,
	options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<void> {
	for (const [lease, endpoint] of Array.from(offline)) {
		if (endpoint !== client.endpoint || !offline.has(lease)) continue;
		try {
			const granted = await client.requestAsync(
				{
					method: "claim",
					params: { profile: lease.profile, key: lease.key, session: lease.session, holder: lease.holder },
				},
				options,
			);
			if (granted === null) return;
			if (!granted) {
				if (lease.reclaimUntil !== undefined && Date.now() < lease.reclaimUntil) {
					continue;
				}
				throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
			}
			lease.reclaimUntil = undefined;
			lease.client = client;
		} catch (error) {
			if (options?.signal?.aborted) throw error;
			if (isTransientDaemonError(error)) {
				if (client.lost) client.close();
				return;
			}
			failEnrollment(lease, error);
		}
		offline.delete(lease);
	}
	stopEmptyRetry();
}

function createLeaseHandle(profile: string, key: string, claim: HeldLease, raw: boolean): LeaseHandle {
	if (raw) claim.rawHolders++;
	let released = false;
	return {
		assertHeld: () => {
			assertProfile(profile);
			tryReenrollLost(claim);
			assertProfile(profile);
			claim.client?.assertConnected();
		},
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (--claim.refs !== 0) return;
			heldKeys.delete(key);
			if (offline.delete(claim)) stopEmptyRetry();
			if (claim.error) {
				const failed = failedProfiles.get(profile)!;
				failed.delete(claim);
				if (!failed.size) failedProfiles.delete(profile);
			}
			// A lost connection already released the claim daemon-side.
			if (claim.client && !claim.client.lost) {
				try {
					claim.client.request({ method: "release", params: { profile, key } });
				} catch (error) {
					if (!isTransientDaemonError(error)) throw error;
					if (claim.client.lost) claim.client.close();
				}
			}
		},
	};
}

function assertProfile(profile: string): void {
	const failed = failedProfiles.get(profile);
	if (failed) throw failed.values().next().value!.error;
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{ share, session, managed }: { share: boolean; session?: SessionOwnerInfo; managed?: boolean },
): LeaseHandle | null {
	assertProfile(profile);
	let held = heldKeys.get(key);
	if (held) {
		if (!share || !held.share || held.profile !== profile) return null;
		if (managed) held.managed = true;
		tryReenrollLost(held);
		assertProfile(profile);
		held.client?.assertConnected();
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && !held.client && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = bridge(target);
		if (client && offline.size) {
			enrollOffline(client);
			assertProfile(profile);
		}
		if (hasLostOfflineLease(profile)) {
			throw new Error("Session lease daemon connection was lost");
		}
		const holder = share ? crypto.randomUUID() : undefined;
		const granted = client?.request({ method: "claim", params: { profile, key, session, holder } });
		if (granted === false) return null;
		held = {
			key,
			profile,
			holder,
			session,
			client: granted === true ? client : undefined,
			refs: 1,
			rawHolders: 0,
			share,
			managed: Boolean(managed),
		};
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	return createLeaseHandle(profile, key, held, session !== undefined && !managed);
}

export interface ClaimLeaseRetryOptions {
	share: boolean;
	session?: SessionOwnerInfo;
	managed?: boolean;
	/** Total bounded wait budget across timeouts, daemon restarts, and slow reaps (default: 150_000ms). */
	timeoutMs?: number;
	/**
	 * Grace window while another provably live PID holds the key (e.g. an old process flushing
	 * exit diagnostics before exiting). Once that PID exits, waiting continues up to `timeoutMs`.
	 */
	liveHolderGraceMs?: number;
	initialBackoffMs?: number;
	maxBackoffMs?: number;
	attemptTimeoutMs?: number;
	signal?: AbortSignal;
	checkPidAlive?: (pid: number) => boolean;
}

async function probeLeaseOwnerAsync(
	client: LeaseBridge,
	profile: string,
	key: string,
	options?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<LeaseOwnerSnapshot | null> {
	if (client.lost) return null;
	try {
		const result = await client.requestAsync({ method: "owner", params: { profile, key } }, options);
		if (result && typeof result === "object" && !Array.isArray(result) && "pid" in result && "profile" in result) {
			return result;
		}
		return null;
	} catch (error) {
		if (options?.signal?.aborted) throw error;
		// Older daemons do not implement `owner`, or the connection dropped concurrently.
		return null;
	}
}

/**
 * Acquire a lease asynchronously with bounded exponential backoff across transient daemon errors,
 * timeouts, restarts, slow-releasing previous holders, and slow daemon connection reaps.
 * Fails closed with {@link SessionLeaseClaimError} only when another provably live process keeps
 * holding the key past `liveHolderGraceMs` or when the total bounded `timeoutMs` budget expires.
 */
export async function claimLeaseWithRetry(
	profile: string,
	key: string,
	options: ClaimLeaseRetryOptions,
): Promise<LeaseHandle> {
	const { share, session, managed, signal } = options;
	const timeoutMs = options.timeoutMs ?? startupClaimTimeoutMs();
	const liveHolderGraceMs = Math.min(options.liveHolderGraceMs ?? liveHolderGraceMsDefault(), timeoutMs);
	const initialBackoffMs = options.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS;
	const maxBackoffMs = options.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS;
	const checkAlive = options.checkPidAlive ?? isPidAlive;
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	// Reuse one holder secret across retry attempts so a timed-out attempt whose claim actually
	// landed on the daemon can be reclaimed cleanly on the successor connection.
	const holder = share ? crypto.randomUUID() : undefined;
	const raw = session !== undefined && !managed;
	let backoffMs = initialBackoffMs;
	let attempt = 0;
	let lastLogAt = 0;
	let liveHolderSince: number | undefined;
	let lastError: unknown;
	let lastHolderPid: number | undefined;

	const maybeLogWait = (reason: "transient" | "held" | "reaping", detail?: string) => {
		const now = Date.now();
		if (attempt === 1 || now - lastLogAt >= 5_000) {
			lastLogAt = now;
			logger.warn("Waiting to claim session lease", {
				key,
				attempt,
				elapsedMs: now - startedAt,
				reason,
				holderPid: lastHolderPid,
				detail,
			});
		}
	};

	const nextDelay = (remainingMs: number): number => {
		const jittered = Math.round(backoffMs * (0.85 + Math.random() * 0.3));
		backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
		return Math.max(10, Math.min(jittered, remainingMs));
	};

	for (;;) {
		if (signal?.aborted) throw new Error("Session lease claim aborted");
		assertProfile(profile);
		attempt++;

		const existing = heldKeys.get(key);
		if (existing) {
			if (share && existing.share && existing.profile === profile) {
				if (managed) existing.managed = true;
				if (existing.client?.lost) {
					if (!existing.managed) {
						existing.client.assertConnected();
					}
					existing.client.close();
					const target = daemonTarget();
					const fresh = bridge(target);
					if (fresh && !fresh.lost) {
						const remaining = deadline - Date.now();
						const perAttempt = Math.min(options.attemptTimeoutMs ?? requestTimeoutMs(), Math.max(250, remaining));
						await enrollOfflineAsync(fresh, { timeoutMs: perAttempt, signal });
						assertProfile(profile);
					}
					if (existing.client?.lost) {
						const now = Date.now();
						if (now >= deadline) {
							throw new SessionLeaseClaimError(key, "timeout", {
								elapsedMs: now - startedAt,
								detail: "daemon connection remained unavailable",
							});
						}
						maybeLogWait("transient", "re-enrolling lost lease");
						await sleepAbortable(nextDelay(deadline - now), signal);
						continue;
					}
				}
				if (session && managed && existing.refs === existing.rawHolders) {
					updateSessionOwner(profile, session);
				}
				existing.refs++;
				if (managed && !existing.client && !offline.has(existing)) {
					watchOffline(existing, daemonTarget().endpoint);
				}
				return createLeaseHandle(profile, key, existing, raw);
			}
			// Incompatible local holder (e.g. in-process GC reservation): wait up to liveHolderGraceMs.
			const now = Date.now();
			liveHolderSince ??= now;
			lastHolderPid = process.pid;
			if (now - liveHolderSince >= liveHolderGraceMs || now >= deadline) {
				throw new SessionLeaseClaimError(key, "held-by-live-process", {
					holderPid: process.pid,
					elapsedMs: now - startedAt,
				});
			}
			maybeLogWait("held", "held by incompatible local reservation");
			const remaining = Math.min(deadline - now, liveHolderSince + liveHolderGraceMs - now);
			await sleepAbortable(nextDelay(remaining), signal);
			continue;
		}

		const target = daemonTarget();
		const client = bridge(target);
		if (!client) {
			const offlineHeld: HeldLease = {
				key,
				profile,
				holder,
				session,
				client: undefined,
				refs: 1,
				rawHolders: 0,
				share,
				managed: Boolean(managed),
			};
			heldKeys.set(key, offlineHeld);
			if (key.startsWith("session:") || managed) watchOffline(offlineHeld, target.endpoint);
			return createLeaseHandle(profile, key, offlineHeld, raw);
		}

		const attemptRemaining = deadline - Date.now();
		const perAttempt = Math.min(options.attemptTimeoutMs ?? requestTimeoutMs(), Math.max(250, attemptRemaining));
		try {
			if (offline.size) {
				await enrollOfflineAsync(client, { timeoutMs: perAttempt, signal });
				assertProfile(profile);
			}
			if (hasLostOfflineLease(profile)) {
				throw new TransientLeaseError("Session lease daemon connection was lost");
			}
			const granted = await client.requestAsync(
				{ method: "claim", params: { profile, key, session, holder } },
				{ timeoutMs: perAttempt, signal },
			);
			if (granted === true || granted === null) {
				// Re-check heldKeys in case another async caller in this realm won the same key during await.
				const raced = heldKeys.get(key);
				if (raced) {
					if (granted === true && !client.lost) {
						void client.requestAsync({ method: "release", params: { profile, key } }).catch(() => {});
					}
					if (share && raced.share && raced.profile === profile) {
						if (managed) raced.managed = true;
						raced.refs++;
						return createLeaseHandle(profile, key, raced, raw);
					}
					continue;
				}
				const held: HeldLease = {
					key,
					profile,
					holder,
					session,
					client: granted === true ? client : undefined,
					refs: 1,
					rawHolders: 0,
					share,
					managed: Boolean(managed),
				};
				heldKeys.set(key, held);
				if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
				return createLeaseHandle(profile, key, held, raw);
			}
			// `granted === false`: held by another connection on the daemon.
			const owner = await probeLeaseOwnerAsync(client, profile, key, {
				timeoutMs: Math.min(perAttempt, 2_000),
				signal,
			});
			const now = Date.now();
			const ownerIsLiveOther = owner !== null && owner.pid > 0 && owner.pid !== process.pid && checkAlive(owner.pid);
			lastHolderPid = owner?.pid;
			if (ownerIsLiveOther) {
				liveHolderSince ??= now;
				if (now - liveHolderSince >= liveHolderGraceMs || now >= deadline) {
					throw new SessionLeaseClaimError(key, "held-by-live-process", {
						holderPid: owner.pid,
						elapsedMs: now - startedAt,
					});
				}
				maybeLogWait("held", `held by pid ${owner.pid}`);
				const remaining = Math.min(deadline - now, liveHolderSince + liveHolderGraceMs - now);
				await sleepAbortable(nextDelay(remaining), signal);
				continue;
			}
			// Holder is dead, our own stale connection, or unknown (older daemon): wait for reap up to full deadline.
			liveHolderSince = undefined;
			if (now >= deadline) {
				throw new SessionLeaseClaimError(key, "timeout", {
					holderPid: owner?.pid,
					elapsedMs: now - startedAt,
					detail: owner?.pid
						? `previous holder (pid ${owner.pid}) was not reaped by the daemon`
						: "lease remained held and was not reaped by the daemon",
				});
			}
			maybeLogWait(
				"reaping",
				owner?.pid ? `waiting for daemon to reap pid ${owner.pid}` : "waiting for daemon reap",
			);
			await sleepAbortable(nextDelay(deadline - now), signal);
		} catch (error) {
			if (error instanceof SessionLeaseClaimError || signal?.aborted) throw error;
			if (!isRetryableClaimError(error)) throw error;
			lastError = error;
			liveHolderSince = undefined;
			if (client.lost) client.close();
			const now = Date.now();
			const detail = error instanceof Error ? error.message : String(error);
			if (now >= deadline) {
				throw new SessionLeaseClaimError(key, "timeout", {
					elapsedMs: now - startedAt,
					detail,
					cause: lastError,
				});
			}
			maybeLogWait("transient", detail);
			await sleepAbortable(nextDelay(deadline - now), signal);
		}
	}
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	assertProfile(profile);
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	if (!held.client) {
		const client = bridge();
		if (client) {
			enrollOffline(client);
			assertProfile(profile);
		}
	} else {
		tryReenrollLost(held);
		assertProfile(profile);
	}
	held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	held.session = session;
}

/** This realm owns the session as a writer, not as a GC reservation. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share;
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = bridge();
			if (client && offline.size) enrollOffline(client);
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (heldKeys.has(`session:${id}`) || remote?.[index]) report.held.push(id);
		else if (failed) report.unknown.push(id);
	}
	return report;
}

export function isSessionLeaseHeld(id: string): boolean | null {
	const { held, unknown } = probeSessionLeases([id]);
	return unknown.length ? null : held.length !== 0;
}

/** Distribution smoke: exercise the bundled worker against the already-isolated, running daemon. */
export async function smokeTestSessionLeaseWorker(peer: DaemonClient): Promise<void> {
	const profile = getSessionsDir(daemonDir());
	const id = `smoke-${crypto.randomUUID()}`;
	const params = { profile, key: `session:${id}` };
	const lease = tryAcquireSessionLease(id, profile);
	if (!lease) throw new Error("Session lease worker smoke: first claim refused");
	try {
		const [held] = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] });
		if (!held) throw new Error("Session lease worker smoke: daemon did not see the worker's claim");
	} finally {
		lease.release();
	}
	if (!(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params))) {
		throw new Error("Session lease worker smoke: worker did not release its claim");
	}
	try {
		if (!probeSessionLeases([id], profile).held.includes(id)) {
			throw new Error("Session lease worker smoke: worker did not see the peer's claim");
		}
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
}
