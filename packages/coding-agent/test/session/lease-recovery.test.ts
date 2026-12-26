import { describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { daemonClient } from "../../src/daemon/client";
import { daemonEndpoint } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { claimLease, getProfileLeaseError, onLeaseRecovered, retryOfflineLeases } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../../src/session/move-control";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { createModeHarness } from "../helpers/tcodingagen19";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

const CLIENT = path.join(import.meta.dir, "../../src/daemon/client.ts");
const MODULE = path.join(import.meta.dir, "../../src/daemon/modules/session-leases.ts");
const MOVE_CONTROL = path.join(import.meta.dir, "../../src/session/move-control.ts");
const DIRS = Bun.resolveSync("@oh-my-pi/pi-utils/dirs", import.meta.dir);
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

/**
 * A stand-in daemon running the real `SessionLeasesModule` in a child process.
 * On the first `claim` for `delayedKey`, it grants the claim immediately inside
 * `SessionLeasesModule` and holds the reply past the client's 10 s timeout while
 * keeping that connection's lease live briefly after disconnect, reproducing the
 * exact timeout-then-reclaim race from production.
 */
async function startDelayedGrantDaemon(delayedKey: string, delayMs: number) {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
import { SessionLeasesModule } from ${JSON.stringify(MODULE)};

const [endpoint, delayedKey, delayMsRaw, welcomeRaw] = process.argv.slice(-4);
const delayMs = Number(delayMsRaw);
const module = new SessionLeasesModule();
const ctx = { stateDir: "" };
const room = module.open(ctx, {
	client: { connectionId: "room", pid: process.pid, build: "test" },
	unitId: "room",
	key: "room",
	scope: { kind: "global" },
	params: {},
});
let delayedOnce = false;
let connSeq = 0;

await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let client = { connectionId: "c-" + (++connSeq), pid: 0, build: "test" };
	let welcomed = false;
	let attached = false;
	let delayedConn = false;

	conn.start(async line => {
		if (attached) return;
		if (!welcomed) {
			const hello = JSON.parse(line);
			client = {
				connectionId: client.connectionId,
				pid: hello.client?.pid ?? 0,
				build: hello.client?.build ?? "test",
				session: hello.client?.session,
				project: hello.client?.project,
			};
			welcomed = true;
			conn.send(welcomeRaw);
			return;
		}
		const req = JSON.parse(line);
		try {
			if (req.op === "open") {
				conn.send(JSON.stringify({ id: req.id, ok: true, result: { unit: { id: "room" } } }));
				return;
			}
			if (req.op === "attach") {
				attached = true;
				conn.send(JSON.stringify({ id: req.id, ok: true, result: { unit: { id: "room" } } }));
				const tunnel = {
					client,
					start() {},
					send(data) { conn.send(data); return true; },
					async drained() {},
					close() { conn.end(); },
				};
				room.attach(tunnel, req.channel);
				return;
			}
			if (req.op === "call") {
				const shouldDelay = !delayedOnce && req.method === "claim" && req.params?.key === delayedKey;
				if (shouldDelay) {
					delayedOnce = true;
					delayedConn = true;
				}
				const result = await module.call(ctx, req.method, req.params, client);
				if (shouldDelay) {
					await Bun.sleep(delayMs);
				}
				if (!conn.closed) {
					conn.send(JSON.stringify({ id: req.id, ok: true, result: { result } }));
				}
				return;
			}
			conn.send(JSON.stringify({ id: req.id, ok: false, error: "Unsupported op " + req.op }));
		} catch (err) {
			if (!conn.closed) {
				conn.send(JSON.stringify({ id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) }));
			}
		}
	}, () => {
		if (!welcomed) return;
		if (delayedConn) {
			// Hold the stale connection's claim slightly longer so the replacement
			// bridge arrives before disconnect cleanup finishes, matching swap lag.
			setTimeout(() => module.disconnected(client), 4_000);
		} else {
			module.disconnected(client);
		}
	});
});
process.stdout.write("ready");
for await (const _ of console) {}`,
			daemonEndpoint(),
			delayedKey,
			String(delayMs),
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Delayed daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * Spawn a real second OS process that starts (or connects to) the daemon and
 * immediately claims `session:<id>` directly on its RPC connection (no worker-thread
 * startup lag), holding the claim until stdin closes.
 */
async function spawnRealHolder(id: string) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { daemonClient } from ${JSON.stringify(CLIENT)};
import { SESSION_LEASES_KIND } from ${JSON.stringify(MOVE_CONTROL)};
import { getSessionsDir } from ${JSON.stringify(DIRS)};
const [id] = process.argv.slice(-1);
const peer = await daemonClient();
const profile = getSessionsDir();
const key = "session:" + id;
const granted = await peer.call(SESSION_LEASES_KIND, "claim", { profile, key });
process.stdout.write(granted ? "held:" + peer.welcome.daemon.pid : "refused");
for await (const _ of console) {}
await peer.call(SESSION_LEASES_KIND, "release", { profile, key }).catch(() => {});`,
			id,
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	const reply = new TextDecoder().decode(value);
	if (!reply.startsWith("held:")) {
		child.stdin.end();
		throw new Error(`Real second holder failed to claim (${reply}): ${await new Response(child.stderr).text()}`);
	}
	return { child, daemonPid: Number(reply.slice("held:".length)) };
}

describe("session lease recovery and persistence protection", () => {
	it("reclaims a late-granted claim after timeout and keeps saving without restart", async () => {
		await using _daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-grant-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile()!;
		const daemon = await startDelayedGrantDaemon(`session:${sessionId}`, 10_500);
		const errors: Error[] = [];
		manager.onPersistenceError(err => errors.push(err));
		try {
			// First write hits the 10 s claim timeout while the daemon still grants it to conn1.
			manager.appendMessage(createAssistantMessage("before-timeout"));
			// Wait for the 1 s stall backoff + offline enrollment to reclaim on conn2 while conn1 is still live.
			await Bun.sleep(2_200);
			manager.appendMessage({ role: "user", content: "after-reclaim", timestamp: Date.now() });
			await waitFor(
				() => fs.existsSync(sessionFile) && fs.readFileSync(sessionFile, "utf8").includes("after-reclaim"),
				"session saving after late lease grant",
				8_000,
			);
			const peer = await daemonClient();
			const [held] = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", {
				profile: getSessionsDir(),
				ids: [sessionId],
			});
			expect(held).toBe(true);
			expect(errors).toHaveLength(0);
			expect(() => manager.flushSync()).not.toThrow();
			const content = fs.readFileSync(sessionFile, "utf8");
			expect(content).toContain("before-timeout");
			expect(content).toContain("after-reclaim");
		} finally {
			await manager.close().catch(() => {});
			daemon.kill("SIGKILL");
			await daemon.exited;
		}
	}, 30_000);

	it("avoids rebuilding the body across 200 entries while the lease is refused and saves once released", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-200-entries-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		// Seed the session on disk with a sentinel entry whose toJSON counts every full body rebuild.
		let bodySerializations = 0;
		const sentinel = {
			toJSON() {
				bodySerializations++;
				return { sentinel: true };
			},
		};
		manager.appendMessage(createAssistantMessage("seed"));
		manager.appendCustomEntry("body-probe", sentinel);
		await manager.flush();
		// Close the open writer so another holder can take the publish lease.
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
		// Attach our sentinel to an existing in-memory entry without opening a writer yet,
		// so any #serializeBody() call increments bodySerializations while peer holds the publish lease.
		const probeEntry = reopened
			.getEntries()
			.find(entry => entry.type === "custom" && entry.customType === "body-probe");
		expect(probeEntry).toBeDefined();
		(probeEntry as { data?: unknown }).data = sentinel;
		bodySerializations = 0;

		// Hold the publish lease from a separate daemon connection so writes are refused.
		const peer = await daemonClient();
		const publishParams = { profile: getSessionsDir(), key: `publish:${sessionFile}` };
		expect(await peer.call(SESSION_LEASES_KIND, "claim", publishParams)).toBe(true);
		const errors: Error[] = [];
		reopened.onPersistenceError(err => errors.push(err));
		try {
			// Force an initial write failure while the peer holds the publish lease, then append 200 entries.
			for (let i = 0; i < 200; i++) {
				reopened.appendMessage({ role: "user", content: `queued-entry-${i}`, timestamp: Date.now() });
			}
			expect(errors.length).toBeGreaterThanOrEqual(1);
			// Old code called #serializeBody() on every entry (>= 200 times); new code checks lease first and backs off.
			expect(bodySerializations).toBeLessThanOrEqual(3);
			expect(fs.readFileSync(sessionFile, "utf8")).not.toContain("queued-entry-199");
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", publishParams);
		}

		// Without appending any new entry, the backoff retry saves all 200 in-memory entries once the lease is free.
		await waitFor(
			() => fs.readFileSync(sessionFile, "utf8").includes("queued-entry-199"),
			"automatic backoff retry saves all 200 entries after release",
			8_000,
		);
		const saved = fs.readFileSync(sessionFile, "utf8");
		expect(saved).toContain("queued-entry-0");
		expect(saved).toContain("queued-entry-199");
		await reopened.close();
	}, 20_000);

	it("still refuses a real second process holder and recovers once that process exits", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-real-holder-");
		const storage = new FileSessionStorage();
		// Open offline first so our session queues into `offline` and meets a real second process when daemon starts.
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionId = manager.getSessionId();
		const sessionFile = manager.getSessionFile()!;
		let bodySerializations = 0;
		manager.appendMessage(createAssistantMessage("offline-seed"));
		manager.appendCustomEntry("probe", {
			toJSON() {
				bodySerializations++;
				return { ok: true };
			},
		});
		bodySerializations = 0;

		// Start the real daemon inside a REAL second OS process and have it claim the same session id immediately.
		const { child: holder, daemonPid } = await spawnRealHolder(sessionId);
		daemon.track(daemonPid);
		const peer = await daemonClient();
		const errors: Error[] = [];
		manager.onPersistenceError(err => errors.push(err));
		try {
			// A real second holder must still exclude us from taking the session lease.
			await waitFor(
				() => {
					manager.appendCustomEntry("probe-tick", { t: Date.now() });
					return errors.length > 0;
				},
				"refusal while real second process holds the session",
				8_000,
			);

			// Double-check the daemon still refuses another claimant while the real second process is alive.
			expect(
				await peer.call(SESSION_LEASES_KIND, "claim", {
					profile: getSessionsDir(),
					key: `session:${sessionId}`,
				}),
			).toBe(false);

			bodySerializations = 0;
			for (let i = 0; i < 200; i++) {
				manager.appendMessage({ role: "user", content: `held-by-other-${i}`, timestamp: Date.now() });
			}
			expect(bodySerializations).toBeLessThanOrEqual(2);
			expect(fs.readFileSync(sessionFile, "utf8")).not.toContain("held-by-other-199");
		} finally {
			holder.stdin.end();
			await holder.exited;
		}

		// Once the real second process exits, the offline enrollment backoff succeeds and saves all 200 entries.
		await waitFor(
			() => fs.readFileSync(sessionFile, "utf8").includes("held-by-other-199"),
			"recovery after real second process exits",
			10_000,
		);
		const saved = fs.readFileSync(sessionFile, "utf8");
		expect(saved).toContain("held-by-other-0");
		expect(saved).toContain("held-by-other-199");
		await manager.close();
	}, 25_000);

	it("shows an unsaved line in the pane with last save time, blocks new turns after a minute, and clears on save", async () => {
		let modelCalls = 0;
		const h = await createModeHarness({
			setup: ({ authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
			},
			agent: {
				getApiKey: () => "test-key",
				streamFn: (() => {
					modelCalls++;
					throw new Error("model-invoked-marker");
				}) as never,
			},
		});
		const writeFailure = spyOn(fs, "writeSync");
		const rewriteFailure = spyOn(FileSessionStorage.prototype, "writeLinesSync");
		try {
			await h.mode.init();
			await h.session.sessionManager.ensureOnDisk();
			h.session.sessionManager.appendMessage(createAssistantMessage("saved-before-error"));
			h.session.sessionManager.flushSync();

			// Inject persistent write failures across both appends and full rewrites.
			const enospc = () => {
				throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
			};
			writeFailure.mockImplementation(enospc);
			rewriteFailure.mockImplementation(enospc);
			h.session.sessionManager.appendMessage({ role: "user", content: "unsaved-turn", timestamp: Date.now() });

			// Pane widget above the editor and status/input line both show the unsaved line with last save time.
			const widgetLines = h.term.frame.hud.widgets
				.above()
				.flatMap(entry => (Array.isArray(entry.content) ? entry.content : []));
			const combinedWidget = widgetLines.join("\n");
			expect(combinedWidget).toContain("Conversation not saved");
			expect(combinedWidget).toMatch(/last save \d{2}:\d{2}:\d{2}/);

			const hooksText = h.mode.statusLine.facts().hooks.join("\n");
			expect(hooksText).toContain("Conversation not saved");
			expect(hooksText).toMatch(/last save \d{2}:\d{2}:\d{2}/);

			// Advance past 1 minute unsaved: starting a new model turn must be refused without calling the model.
			const startNow = Date.now();
			setSystemTime(startNow + 65_000);
			try {
				await expect(h.session.prompt("should-be-blocked")).rejects.toThrow(/pausing new model turns/i);
				expect(modelCalls).toBe(0);
			} finally {
				setSystemTime();
			}

			// Restore writes: saving recovers automatically via retry timer and the pane line disappears.
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
			await waitFor(
				() => {
					const lines = h.term.frame.hud.widgets
						.above()
						.flatMap(entry => (Array.isArray(entry.content) ? entry.content : []));
					return !lines.join("\n").includes("Conversation not saved");
				},
				"pane unsaved warning clears once saving recovers",
				5_000,
			);
			expect(h.mode.statusLine.facts().hooks.join("\n")).not.toContain("Conversation not saved");
			const sessionFile = h.session.sessionManager.getSessionFile()!;
			expect(fs.readFileSync(sessionFile, "utf8")).toContain("unsaved-turn");
		} finally {
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
			setSystemTime();
			await h.dispose();
		}
	}, 20_000);

	it("still blocks a direct file publish by a second holder with SessionLockError", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-direct-lock-");
		const storage = new FileSessionStorage();
		const file = dir.join("session.jsonl");
		storage.writeTextSync(file, "baseline\n");
		const peer = await daemonClient();
		const params = { profile: getSessionsDir(), key: `publish:${file}` };
		expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
		try {
			expect(() => storage.writeTextSync(file, "clobbered\n")).toThrow(SessionLockError);
			expect(fs.readFileSync(file, "utf8")).toBe("baseline\n");
		} finally {
			await peer.call(SESSION_LEASES_KIND, "release", params);
		}
	}, 15_000);

	it("flushes the unsaved tail on flush, flushSync, and shutdown even inside the backoff window", async () => {
		using dir = TempDir.createSync("omp-lease-shutdown-flush-");
		const storage = new FileSessionStorage();
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;
		manager.appendMessage(createAssistantMessage("seed-before-outage"));
		manager.flushSync();

		const enospc = () => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		};
		const writeFailure = spyOn(fs, "writeSync").mockImplementation(enospc);
		const rewriteFailure = spyOn(FileSessionStorage.prototype, "writeLinesSync").mockImplementation(enospc);
		try {
			manager.appendMessage({ role: "user", content: "outage-msg-1", timestamp: Date.now() });
			manager.appendMessage({ role: "user", content: "outage-msg-2", timestamp: Date.now() });
			// Backoff is now active; restore writes and immediately seal + close without waiting for the timer.
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
			manager.appendMessage({ role: "user", content: "post-outage-msg", timestamp: Date.now() });
			manager.seal();
			await manager.close();
		} finally {
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
		}

		const saved = fs.readFileSync(sessionFile, "utf8");
		expect(saved).toContain("outage-msg-1");
		expect(saved).toContain("outage-msg-2");
		expect(saved).toContain("post-outage-msg");
	}, 15_000);

	it("pauses queued follow-ups and preserves agent-initiated messages without spinning, then resumes on recovery", async () => {
		let modelCalls = 0;
		const h = await createModeHarness({
			setup: ({ authStorage }) => {
				authStorage.keys.setRuntime("anthropic", "test-key");
			},
			agent: {
				getApiKey: () => "test-key",
				streamFn: (() => {
					modelCalls++;
					throw new Error("model-invoked-after-recovery");
				}) as never,
			},
		});
		const enospc = () => {
			throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
		};
		const writeFailure = spyOn(fs, "writeSync");
		const rewriteFailure = spyOn(FileSessionStorage.prototype, "writeLinesSync");
		try {
			await h.mode.init();
			await h.session.sessionManager.ensureOnDisk();
			h.session.sessionManager.appendMessage(createAssistantMessage("seed"));
			h.session.sessionManager.flushSync();

			writeFailure.mockImplementation(enospc);
			rewriteFailure.mockImplementation(enospc);
			h.session.sessionManager.appendMessage({ role: "user", content: "fails-write", timestamp: Date.now() });

			const startNow = Date.now();
			setSystemTime(startNow + 65_000);
			try {
				// Queue a follow-up while turns are paused: event loop must NOT spin (timers must still tick).
				let timerTicks = 0;
				const ticker = setInterval(() => timerTicks++, 20);
				try {
					await h.session.followUp("queued-followup-while-paused");
					await h.session.sendCustomMessage(
						{
							customType: "agent-wake",
							content: "preserved-agent-msg",
							display: true,
						},
						{ triggerTurn: true },
					);
					await Bun.sleep(120);
				} finally {
					clearInterval(ticker);
				}
				expect(timerTicks).toBeGreaterThanOrEqual(3);
				expect(modelCalls).toBe(0);
				// Append an entry deferred by backoff so flushSync() exercises the deferred-backoff recovery path.
				h.session.sessionManager.appendMessage({
					role: "user",
					content: "deferred-while-paused",
					timestamp: Date.now(),
				});
			} finally {
				setSystemTime();
			}

			// Restore writes and verify flushSync() + recovery drains queued work without dropping it.
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
			expect(() => h.session.sessionManager.flushSync()).not.toThrow();
			await waitFor(() => modelCalls > 0, "queued work resumes after persistence recovery", 5_000);
			expect(modelCalls).toBeGreaterThanOrEqual(1);
			const saved = fs.readFileSync(h.session.sessionManager.getSessionFile()!, "utf8");
			expect(saved).toContain("fails-write");
			expect(saved).toContain("deferred-while-paused");
		} finally {
			writeFailure.mockRestore();
			rewriteFailure.mockRestore();
			setSystemTime();
			await h.dispose();
		}
	}, 20_000);

	it("notifies recovery listeners immediately when releasing the last failed lease on a profile", async () => {
		await using harness = await IsolatedDaemon.create();
		const profile = `${getSessionsDir()}-release-wakeup-${crypto.randomUUID()}`;
		const key = `session:subagent-${crypto.randomUUID()}`;

		// Claim while no daemon socket exists yet in `harness.dir`, so the lease sits in the offline queue.
		const local = claimLease(profile, key, { share: true, managed: true });
		expect(local).not.toBeNull();

		const recoveredProfiles: string[] = [];
		const unsubscribe = onLeaseRecovered(p => recoveredProfiles.push(p));
		let peer: Awaited<ReturnType<typeof daemonClient>> | undefined;
		try {
			peer = await daemonClient();
			harness.track(peer.welcome.daemon.pid);
			expect(await peer.call(SESSION_LEASES_KIND, "claim", { profile, key })).toBe(true);

			// Enrollment against the live daemon fails because peer holds `key`.
			expect(retryOfflineLeases(profile, { force: true })).toBe(false);
			expect(getProfileLeaseError(profile)).toBeDefined();
			expect(recoveredProfiles).toEqual([]);

			// Releasing the failed subagent lease clears the profile failure and fires onLeaseRecovered immediately.
			local!.release();
			expect(getProfileLeaseError(profile)).toBeUndefined();
			expect(recoveredProfiles).toEqual([profile]);
		} finally {
			unsubscribe();
			local!.release();
			if (peer) await peer.call(SESSION_LEASES_KIND, "release", { profile, key }).catch(() => {});
		}
	}, 15_000);
});
