import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "../../src/daemon/protocol";
import { recordSessionActivation } from "../../src/session/exit-diagnostics";
import { SessionLeaseClaimError } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY } from "../../src/session/move-control";
import { SessionManager, type SessionPersistenceNotice } from "../../src/session/session-manager";
import { FileSessionStorage } from "../../src/session/session-storage";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

setDefaultTimeout(60_000);

interface StartupClaimMockOptions {
	/** Number of initial `claim` RPCs for `targetKey` to stall indefinitely (forcing request timeout). */
	stallClaimCount?: number;
	/** If set, pre-seed `targetKey` as held by this synthetic PID until `releaseAfterMs + reapDelayMs` elapses. */
	preheldPid?: number;
	/** Delay (ms) before the mock's pre-held old connection "closes" (simulates slow-exiting old holder). */
	releaseAfterMs?: number;
	/** Additional delay (ms) after old connection closes before the daemon reaps its claims. */
	reapDelayMs?: number;
	/** Whether the mock implements the additive `owner` RPC method. */
	supportOwnerRpc?: boolean;
	/** Error string returned for `owner` RPC when `supportOwnerRpc` is false (defaults to real 19.5.1 daemon error). */
	ownerErrorMessage?: string;
	/** Target lease key to stall/pre-hold. */
	targetKey: string;
	/** Optional second key (e.g. publish key) also pre-held by the same dying old holder. */
	publishKey?: string;
	/** Optional extra delay (ms) to keep `publishKey` held AFTER `targetKey` is reaped (models SessionManager.close order). */
	publishExtraHoldMs?: number;
	/** Optional delay (ms) before answering `claim` RPCs (exercises awaiting an in-flight async reply). */
	claimDelayMs?: number;
	/** Daemon build string reported in the welcome frame (defaults to a synthetic future build). */
	daemonBuild?: string;
}

/**
 * Separate-process mock IPC daemon speaking the real session-leases wire protocol so synchronous
 * `Atomics.wait` (on the unpatched code path) never deadlocks the mock server's event loop.
 */
async function spawnStartupClaimMockDaemon(options: StartupClaimMockOptions) {
	const endpoint = daemonEndpoint();
	await fsp.writeFile(daemonTokenPath(), "test-token", { mode: 0o600 });
	const script = `
import { IpcServer } from "@oh-my-pi/pi-natives";
const cfg = JSON.parse(process.argv[process.argv.length - 1]);
let nextConnId = 1;
const connections = new Set();
const claims = new Map(); // key -> { owner, pid, profile, holder, refs }
let stalledClaims = 0;

if (cfg.preheldPid) {
	claims.set(cfg.targetKey, { owner: "old-conn", pid: cfg.preheldPid, profile: cfg.profile, refs: 1 });
	if (cfg.publishKey) {
		claims.set(cfg.publishKey, { owner: "old-conn", pid: cfg.preheldPid, profile: cfg.profile, refs: 1 });
	}
}
let releaseScheduled = false;
function scheduleOldHolderRelease() {
	if (releaseScheduled || !cfg.preheldPid) return;
	if (typeof cfg.releaseAfterMs !== "number" || cfg.releaseAfterMs < 0) return;
	releaseScheduled = true;
	setTimeout(() => {
		process.stdout.write("OLD_HOLDER_CLOSED\\n");
		const reap = () => {
			for (const [k, v] of claims) {
				if (v.owner !== "old-conn") continue;
				if (cfg.publishKey && k === cfg.publishKey && (cfg.publishExtraHoldMs ?? 0) > 0) continue;
				claims.delete(k);
			}
			process.stdout.write("OLD_HOLDER_REAPED\\n");
			if (cfg.publishKey && (cfg.publishExtraHoldMs ?? 0) > 0) {
				setTimeout(() => {
					const pub = claims.get(cfg.publishKey);
					if (pub && pub.owner === "old-conn") claims.delete(cfg.publishKey);
					process.stdout.write("OLD_PUBLISH_REAPED\\n");
				}, cfg.publishExtraHoldMs);
			}
		};
		if ((cfg.reapDelayMs ?? 0) > 0) setTimeout(reap, cfg.reapDelayMs);
		else reap();
	}, cfg.releaseAfterMs);
}

const server = await IpcServer.listen(cfg.endpoint, { framing: "lines" }, connection => {
	const connId = "conn-" + (nextConnId++);
	connections.add(connection);
	let welcomed = false;
	let isTunnel = false;
	let clientPid = 0;

	connection.start(
		line => {
			if (isTunnel) return;
			if (!welcomed) {
				welcomed = true;
				try {
					clientPid = JSON.parse(line)?.client?.pid ?? 0;
				} catch {}
				connection.send(
					JSON.stringify({
						v: cfg.protoVersion,
						daemon: { pid: process.pid, build: cfg.daemonBuild || "99.99.99+startup-claim-mock", startedAt: 1 },
						caps: { [cfg.capKind]: cfg.capVersion },
					}),
				);
				return;
			}
			const req = JSON.parse(line);
			if (req.op === "open") {
				connection.send(JSON.stringify({ id: req.id, ok: true, result: { unit: { id: "room-unit" }, existed: true } }));
				return;
			}
			if (req.op === "attach") {
				isTunnel = true;
				connection.send(JSON.stringify({ id: req.id, ok: true, result: {} }));
				connection.upgradeRaw(() => {});
				return;
			}
			if (req.op === "call" && req.module === cfg.capKind) {
				const method = req.method;
				const params = req.params || {};
				if (method === "listen") {
					connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: "chan-" + connId } }));
					return;
				}
				if (method === "probe") {
					const ids = Array.isArray(params.ids) ? params.ids : [];
					connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: ids.map(id => claims.has("session:" + id)) } }));
					return;
				}
				if (method === "owner") {
					if (!cfg.supportOwnerRpc) {
						connection.send(
							JSON.stringify({
								id: req.id,
								ok: false,
								error: cfg.ownerErrorMessage || "No such move on this connection",
							}),
						);
						return;
					}
					const existing = claims.get(params.key);
					connection.send(
						JSON.stringify({
							id: req.id,
							ok: true,
							result: { result: existing ? { pid: existing.pid, profile: existing.profile } : null },
						}),
					);
					return;
				}
				if (method === "claim") {
					if (params.key === cfg.targetKey && stalledClaims < (cfg.stallClaimCount ?? 0)) {
						stalledClaims++;
						process.stdout.write("STALLED_CLAIM:" + stalledClaims + ":" + params.key + "\\n");
						return;
					}
					const existing = claims.get(params.key);
					if (existing) {
						if (existing.owner === connId && existing.profile === params.profile) {
							existing.refs++;
							connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: true } }));
							return;
						}
						process.stdout.write("CLAIM_FALSE:" + params.key + "\\n");
						if (params.key === cfg.targetKey) scheduleOldHolderRelease();
						connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: false } }));
						return;
					}
					const finishClaim = () => {
						claims.set(params.key, {
							owner: connId,
							pid: clientPid,
							profile: params.profile,
							holder: typeof params.holder === "string" && params.holder.length > 0 ? params.holder : undefined,
							refs: 1,
						});
						process.stdout.write("CLAIMED:" + connId + ":" + params.key + "\\n");
						connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: true } }));
					};
					if ((cfg.claimDelayMs ?? 0) > 0) setTimeout(finishClaim, cfg.claimDelayMs);
					else finishClaim();
					return;
				}
				if (method === "release") {
					const existing = claims.get(params.key);
					if (existing && existing.owner === connId && existing.profile === params.profile) {
						if (--existing.refs === 0) claims.delete(params.key);
					}
					connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: null } }));
					return;
				}
				if (method === "updateOwner") {
					connection.send(JSON.stringify({ id: req.id, ok: true, result: { result: null } }));
					return;
				}
			}
			connection.send(JSON.stringify({ id: req.id, ok: false, error: "Unsupported mock op" }));
		},
		() => {
			connections.delete(connection);
			for (const [k, v] of claims) {
				if (v.owner === connId) claims.delete(k);
			}
		},
	);
});
process.stdout.write("READY\\n");
for await (const _ of console) {}
for (const conn of connections) conn.destroy();
await server.close();
`;
	const payload = JSON.stringify({
		endpoint,
		protoVersion: DAEMON_PROTOCOL_VERSION,
		capKind: SESSION_LEASES_CAPABILITY.kind,
		capVersion: SESSION_LEASES_CAPABILITY.version,
		profile: options.targetKey.startsWith("session:") ? "" : "",
		stallClaimCount: options.stallClaimCount ?? 0,
		preheldPid: options.preheldPid ?? 0,
		releaseAfterMs: options.releaseAfterMs,
		reapDelayMs: options.reapDelayMs ?? 0,
		supportOwnerRpc: options.supportOwnerRpc ?? true,
		ownerErrorMessage: options.ownerErrorMessage ?? "No such move on this connection",
		targetKey: options.targetKey,
		publishKey: options.publishKey,
		publishExtraHoldMs: options.publishExtraHoldMs ?? 0,
		claimDelayMs: options.claimDelayMs ?? 0,
		daemonBuild: options.daemonBuild ?? "99.99.99+startup-claim-mock",
	});
	const child = Bun.spawn([process.execPath, "-e", script, payload], {
		env: process.env,
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	let ready = false;
	const events: string[] = [];
	let stderrText = "";
	const decoder = new TextDecoder();
	void (async () => {
		let buf = "";
		for await (const chunk of child.stdout) {
			buf += decoder.decode(chunk, { stream: true });
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const line of lines) {
				if (line === "READY") ready = true;
				else if (line) events.push(line);
			}
		}
	})();
	void new Response(child.stderr).text().then(text => {
		stderrText = text;
	});
	await waitFor(
		() => ready || (child.exitCode !== null ? new Error(stderrText || "mock exited") : false),
		"startup claim mock daemon ready",
		10_000,
	);
	if (!ready) throw new Error(`Startup claim mock daemon failed to start: ${stderrText}`);
	return {
		events,
		async close() {
			try {
				child.stdin.end();
			} catch {
				// Already closed.
			}
			const exited = await Promise.race([child.exited, Bun.sleep(2_000).then(() => null)]);
			if (exited === null) {
				child.kill("SIGKILL");
				await child.exited;
			}
			await fsp.rm(endpoint, { force: true });
			await fsp.rm(daemonTokenPath(), { force: true });
		},
	};
}

/** Create a persisted session file on disk and close it cleanly (no live holder). */
async function createPersistedSession(dir: TempDir, profile: string): Promise<{ id: string; file: string }> {
	const storage = new FileSessionStorage(profile);
	const creator = SessionManager.create(dir.path(), dir.path(), storage);
	creator.appendMessage({ role: "user", content: "earlier turn", timestamp: Date.now() });
	creator.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "earlier reply" }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-4o-mini",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	});
	await creator.flush();
	const id = creator.getSessionId();
	const file = creator.getSessionFile()!;
	await creator.close();
	return { id, file };
}

describe("startup session lease claim resilience", () => {
	it("waits with backoff while an old holder releases slowly and the daemon is slow to reap, then claims the original session", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-slow-reap-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		// Simulate an old holder (synthetic non-existent PID 999_999) closing after 400ms and daemon reaping 800ms later.
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			publishKey: `publish:${path.resolve(file)}`,
			preheldPid: 999_999,
			releaseAfterMs: 400,
			reapDelayMs: 800,
			supportOwnerRpc: true,
		});
		try {
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));

			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			recordSessionActivation(session.sessionManager);
			session.sessionManager.appendCustomEntry("after-reap-claim", { ok: true });
			session.sessionManager.flushSync();

			expect(notices).toEqual([]);
			expect(session.sessionFile).toBe(file);
			expect(session.sessionId).toBe(id);
			expect(mock.events).toContain("OLD_HOLDER_REAPED");
			expect(mock.events.some(e => e.startsWith(`CLAIM_FALSE:session:${id}`))).toBe(true);
			expect(mock.events.some(e => e.endsWith(`:session:${id}`) && e.startsWith("CLAIMED:"))).toBe(true);
			const disk = fs.readFileSync(file, "utf-8");
			expect(disk).toContain("session_activation");
			expect(disk).toContain("after-reap-claim");
		} finally {
			await kit.disposeSessions();
			await mock.close();
		}
	});

	it("retries startup claim across initial daemon timeouts instead of crashing omp", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-timeout-retry-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const prevReqTimeout = process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS = "600";
		// Stall the first 2 claim attempts past the per-attempt timeout, then succeed on attempt 3.
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			stallClaimCount: 2,
		});
		try {
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			recordSessionActivation(session.sessionManager);
			session.sessionManager.appendCustomEntry("after-timeout-retry", { ok: true });
			session.sessionManager.flushSync();

			expect(session.sessionFile).toBe(file);
			expect(session.sessionId).toBe(id);
			expect(mock.events.filter(e => e.startsWith("STALLED_CLAIM:")).length).toBe(2);
			expect(mock.events.some(e => e.startsWith("CLAIMED:") && e.endsWith(`:session:${id}`))).toBe(true);
			const disk = fs.readFileSync(file, "utf-8");
			expect(disk).toContain("session_activation");
			expect(disk).toContain("after-timeout-retry");
		} finally {
			if (prevReqTimeout === undefined) delete process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS = prevReqTimeout;
			await kit.disposeSessions();
			await mock.close();
		}
	});

	it("falls back to the base open-elsewhere sibling flow when another live process genuinely holds the session", async () => {
		await using _daemon = await IsolatedDaemon.running();
		await using kit = new LeanSessionKit("omp-startup-live-holder-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const prevLiveGrace = process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
		process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = "400";
		const storageModule = path.join(import.meta.dir, "../../src/session/session-storage.ts");
		const holder = Bun.spawn(
			[
				process.execPath,
				"-e",
				`
import { FileSessionStorage } from ${JSON.stringify(storageModule)};
const [profile, id, file] = process.argv.slice(-3);
const release = new FileSessionStorage(profile).claimSession(id, file, { managed: true });
process.stdout.write(release ? "HELD\\n" : "REFUSED\\n");
for await (const _ of console) {}
release?.();`,
				profile,
				id,
				file,
			],
			{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
		);
		try {
			const { value } = await holder.stdout.getReader().read();
			expect(new TextDecoder().decode(value).trim()).toBe("HELD");
			const beforeText = fs.readFileSync(file, "utf-8");

			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));

			// Startup must succeed (no crash/error) and move to an open-elsewhere sibling on first write.
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			recordSessionActivation(session.sessionManager);
			session.sessionManager.appendCustomEntry("sibling-turn", { ok: true });
			session.sessionManager.flushSync();

			const sibling = session.sessionFile!;
			expect(sibling).not.toBe(file);
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: sibling }]);
			expect(fs.readFileSync(file, "utf-8")).toBe(beforeText);
			expect(fs.readFileSync(sibling, "utf-8")).toContain("sibling-turn");
		} finally {
			if (prevLiveGrace === undefined) delete process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
			else process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = prevLiveGrace;
			await kit.disposeSessions();
			holder.stdin.end();
			await holder.exited;
		}
	});

	it("fails closed with SessionLeaseClaimError when a dead holder is never reaped before the startup budget expires", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-dead-budget-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const prevStartupTimeout = process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = "700";
		// Dead PID (999_996) that the mock daemon never reaps -> must fail closed after bounded budget.
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			preheldPid: 999_996,
			releaseAfterMs: -1,
			supportOwnerRpc: true,
		});
		try {
			const beforeText = fs.readFileSync(file, "utf-8");
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			let caught: unknown;
			try {
				await kit.start({ sessionManager: manager, bindProcessState: false });
			} catch (error) {
				caught = error;
			} finally {
				await manager.close();
			}
			expect(caught).toBeInstanceOf(SessionLeaseClaimError);
			expect((caught as SessionLeaseClaimError).reason).toBe("timeout");
			expect((caught as SessionLeaseClaimError).holderPid).toBe(999_996);
			expect(mock.events.filter(e => e.startsWith(`CLAIM_FALSE:session:${id}`)).length).toBeGreaterThanOrEqual(2);
			expect(fs.readFileSync(file, "utf-8")).toBe(beforeText);
			expect(fs.readdirSync(kit.dir.path()).filter(f => f.endsWith(".jsonl"))).toEqual([path.basename(file)]);
		} finally {
			if (prevStartupTimeout === undefined) delete process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = prevStartupTimeout;
			await mock.close();
		}
	});

	it("does not throw an uncaught fatal error if a direct SessionManager append hits a transient claim timeout", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-direct-append-timeout-");
		const profile = dir.path();
		const { id, file } = await createPersistedSession(dir, profile);

		const prevReqTimeout = process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS = "600";
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			stallClaimCount: 1,
		});
		const storage = new FileSessionStorage(profile);
		const manager = await SessionManager.open(file, dir.path(), storage, { suppressBreadcrumb: true });
		try {
			// Direct append without createAgentSession must NOT throw synchronously on transient timeout;
			// it must latch disk failure (fail-closed) and recover on the next write once daemon answers.
			expect(() => recordSessionActivation(manager)).not.toThrow();
			expect(() => manager.flushSync()).toThrow(/timed out/i);
			expect(fs.readFileSync(file, "utf-8")).not.toContain("session_activation");

			// Second attempt succeeds once daemon responds and writes both entries cleanly.
			manager.appendCustomEntry("after-direct-recovery", { ok: true });
			manager.flushSync();
			const disk = fs.readFileSync(file, "utf-8");
			expect(disk).toContain("session_activation");
			expect(disk).toContain("after-direct-recovery");
		} finally {
			if (prevReqTimeout === undefined) delete process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_REQUEST_TIMEOUT_MS = prevReqTimeout;
			await manager.close();
			await mock.close();
		}
	});

	it("waits when a live old holder exits during grace and the daemon takes longer than liveHolderGraceMs to reap", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-live-then-slow-reap-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		// Spawn a real short-lived process so its PID is genuinely alive at first, then exits at ~200ms
		// while the mock daemon delays reaping for 900ms (total 1100ms > liveHolderGraceMs=500ms).
		const dyingChild = Bun.spawn([process.execPath, "-e", "await Bun.sleep(200);"], {
			stdin: "ignore",
			stdout: "ignore",
			stderr: "ignore",
		});
		const prevLiveGrace = process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
		const prevStartupTimeout = process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = "500";
		process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = "8000";
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			publishKey: `publish:${path.resolve(file)}`,
			preheldPid: dyingChild.pid,
			releaseAfterMs: 250,
			reapDelayMs: 900,
			supportOwnerRpc: true,
		});
		try {
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			recordSessionActivation(session.sessionManager);
			session.sessionManager.flushSync();

			expect(session.sessionFile).toBe(file);
			expect(mock.events).toContain("OLD_HOLDER_REAPED");
			expect(fs.readFileSync(file, "utf-8")).toContain("session_activation");
		} finally {
			if (prevLiveGrace === undefined) delete process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
			else process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = prevLiveGrace;
			if (prevStartupTimeout === undefined) delete process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = prevStartupTimeout;
			await dyingChild.exited;
			await kit.disposeSessions();
			await mock.close();
		}
	});

	it("waits for a trailing publish lease release after session lease clears (SessionManager.close ordering)", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-trailing-publish-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			publishKey: `publish:${path.resolve(file)}`,
			preheldPid: 999_998,
			releaseAfterMs: 150,
			reapDelayMs: 150,
			publishExtraHoldMs: 500,
			supportOwnerRpc: true,
		});
		try {
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			// Because startup waited for BOTH session: and publish: to clear, the very first write succeeds cleanly.
			recordSessionActivation(session.sessionManager);
			session.sessionManager.flushSync();

			expect(session.sessionFile).toBe(file);
			expect(mock.events).toContain("OLD_PUBLISH_REAPED");
			expect(fs.readFileSync(file, "utf-8")).toContain("session_activation");
		} finally {
			await kit.disposeSessions();
			await mock.close();
		}
	});

	it("falls back cleanly to open-elsewhere on an older daemon without `owner` RPC after brief grace instead of hanging", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-legacy-daemon-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const prevLiveGrace = process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
		const prevStartupTimeout = process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = "400";
		process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = "10000";
		// Older 19.5.1 daemon (supportOwnerRpc: false -> returns "No such move on this connection") still holding key
		// must NOT hang for 10s; falls back to open-elsewhere after 400ms grace.
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			preheldPid: 999_997,
			releaseAfterMs: -1,
			supportOwnerRpc: false,
			ownerErrorMessage: "No such move on this connection",
		});
		try {
			const beforeText = fs.readFileSync(file, "utf-8");
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));

			const started = Date.now();
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			const elapsed = Date.now() - started;
			recordSessionActivation(session.sessionManager);
			session.sessionManager.flushSync();

			expect(elapsed).toBeLessThan(5_000);
			expect(session.sessionFile).not.toBe(file);
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: session.sessionFile! }]);
			expect(fs.readFileSync(file, "utf-8")).toBe(beforeText);
			expect(mock.events.filter(e => e.startsWith(`CLAIM_FALSE:session:${id}`)).length).toBeGreaterThanOrEqual(2);
		} finally {
			if (prevLiveGrace === undefined) delete process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
			else process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = prevLiveGrace;
			if (prevStartupTimeout === undefined) delete process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = prevStartupTimeout;
			await kit.disposeSessions();
			await mock.close();
		}
	});

	it("keeps the event loop alive while claimSessionForStartup awaits worker boot and delayed daemon reply, then unrefs cleanly on exit", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("@omp-startup-event-loop-ref-");
		const profile = dir.path();
		const { id, file } = await createPersistedSession(dir, profile);

		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			claimDelayMs: 300,
			daemonBuild: "19.5.1",
			supportOwnerRpc: false,
		});
		try {
			const childScript = path.join(dir.path(), "startup-ref-check.ts");
			const sessionManagerPath = path.resolve(import.meta.dir, "../../src/session/session-manager.ts");
			const sessionStoragePath = path.resolve(import.meta.dir, "../../src/session/session-storage.ts");
			const postmortemPath = path.resolve(import.meta.dir, "../../../utils/src/postmortem.ts");
			await fsp.writeFile(
				childScript,
				`
import { reportUnsettledEntry } from ${JSON.stringify(postmortemPath)};
import { SessionManager } from ${JSON.stringify(sessionManagerPath)};
import { FileSessionStorage } from ${JSON.stringify(sessionStoragePath)};

const [file, profile] = process.argv.slice(2);
async function main() {
	const storage = new FileSessionStorage(profile);
	const manager = await SessionManager.open(file, profile, storage, { suppressBreadcrumb: true });
	// First claim exercises cold worker boot + delayed daemon RPC reply.
	const first = await manager.claimSessionForStartup();
	if (!first) throw new Error("Expected initial startup lease claim to succeed");
	manager.releaseSessionClaim();
	// Second claim exercises warm worker + delayed daemon RPC reply (where #waitForReadyAsync returns immediately).
	const second = await manager.claimSessionForStartup();
	if (!second) throw new Error("Expected warm-worker startup lease claim to succeed");
	manager.releaseSessionClaim();
	console.log("STARTUP_CLAIM_OK");
}

// Mirror cli.ts: run without top-level await under postmortem drain detection,
// and let the process exit naturally once main() finishes (verifying the worker unrefs).
const run = main();
reportUnsettledEntry(run, () => "launch");
run.catch(err => {
	console.error(err instanceof Error ? err.message : String(err));
	process.exit(1);
});
`,
			);

			const child = Bun.spawn([process.execPath, "run", childScript, file, profile], {
				cwd: path.resolve(import.meta.dir, "../.."),
				env: { ...process.env },
				stdout: "pipe",
				stderr: "pipe",
			});
			const timeout = setTimeout(() => child.kill(), 15_000);
			const [exitCode, stdout, stderr] = await Promise.all([
				child.exited,
				new Response(child.stdout).text(),
				new Response(child.stderr).text(),
			]).finally(() => clearTimeout(timeout));

			expect(stderr).not.toContain("event loop drained");
			expect(exitCode).toBe(0);
			expect(stdout).toContain("STARTUP_CLAIM_OK");
			expect(mock.events).toContain(`CLAIMED:conn-1:session:${id}`);
		} finally {
			await mock.close();
		}
	});

	it("falls back cleanly to open-elsewhere after brief grace when owner probe returns an unexpected error instead of spinning to full deadline", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using kit = new LeanSessionKit("omp-startup-owner-error-");
		const profile = kit.dir.path();
		const { id, file } = await createPersistedSession(kit.dir, profile);

		const prevLiveGrace = process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
		const prevStartupTimeout = process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
		process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = "400";
		process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = "10000";
		const mock = await spawnStartupClaimMockDaemon({
			targetKey: `session:${id}`,
			preheldPid: 999_996,
			releaseAfterMs: -1,
			supportOwnerRpc: false,
			ownerErrorMessage: "Unexpected daemon owner error",
		});
		try {
			const beforeText = fs.readFileSync(file, "utf-8");
			const storage = new FileSessionStorage(profile);
			const manager = await SessionManager.open(file, kit.dir.path(), storage, { suppressBreadcrumb: true });
			const notices: SessionPersistenceNotice[] = [];
			manager.onPersistenceNotice(notice => notices.push(notice));

			const started = Date.now();
			const session = await kit.start({ sessionManager: manager, bindProcessState: false });
			const elapsed = Date.now() - started;
			recordSessionActivation(session.sessionManager);
			session.sessionManager.flushSync();

			expect(elapsed).toBeLessThan(3_000);
			expect(session.sessionFile).not.toBe(file);
			expect(notices).toEqual([{ reason: "open-elsewhere", from: file, to: session.sessionFile! }]);
			expect(fs.readFileSync(file, "utf-8")).toBe(beforeText);
		} finally {
			if (prevLiveGrace === undefined) delete process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS;
			else process.env.OMP_TEST_LEASE_LIVE_HOLDER_GRACE_MS = prevLiveGrace;
			if (prevStartupTimeout === undefined) delete process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS;
			else process.env.OMP_TEST_LEASE_STARTUP_TIMEOUT_MS = prevStartupTimeout;
			await kit.disposeSessions();
			await mock.close();
		}
	});
});
