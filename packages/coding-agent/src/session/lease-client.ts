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
import {
	PROJECT_MOVE_IN_PROGRESS_PREFIX,
	SESSION_LEASES_KIND,
	type MoveControl,
	type SessionOwnerInfo,
} from "./move-control";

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

const DEFAULT_SYNC_WORKER_BOOT_TIMEOUT_MS = 10_000;
const DEFAULT_SYNC_REQUEST_TIMEOUT_MS = 10_000;
const DEFAULT_ASYNC_WORKER_BOOT_TIMEOUT_MS = 20_000;
const DEFAULT_ASYNC_REQUEST_TIMEOUT_MS = 15_000;
const WORKER_CLOSE_TIMEOUT_MS = 2_000;
const DEFAULT_RECLAIM_GRACE_MS = 15_000;
/** Default bounded startup wait across daemon timeouts, restarts, and dead-PID slow reaps (2.5 minutes). */
const DEFAULT_STARTUP_CLAIM_TIMEOUT_MS = 150_000;
/**
 * Default grace window when `claim` returns `false` and the holder is another live process
 * (or unknown on a pre-PR daemon without `owner` RPC), covering slow shutdown before falling back
 * to the base `open-elsewhere` sibling flow.
 */
const DEFAULT_LIVE_HOLDER_GRACE_MS = 5_000;
const INITIAL_BACKOFF_MS = 100;
const MAX_BACKOFF_MS = 2_000;

function testMsOverride(envKey: string, fallback: number): number {
	if (isBunTestRuntime()) {
		const override = Number(process.env[envKey]);
		if (Number.isFinite(override) && override > 0) return override;
	}
	return fallback;
}

function syncWorkerBootTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_WORKER_BOOT_TIMEOUT_MS", DEFAULT_SYNC_WORKER_BOOT_TIMEOUT_MS);
}

function asyncWorkerBootTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_WORKER_BOOT_TIMEOUT_MS", DEFAULT_ASYNC_WORKER_BOOT_TIMEOUT_MS);
}

function syncRequestTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_REQUEST_TIMEOUT_MS", DEFAULT_SYNC_REQUEST_TIMEOUT_MS);
}

function asyncRequestTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_REQUEST_TIMEOUT_MS", DEFAULT_ASYNC_REQUEST_TIMEOUT_MS);
}

function reclaimGraceMs(): number {
	return testMsOverride("OMP_TEST_LEASE_RECLAIM_GRACE_MS", DEFAULT_RECLAIM_GRACE_MS);
}

function startupClaimTimeoutMs(): number {
	return testMsOverride("OMP_TEST_LEASE_STARTUP_TIMEOUT_MS", DEFAULT_STARTUP_CLAIM_TIMEOUT_MS);
}

function liveHolderGraceMs(): number {
	return testMsOverride("OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS", DEFAULT_LIVE_HOLDER_GRACE_MS);
}

class TransientLeaseError extends Error {}

/** Structured error raised when a bounded startup lease claim fails closed after exhausting its budget. */
export class SessionLeaseClaimError extends Error {
	readonly key: string;
	readonly reason = "timeout" as const;
	readonly holderPid?: number;
	readonly elapsedMs: number;

	constructor(key: string, options: { holderPid?: number; elapsedMs: number; detail?: string; cause?: unknown }) {
		const label = key.startsWith("session:") ? `Session ${key.slice(8)}` : `Lease ${key}`;
		const seconds = Math.max(1, Math.round(options.elapsedMs / 1_000));
		const message = options.detail
			? `Could not claim ${label.toLowerCase()} after ${seconds}s: ${options.detail}.`
			: `Could not claim ${label.toLowerCase()} after ${seconds}s.`;
		super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
		this.name = "SessionLeaseClaimError";
		this.key = key;
		this.holderPid = options.holderPid;
		this.elapsedMs = options.elapsedMs;
	}
}

function isRetryableClaimError(error: unknown): boolean {
	if (isTransientDaemonError(error)) return true;
	return error instanceof Error && error.message.startsWith(PROJECT_MOVE_IN_PROGRESS_PREFIX);
}

export function isTransientDaemonError(error: unknown): boolean {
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
	#activeAsync = 0;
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

	/** Ref the worker while any async request is awaiting boot or reply; an idle worker must not hold the process open. */
	#updateWorkerRef(): void {
		if (this.#closed || this.#terminated) return;
		if (this.#activeAsync > 0) this.#worker.ref();
		else this.#worker.unref();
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
		this.#activeAsync = 0;
		if (!this.#terminated) this.#worker.unref();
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
			const booted = Atomics.wait(this.#state, 3, 0, syncWorkerBootTimeoutMs());
			if (booted === "timed-out" || this.lost) {
				this.close({ timedOut: true });
				throw new TransientLeaseError(`Session lease ${request.method} timed out`);
			}
		}
		const seen = Atomics.load(this.#state, 0);
		Atomics.store(this.#state, 2, 0);
		this.#worker.postMessage({ type: "request", ...request } satisfies LeaseWorkerInput);
		if (Atomics.wait(this.#state, 0, seen, syncRequestTimeoutMs()) === "timed-out") {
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

	async #waitForReadyAsync(): Promise<void> {
		if (Atomics.load(this.#state, 3) === 1) return;
		this.assertConnected();
		const { promise: guard, reject } = Promise.withResolvers<never>();
		const timer = setTimeout(() => {
			this.close({ timedOut: true });
			reject(new TransientLeaseError("Session lease worker startup timed out"));
		}, asyncWorkerBootTimeoutMs());
		try {
			await Promise.race([this.#ready.promise, guard]);
		} finally {
			clearTimeout(timer);
		}
	}

	async requestAsync(request: LeaseRequest, timeoutMs = asyncRequestTimeoutMs()): Promise<LeaseReplyResult> {
		this.assertConnected();
		this.#activeAsync++;
		this.#updateWorkerRef();
		try {
			await this.#waitForReadyAsync();
			this.assertConnected();

			const id = crypto.randomUUID();
			Atomics.store(this.#state, 2, 0);

			const { promise, resolve, reject } = Promise.withResolvers<LeaseReplyResult>();
			let timer: Timer | undefined;
			let extendedForHandoff = false;
			const cleanup = () => {
				if (timer) {
					clearTimeout(timer);
					timer = undefined;
				}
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
			};

			this.#pendingAsync.set(id, { resolve: settleResolve, reject: settleReject });
			armTimeout(timeoutMs);
			try {
				this.#worker.postMessage({ type: "asyncRequest", id, ...request } satisfies LeaseWorkerInput);
			} catch (error) {
				settleReject(error instanceof Error ? error : new TransientLeaseError(String(error)));
			}
			return await promise;
		} finally {
			this.#activeAsync = Math.max(0, this.#activeAsync - 1);
			this.#updateWorkerRef();
		}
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

function applyOfflineClaimOutcome(
	lease: HeldLease,
	client: LeaseBridge,
	granted: LeaseReplyResult,
): "stop" | "keep" | "done" {
	if (granted === null) return "stop"; // Endpoint present but still no running daemon (or shutting down).
	if (!granted) {
		if (lease.reclaimUntil !== undefined && Date.now() < lease.reclaimUntil) {
			// Our own previous connection timed out and may still be reaping on an
			// overloaded or older daemon. Keep the lease in `offline` (writes remain
			// fail-closed via the lost client) and retry until the grace window expires.
			return "keep";
		}
		throw new Error(`Another writer holds ${lease.key}; cannot enroll an offline session`);
	}
	lease.reclaimUntil = undefined;
	lease.client = client;
	return "done";
}

function handleOfflineClaimError(lease: HeldLease, client: LeaseBridge, error: unknown): "stop" | "done" {
	if (isTransientDaemonError(error)) {
		if (client.lost) client.close();
		return "stop";
	}
	failEnrollment(lease, error);
	return "done";
}

function enrollOffline(client: LeaseBridge): void {
	for (const [lease, endpoint] of offline) {
		if (endpoint !== client.endpoint) continue;
		let outcome: "stop" | "keep" | "done";
		try {
			const granted = client.request({
				method: "claim",
				params: { profile: lease.profile, key: lease.key, session: lease.session, holder: lease.holder },
			});
			outcome = applyOfflineClaimOutcome(lease, client, granted);
		} catch (error) {
			outcome = handleOfflineClaimError(lease, client, error);
		}
		if (outcome === "stop") return;
		if (outcome === "keep") continue;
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

async function enrollOfflineAsync(client: LeaseBridge, timeoutMs: number): Promise<void> {
	for (const [lease, endpoint] of Array.from(offline)) {
		if (endpoint !== client.endpoint || !offline.has(lease)) continue;
		let outcome: "stop" | "keep" | "done";
		try {
			const granted = await client.requestAsync(
				{
					method: "claim",
					params: { profile: lease.profile, key: lease.key, session: lease.session, holder: lease.holder },
				},
				timeoutMs,
			);
			outcome = applyOfflineClaimOutcome(lease, client, granted);
		} catch (error) {
			outcome = handleOfflineClaimError(lease, client, error);
		}
		if (outcome === "stop") return;
		if (outcome === "keep") continue;
		offline.delete(lease);
	}
	stopEmptyRetry();
}

function registerHeldLease(
	profile: string,
	key: string,
	options: {
		holder?: string;
		session?: SessionOwnerInfo;
		client?: LeaseBridge;
		share: boolean;
		managed: boolean;
		endpoint: string;
	},
): HeldLease {
	const held: HeldLease = {
		key,
		profile,
		holder: options.holder,
		session: options.session,
		client: options.client,
		refs: 1,
		rawHolders: 0,
		share: options.share,
		managed: options.managed,
	};
	heldKeys.set(key, held);
	if (!held.client && (key.startsWith("session:") || options.managed)) watchOffline(held, options.endpoint);
	return held;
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
		held = registerHeldLease(profile, key, {
			holder,
			session,
			client: granted === true ? client : undefined,
			share,
			managed: Boolean(managed),
			endpoint: target.endpoint,
		});
	}
	return createLeaseHandle(profile, key, held, session !== undefined && !managed);
}

type OwnerProbeResult =
	| { status: "owner"; owner: LeaseOwnerSnapshot }
	| { status: "none" }
	| { status: "unsupported" }
	| { status: "transient"; error: unknown }
	| { status: "error" };

async function probeLeaseOwnerAsync(
	client: LeaseBridge,
	profile: string,
	key: string,
	timeoutMs: number,
): Promise<OwnerProbeResult> {
	if (client.lost) {
		return { status: "transient", error: new TransientLeaseError("Session lease daemon connection was lost") };
	}
	try {
		const result = await client.requestAsync({ method: "owner", params: { profile, key } }, timeoutMs);
		if (result === null) return { status: "none" };
		if (result && typeof result === "object" && !Array.isArray(result) && "pid" in result && "profile" in result) {
			return { status: "owner", owner: result };
		}
		return { status: "error" };
	} catch (error) {
		if (isTransientDaemonError(error) || client.lost) {
			return { status: "transient", error };
		}
		// Pre-PR #47 daemons (e.g. 19.5.1) fall through `SessionLeasesModule.call()` to the move-token
		// guard and reject `owner` with "No such move on this connection"; other daemons without
		// `owner` may reject with "Unknown session-leases method".
		if (
			error instanceof Error &&
			(error.message.includes("Unknown session-leases method") ||
				error.message.includes("No such move on this connection"))
		) {
			return { status: "unsupported" };
		}
		return { status: "error" };
	}
}

/**
 * Acquire a lease asynchronously with bounded exponential backoff across transient daemon errors,
 * timeouts, restarts, temporary project-move fences, slow-releasing previous holders, and slow
 * daemon connection reaps.
 *
 * Returns `null` (falling back to the base `open-elsewhere` sibling flow) when another live
 * process continues holding the key past the brief live-holder grace window (or on a pre-PR
 * daemon without the `owner` RPC). Throws {@link SessionLeaseClaimError} only when transient
 * daemon errors or an unreaped dead-PID lease exhaust the bounded startup budget.
 */
export async function claimLeaseWithRetry(
	profile: string,
	key: string,
	{ share, session, managed }: { share: boolean; session?: SessionOwnerInfo; managed?: boolean },
): Promise<LeaseHandle | null> {
	const timeoutMs = startupClaimTimeoutMs();
	const graceMs = Math.min(liveHolderGraceMs(), timeoutMs);
	const startedAt = Date.now();
	const deadline = startedAt + timeoutMs;
	// Reuse one holder secret across retry attempts so a timed-out attempt whose claim actually
	// landed on the daemon can be reclaimed cleanly on the successor connection.
	const holder = share ? crypto.randomUUID() : undefined;
	const raw = session !== undefined && !managed;
	let backoffMs = INITIAL_BACKOFF_MS;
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
		backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
		return Math.max(10, Math.min(jittered, remainingMs));
	};

	for (;;) {
		assertProfile(profile);
		attempt++;

		const existing = heldKeys.get(key);
		if (existing) {
			if (share && existing.share && existing.profile === profile) {
				if (managed) existing.managed = true;
				if (existing.client?.lost) {
					if (!existing.managed) existing.client.assertConnected();
					existing.client.close();
					const target = daemonTarget();
					const fresh = bridge(target);
					if (fresh && !fresh.lost) {
						const remaining = deadline - Date.now();
						const perAttempt = Math.min(asyncRequestTimeoutMs(), Math.max(250, remaining));
						await enrollOfflineAsync(fresh, perAttempt);
						assertProfile(profile);
					}
					if (existing.client?.lost) {
						const now = Date.now();
						if (now >= deadline) {
							throw new SessionLeaseClaimError(key, {
								elapsedMs: now - startedAt,
								detail: "daemon connection remained unavailable",
							});
						}
						maybeLogWait("transient", "re-enrolling lost lease");
						await Bun.sleep(nextDelay(deadline - now));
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
			// Incompatible local holder (e.g. in-process GC reservation): wait briefly, then fall back cleanly.
			const now = Date.now();
			liveHolderSince ??= now;
			lastHolderPid = process.pid;
			if (now - liveHolderSince >= graceMs || now >= deadline) return null;
			maybeLogWait("held", "held by incompatible local reservation");
			const remaining = Math.min(deadline - now, liveHolderSince + graceMs - now);
			await Bun.sleep(nextDelay(remaining));
			continue;
		}

		const target = daemonTarget();
		const client = bridge(target);
		if (!client) {
			const offlineHeld = registerHeldLease(profile, key, {
				holder,
				session,
				client: undefined,
				share,
				managed: Boolean(managed),
				endpoint: target.endpoint,
			});
			return createLeaseHandle(profile, key, offlineHeld, raw);
		}

		const perAttempt = Math.min(asyncRequestTimeoutMs(), Math.max(250, deadline - Date.now()));
		try {
			if (offline.size) {
				await enrollOfflineAsync(client, perAttempt);
				assertProfile(profile);
			}
			if (hasLostOfflineLease(profile)) {
				throw new TransientLeaseError("Session lease daemon connection was lost");
			}
			const granted = await client.requestAsync(
				{ method: "claim", params: { profile, key, session, holder } },
				perAttempt,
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
				const held = registerHeldLease(profile, key, {
					holder,
					session,
					client: granted === true ? client : undefined,
					share,
					managed: Boolean(managed),
					endpoint: target.endpoint,
				});
				return createLeaseHandle(profile, key, held, raw);
			}
			// `granted === false`: held by another connection on the daemon.
			const probe = await probeLeaseOwnerAsync(client, profile, key, Math.min(perAttempt, 2_000));
			if (probe.status === "transient") {
				throw probe.error;
			}
			const now = Date.now();
			const ownerPid = probe.status === "owner" ? probe.owner.pid : undefined;
			lastHolderPid = ownerPid;
			// Only spin past the brief live-holder grace window when we have positive evidence
			// that the holder is dead, our own stale connection, or already cleared. In every
			// other case (another live PID, foreign TCP PID, pre-PR daemon without `owner` RPC,
			// or any inconclusive probe rejection), wait at most `graceMs` and return `null`
			// so startup falls back cleanly to the base `open-elsewhere` sibling flow.
			const provablyReaping =
				probe.status === "none" ||
				(probe.status === "owner" &&
					ownerPid !== undefined &&
					ownerPid > 0 &&
					(ownerPid === process.pid || (!target.tcp && !isPidAlive(ownerPid))));
			if (!provablyReaping) {
				liveHolderSince ??= now;
				if (now - liveHolderSince >= graceMs || now >= deadline) return null;
				maybeLogWait(
					"held",
					ownerPid
						? `held by pid ${ownerPid}`
						: probe.status === "unsupported"
							? "held on daemon without owner inspection"
							: "held on daemon (owner probe inconclusive)",
				);
				const remaining = Math.min(deadline - now, liveHolderSince + graceMs - now);
				await Bun.sleep(nextDelay(remaining));
				continue;
			}
			// Holder is provably dead, our own stale connection, or just cleared: wait for reap up to full deadline.
			liveHolderSince = undefined;
			if (now >= deadline) {
				throw new SessionLeaseClaimError(key, {
					holderPid: ownerPid,
					elapsedMs: now - startedAt,
					detail: ownerPid
						? `previous holder (pid ${ownerPid}) was not reaped by the daemon`
						: "lease remained held and was not reaped by the daemon",
				});
			}
			maybeLogWait("reaping", ownerPid ? `waiting for daemon to reap pid ${ownerPid}` : "waiting for daemon reap");
			await Bun.sleep(nextDelay(deadline - now));
		} catch (error) {
			if (error instanceof SessionLeaseClaimError) throw error;
			if (!isRetryableClaimError(error)) throw error;
			lastError = error;
			liveHolderSince = undefined;
			if (client.lost) client.close();
			const now = Date.now();
			const detail = error instanceof Error ? error.message : String(error);
			if (now >= deadline) {
				throw new SessionLeaseClaimError(key, {
					elapsedMs: now - startedAt,
					detail,
					cause: lastError,
				});
			}
			maybeLogWait("transient", detail);
			await Bun.sleep(nextDelay(deadline - now));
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
