import { describe, expect, it, setDefaultTimeout } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { TempDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClient, daemonClient, probeDaemon } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION } from "../../src/daemon/protocol";
import { claimLease } from "../../src/session/lease-client";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../../src/session/move-control";
import { SessionManager } from "../../src/session/session-manager";
import { FileSessionStorage, tryAcquireSessionLease } from "../../src/session/session-storage";
import { daemonLockHeld, IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

/**
 * Run a mock IPC server in a separate child process so synchronous `Atomics.wait`
 * in `LeaseBridge.request()` on the test thread never blocks the mock server's event loop.
 */
async function spawnMockDaemon(mode: "shutting-down" | "restarting-after-welcome") {
	const endpoint = daemonEndpoint();
	if (mode === "restarting-after-welcome") {
		await fsp.writeFile(daemonTokenPath(), "test-token", { mode: 0o600 });
	}
	const script = `
import { IpcServer } from "@oh-my-pi/pi-natives";
const [endpoint, mode, protoVersion, capKind, capVersion] = process.argv.slice(-5);
const connections = new Set();
const server = await IpcServer.listen(endpoint, { framing: "lines" }, connection => {
	connections.add(connection);
	let welcomed = false;
	connection.start(
		line => {
			if (mode === "shutting-down") {
				process.stdout.write("EVENT\\n");
				connection.send(JSON.stringify({ error: "Daemon is shutting down" }));
				connection.end();
				return;
			}
			if (!welcomed) {
				welcomed = true;
				connection.send(
					JSON.stringify({
						v: Number(protoVersion),
						daemon: { pid: process.pid, build: "99.99.99+test", startedAt: 1 },
						caps: { [capKind]: Number(capVersion) },
					}),
				);
				return;
			}
			process.stdout.write("EVENT\\n");
			const req = JSON.parse(line);
			connection.send(JSON.stringify({ id: req.id, ok: false, error: "Daemon is restarting" }));
			connection.end();
		},
		() => connections.delete(connection),
	);
});
process.stdout.write("READY\\n");
for await (const _ of console) {}
for (const conn of connections) conn.destroy();
await server.close();
`;
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			script,
			endpoint,
			mode,
			String(DAEMON_PROTOCOL_VERSION),
			SESSION_LEASES_CAPABILITY.kind,
			String(SESSION_LEASES_CAPABILITY.version),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	let ready = false;
	let events = 0;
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
				else if (line === "EVENT") events++;
			}
		}
	})();
	void new Response(child.stderr).text().then(text => {
		stderrText = text;
	});
	await waitFor(
		() => ready || (child.exitCode !== null ? new Error(stderrText || "mock exited") : false),
		"mock daemon ready",
		10_000,
	);
	if (!ready) throw new Error(`Mock daemon failed to start: ${stderrText}`);
	return {
		get events() {
			return events;
		},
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
			if (mode === "restarting-after-welcome") {
				await fsp.rm(daemonTokenPath(), { force: true });
			}
		},
	};
}

async function killDaemonAndWait(pid: number): Promise<void> {
	await closeDaemonClient();
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		// Already exited.
	}
	await waitFor(() => !isAlive(pid) && !daemonLockHeld(), `daemon pid ${pid} exit`, 10_000);
}

describe("session lease daemon shutdown and restart recovery", () => {
	it("offline lease survives 'Daemon is shutting down' during enrollment and enrolls with successor daemon", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-shutdown-enroll-");
		const profile = dir.path();
		const storage = new FileSessionStorage(profile);
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			// Persist an initial entry offline so both session and publish managed leases exist.
			manager.appendCustomEntry("before-shutdown", { step: 1 });
			await manager.ensureOnDisk();
			const sessionId = manager.getSessionId();
			const sessionFile = manager.getSessionFile()!;

			// Replicate the 2026-12-12 host incident: daemon refuses hello with "Daemon is shutting down".
			const dying = await spawnMockDaemon("shutting-down");
			try {
				await waitFor(
					() => dying.events >= 2,
					"at least 2 enrollment attempts against shutting-down daemon",
					10_000,
				);
				// Profile must NOT be poisoned: writes still succeed offline without throwing "Daemon is shutting down".
				manager.appendCustomEntry("during-shutdown", { step: 2 });
				manager.flushSync();
				expect(fs.readFileSync(sessionFile, "utf-8")).toContain("during-shutdown");
			} finally {
				await dying.close();
			}

			// Start the real successor daemon; the offline lease must enroll automatically.
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0],
				"offline lease enrollment on successor daemon",
				10_000,
			);

			manager.appendCustomEntry("after-successor", { step: 3 });
			manager.flushSync();
			const text = fs.readFileSync(sessionFile, "utf-8");
			expect(text).toContain("before-shutdown");
			expect(text).toContain("during-shutdown");
			expect(text).toContain("after-successor");
		} finally {
			await manager.close();
		}
	});

	it("offline lease survives post-welcome 'Daemon is restarting' and enrolls with successor daemon", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-restarting-enroll-");
		const profile = dir.path();
		const storage = new FileSessionStorage(profile);
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			manager.appendCustomEntry("before-restart", { step: 1 });
			await manager.ensureOnDisk();
			const sessionId = manager.getSessionId();
			const sessionFile = manager.getSessionFile()!;

			const restarting = await spawnMockDaemon("restarting-after-welcome");
			try {
				await waitFor(() => restarting.events >= 2, "at least 2 post-welcome restarting replies", 10_000);
				// Attempting an append during a mid-restart window may fail closed while the daemon restarts,
				// but it must NOT permanently poison the profile.
				manager.appendCustomEntry("during-restarting", { step: 2 });
			} finally {
				await restarting.close();
			}

			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0],
				"offline lease enrollment after restarting daemon",
				10_000,
			);

			manager.appendCustomEntry("after-restarting-successor", { step: 3 });
			manager.flushSync();
			const text = fs.readFileSync(sessionFile, "utf-8");
			expect(text).toContain("before-restart");
			expect(text).toContain("during-restarting");
			expect(text).toContain("after-restarting-successor");
		} finally {
			await manager.close();
		}
	});

	it("online managed lease fails closed while daemon is down, then recovers on successor daemon and persists to jsonl", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-online-restart-");
		const profile = dir.path();
		const storage = new FileSessionStorage(profile);
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const firstPeer = await daemonClient();
			const firstPid = firstPeer.welcome.daemon.pid;

			// Write Turn 1 so the session file exists and the managed append writer holds both session & publish leases.
			manager.appendCustomEntry("turn-1-init", { turn: 1 });
			await manager.ensureOnDisk();
			manager.appendCustomEntry("turn-1-append", { turn: 1 });
			manager.flushSync();

			const sessionId = manager.getSessionId();
			const sessionFile = manager.getSessionFile()!;
			expect((await firstPeer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0]).toBe(
				true,
			);
			expect(fs.readFileSync(sessionFile, "utf-8")).toContain("turn-1-append");

			// Kill the daemon; writes MUST fail closed while daemon is absent (zero unlocked writes!).
			await killDaemonAndWait(firstPid);
			await waitFor(
				() => {
					manager.appendCustomEntry("during-downtime-1", { phase: "down" });
					try {
						manager.flushSync();
						return false;
					} catch (error) {
						return error instanceof Error && error.message.includes("connection was lost");
					}
				},
				"managed writer noticing daemon loss",
				10_000,
			);
			// Even a second write attempt (which takes the #rewriteSynchronously path) must stay fail-closed while down!
			manager.appendCustomEntry("during-downtime-2", { phase: "down" });
			expect(() => manager.flushSync()).toThrow("connection was lost");
			const diskWhileDown = fs.readFileSync(sessionFile, "utf-8");
			expect(diskWhileDown).not.toContain("during-downtime-1");
			expect(diskWhileDown).not.toContain("during-downtime-2");

			// Start the successor daemon; managed lease must re-enroll and SessionManager must recover persistence!
			const secondPeer = await daemonClient();
			daemon.track(secondPeer.welcome.daemon.pid);
			expect(secondPeer.welcome.daemon.pid).not.toBe(firstPid);
			await waitFor(
				async () =>
					(await secondPeer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0],
				"managed session lease re-enrollment on successor daemon",
				10_000,
			);

			// Appending Turn 2 triggers #rewriteSynchronously, persisting both queued downtime entries and Turn 2!
			manager.appendCustomEntry("turn-2-recovered", { turn: 2 });
			manager.flushSync();
			// Follow-up append uses the fresh managed writer on the successor daemon.
			manager.appendCustomEntry("turn-3-hot-append", { turn: 3 });
			manager.flushSync();

			const diskAfterRecovery = fs.readFileSync(sessionFile, "utf-8");
			expect(diskAfterRecovery).toContain("turn-1-append");
			expect(diskAfterRecovery).toContain("during-downtime-1");
			expect(diskAfterRecovery).toContain("during-downtime-2");
			expect(diskAfterRecovery).toContain("turn-2-recovered");
			expect(diskAfterRecovery).toContain("turn-3-hot-append");
		} finally {
			await manager.close();
		}
	});

	it("online idle managed writer recovers seamlessly across daemon restart without prior write failure", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-idle-restart-");
		const profile = dir.path();
		const storage = new FileSessionStorage(profile);
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		try {
			const firstPeer = await daemonClient();
			const firstPid = firstPeer.welcome.daemon.pid;

			manager.appendCustomEntry("idle-turn-1-init", { turn: 1 });
			await manager.ensureOnDisk();
			manager.appendCustomEntry("idle-turn-1-append", { turn: 1 });
			manager.flushSync();
			const sessionId = manager.getSessionId();
			const sessionFile = manager.getSessionFile()!;

			// Restart the daemon while the session is completely idle (no writes during downtime).
			await killDaemonAndWait(firstPid);
			const secondPeer = await daemonClient();
			daemon.track(secondPeer.welcome.daemon.pid);
			expect(secondPeer.welcome.daemon.pid).not.toBe(firstPid);

			await waitFor(
				async () =>
					(await secondPeer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0],
				"idle managed session lease re-enrollment on successor daemon",
				10_000,
			);

			// Direct append on the existing open managed writer must succeed with zero errors.
			manager.appendCustomEntry("idle-turn-2-append", { turn: 2 });
			manager.flushSync();
			const disk = fs.readFileSync(sessionFile, "utf-8");
			expect(disk).toContain("idle-turn-1-append");
			expect(disk).toContain("idle-turn-2-append");
		} finally {
			await manager.close();
		}
	});

	it("contention during daemon restart still fails closed with no split-brain write", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-restart-contention-");
		const profile = dir.path();
		const sessionId = Bun.randomUUIDv7();
		const sessionFile = dir.join("session.jsonl");
		const sessionLease = claimLease(profile, `session:${sessionId}`, {
			share: true,
			managed: true,
			session: { id: sessionId, file: sessionFile, cwd: dir.path(), directories: [dir.path()] },
		});
		const publishLease = claimLease(profile, `publish:${sessionFile}`, { share: true, managed: true });
		expect(sessionLease).not.toBeNull();
		expect(publishLease).not.toBeNull();
		try {
			const firstPeer = await daemonClient();
			const firstPid = firstPeer.welcome.daemon.pid;
			expect((await firstPeer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [sessionId] }))[0]).toBe(
				true,
			);

			// Kill the first daemon.
			await killDaemonAndWait(firstPid);

			// Start the successor daemon and IMMEDIATELY let ANOTHER writer claim the same session key first!
			const rival = await daemonClient();
			daemon.track(rival.welcome.daemon.pid);
			const stolen = await rival.call<boolean>(SESSION_LEASES_KIND, "claim", {
				profile,
				key: `session:${sessionId}`,
			});
			expect(stolen).toBe(true);

			try {
				// Original process's re-enrollment receives granted === false -> MUST fail closed with "Another writer holds"!
				await waitFor(
					() => {
						try {
							publishLease!.assertHeld();
							return false;
						} catch (error) {
							return error instanceof Error && error.message.includes("Another writer holds");
						}
					},
					"contention refusal after daemon restart",
					10_000,
				);
				expect(() => sessionLease!.assertHeld()).toThrow("Another writer holds");
			} finally {
				await rival.call(SESSION_LEASES_KIND, "release", { profile, key: `session:${sessionId}` });
			}
		} finally {
			publishLease!.release();
			sessionLease!.release();
		}
	});

	it("unmanaged tryAcquireSessionLease stays fenced across daemon restart and release() does not throw", async () => {
		await using daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-unmanaged-restart-");
		const profile = dir.path();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id, profile);
		expect(lease).not.toBeNull();

		const firstPid = (await daemonClient()).welcome.daemon.pid;
		await killDaemonAndWait(firstPid);

		await waitFor(
			() => {
				try {
					lease!.assertHeld();
					return false;
				} catch (error) {
					return error instanceof Error && error.message.includes("connection was lost");
				}
			},
			"unmanaged lease connection loss",
			10_000,
		);

		// Even after a successor daemon starts, an unmanaged lease MUST stay fenced.
		const successor = await daemonClient();
		daemon.track(successor.welcome.daemon.pid);
		await Bun.sleep(700);
		expect(() => lease!.assertHeld()).toThrow("connection was lost");

		// Releasing the lost lease must succeed locally without throwing (upstream #22619).
		expect(() => lease!.release()).not.toThrow();

		// A fresh claim on the successor daemon succeeds cleanly.
		const next = tryAcquireSessionLease(id, profile);
		expect(next).not.toBeNull();
		next!.release();
	});

	it("probeDaemon({ strict: true }) still throws DaemonTransientError on 'Daemon is shutting down'", async () => {
		await using _daemon = await IsolatedDaemon.create();
		const dying = await spawnMockDaemon("shutting-down");
		try {
			let caught: unknown;
			try {
				await probeDaemon({ strict: true, capability: SESSION_LEASES_CAPABILITY });
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toBe("Daemon is shutting down");
			expect((caught as Error).constructor.name).toBe("DaemonTransientError");
		} finally {
			await dying.close();
		}
	});
});
