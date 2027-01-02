/**
 * The daemon store as its consumers see it: the offline reader (`omp ps`
 * without a daemon), env deduplication, and what a daemon restarted after a
 * crash makes of the units the dead one persisted.
 */
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isPersistedSecretEnv } from "../../src/daemon/env-redaction";
import { GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { readStoredUnits } from "../../src/daemon/store";
import { shellProcessCommand } from "../../src/exec/shell-process";
import { MCP_MODULE_KIND } from "../../src/mcp/host/contract";
import { quotePosixArgv } from "../../src/utils/shell-quote";
import { type DaemonConn, pidAlive, rejection, shProc, TestDaemon, until } from "../fixtures/daemon-proc-harness";

let daemon: TestDaemon | undefined;

afterEach(async () => {
	await daemon?.dispose();
	daemon = undefined;
});

async function startDaemon(): Promise<{ daemon: TestDaemon; conn: DaemonConn; root: string }> {
	const started = await TestDaemon.start();
	daemon = started.daemon;
	return { ...started, root: started.daemon.root };
}

function envRowCount(dbPath: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM envs").get()?.count ?? 0;
	} finally {
		db.close();
	}
}

async function logText(conn: DaemonConn, unit: string, lines: number, head = false): Promise<string> {
	return (await conn.request({ op: "logs", unit, lines, head, follow: false, timeoutMs: 0 })).text;
}

/** Poll until `unit` has logged past `tick N`; returns the highest tick seen. */
function tickPast(conn: DaemonConn, unit: string, tick: number): Promise<number> {
	return until(async () => {
		let last = 0;
		for (const match of (await logText(conn, unit, 5)).matchAll(/tick (\d+)/g))
			last = Math.max(last, Number(match[1]));
		return last > tick ? last : undefined;
	}, `${unit} past tick ${tick}`);
}

describe.skipIf(process.platform === "win32")("daemon store", () => {
	it("readStoredUnits gives the offline reader each unit a running daemon persisted with its launch env restored; identical envs are stored once whatever their key order", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const env = { PATH, ALPHA: "1", BETA: "2" };
		const proc = (vars: Record<string, string>) => shProc("exec sleep 60", root, { env: vars });
		const opened = await conn.openProc("stored", proc(env), {
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
		});
		await conn.openProc("reordered", proc({ BETA: "2", ALPHA: "1", PATH }));
		expect(envRowCount(d.dbPath)).toBe(1);
		await conn.openProc("other", proc({ PATH, ALPHA: "other" }));
		expect(envRowCount(d.dbPath)).toBe(2);

		const stored = readStoredUnits(d.dbPath);
		expect(stored.find(unit => unit.id === opened.unit.id)).toMatchObject({
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "stored",
			label: "Stored service",
			owner: "store-owner",
			policy: { hold: "persist" },
			proc: { application: "/bin/sh", args: ["-c", "exec sleep 60"], env, cwd: root },
			pid: opened.unit.pids[0],
			snapshot: { state: "running" },
		});
		const envByKey = new Map(stored.map(unit => [unit.key, unit.proc?.env]));
		expect(envByKey.get("reordered")).toEqual(env);
		expect(envByKey.get("other")).toEqual({ PATH, ALPHA: "other" });
	}, 30_000);

	it("readStoredUnits returns nothing instead of throwing when no daemon ever created a store", () => {
		const missing = path.join(os.tmpdir(), `omp-no-daemon-${crypto.randomUUID()}`, "daemon.db");
		expect(readStoredUnits(missing)).toEqual([]);
		expect(fs.existsSync(missing)).toBe(false);
	});

	it("crash recovery lets a leftover shell service handle TERM once", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const handler = path.join(import.meta.dir, "../fixtures/service-term-handler.ts");
		const command = quotePosixArgv([process.execPath, handler, "150"]);
		const { unit } = await conn.openProc("leftover", {
			...shellProcessCommand({ command, cwd: root }),
			cwd: root,
			env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root },
			pty: false,
			ready: { log: "^ready$", timeoutMs: 5_000 },
		});
		await d.kill();
		expect(pidAlive(unit.pids[0])).toBe(true);
		await d.spawn();
		expect(await Bun.file(path.join(root, "cleaned")).text()).toBe("1");
		expect(pidAlive(unit.pids[0])).toBe(false);
	}, 30_000);

	it("after a daemon crash and restart, a live pipe unit is reported exited and its orphan killed, while a hold: detached unit is re-adopted with its log kept", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const session = await conn.openProc("session-svc", shProc("exec sleep 60", root));
		const ticker = 'i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done';
		const detached = await conn.openProc("detached-svc", shProc(ticker, root), { policy: { hold: "detached" } });
		await tickPast(conn, "detached-svc", 2);

		await d.kill();
		const offline = new Map(readStoredUnits(d.dbPath).map(unit => [unit.key, unit.snapshot.state]));
		expect(offline.get("session-svc")).toBe("running");
		expect(offline.get("detached-svc")).toBe("running");

		const next = await d.spawn();
		const sessionAfter = await next.describe("session-svc");
		expect(sessionAfter).toMatchObject({ state: "exited", exitReason: "daemon exited", pids: [] });
		await until(() => (pidAlive(session.unit.pids[0]) ? undefined : true), "orphaned pipe unit to be killed");

		const detachedAfter = await next.describe("detached-svc");
		expect(detachedAfter.state).toBe("running");
		expect(detachedAfter.pids[0]).toBe(detached.unit.pids[0]);
		expect((await logText(next, "detached-svc", 1, true)).split("\n")[0]).toBe("tick 1");
	}, 30_000);

	it("isPersistedSecretEnv matches omp redaction names, *_TOKEN/*_KEY/*_SECRET/*_PASS*, DATABASE_URL, and password-bearing URLs", () => {
		const secretCases: [string, string][] = [
			["CF_TOKEN", "val-1"],
			["MY_API_KEY", "val-2"],
			["APP_SECRET", "val-3"],
			["SMTP_PASS", "val-4"],
			["DB_PASSWORD", "val-5"],
			["MY_PASSWD", "val-6"],
			["MY_PASSPHRASE", "val-7"],
			["PGPASSFILE", "/root/.pgpass"],
			["OAUTH_CLIENT", "val-8"],
			["AUTH_HEADER", "val-9"],
			["PRIVATE_CERT", "val-10"],
			["SERVICE_CREDENTIAL", "val-11"],
			["DATABASE_URL", "postgres://localhost/app"],
			["APP_DATABASE_URL", "postgres://localhost/app"],
			["REDIS_URL", "redis://:supersecret@127.0.0.1:6379/0"],
			["CUSTOM_DSN", "https://user:embeddedpw@example.test/api"],
			["EXTRA_FLAGS", "--endpoint postgres://u:inlinepw@db.internal:5432/prod"],
			["MYSQL_PWD", "dbpass-1"],
			["SSHPASS", "sshpass-1"],
			["OPENAI_APIKEY", "openai-key-1"],
			["DBPASS", "dbpass-2"],
			["NPM_AUTHTOKEN", "npm-tok-1"],
			["CLIENTSECRET", "sec-1"],
			["API_KEYS", "k1,k2"],
			["AWS_CREDENTIALS", "blob"],
			["GH_PAT", "pat-123"],
			["NEUTRAL_VAR", "sk-ant-api03-1234567890abcdef1234567890abcdef1234"],
			["REPO_URL", "https://ghp_1234567890abcdef1234567890abcdef1234@github.com/org/repo"],
			["CURL_OPTS", "-xhttp://user:hunter2@proxy:8080"],
			["NUMBERED_URL", "1https://user:hunter2@h"],
		];
		for (const [name, value] of secretCases) {
			expect(isPersistedSecretEnv(name, value)).toBe(true);
		}
		const nonSecretCases: [string, string][] = [
			["PATH", "/usr/bin:/bin:/home/u/task-runner/bin:/home/u/.npm_global/bin"],
			["HOME", "/root"],
			["PORT", "8080"],
			["NODE_ENV", "production"],
			["ALPHA", "1"],
			["TZ", "Asia/Tokyo"],
			["REDIS_URL", "redis://127.0.0.1:6379/0"],
			["CUSTOM_URL", "https://example.test/path"],
			["COMPASS_DIR", "/tmp/compass"],
			["BYPASS_CACHE", "1"],
			["HOTKEY_MODE", "vim"],
			["SSH_AUTH_SOCK", "/run/user/1000/ssh-agent.sock"],
			["SSH_ASKPASS", "/usr/bin/ssh-askpass"],
			["SSH_ASKPASS_REQUIRE", "never"],
			["GIT_ASKPASS", "/usr/bin/git-askpass"],
			["VSCODE_GIT_ASKPASS_NODE", "/usr/share/code/code"],
			["VSCODE_GIT_ASKPASS_MAIN", "/usr/share/code/askpass.js"],
			["GPG_KEY", "ABCDEF0123456789"],
			["PASSENGER_ROOT", "/opt/passenger"],
			["PWD", "/home/u/desk-app"],
			["OLDPWD", "/tmp"],
		];
		for (const [name, value] of nonSecretCases) {
			expect(isPersistedSecretEnv(name, value)).toBe(false);
		}

		// Linear-time guard: long unbroken strings and repeated "a://" must stay fast.
		const t0 = performance.now();
		expect(isPersistedSecretEnv("LONG_PLAIN_VAR", "a".repeat(120_000))).toBe(false);
		expect(isPersistedSecretEnv("MANY_SCHEMES", "a://".repeat(4_000))).toBe(false);
		expect(performance.now() - t0).toBeLessThan(200);

		// Seeded property check across 256 boundary env names and values.
		let seed = 0x5eed1234;
		const nextRand = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const secretSuffixes = [
			"_TOKEN",
			"_KEY",
			"_SECRET",
			"_PASS",
			"_PASSWD",
			"_PASSWORD",
			"_PASSPHRASE",
			"_AUTH",
			"_OAUTH",
			"_CREDENTIAL",
			"_PRIVATE",
			"_DATABASE_URL",
		];
		const safePrefixes = ["APP", "SVC", "WORKER", "TEST", "CUSTOM", "BUILD", "JOB"];
		const safeSuffixes = ["_HOST", "_PORT", "_DIR", "_MODE", "_COUNT", "_NAME", "_URL", "_FLAG"];
		for (let i = 0; i < 256; i++) {
			const prefix = safePrefixes[nextRand() % safePrefixes.length]!;
			const idx = nextRand() % 1000;
			if (i % 3 === 0) {
				const suf = secretSuffixes[nextRand() % secretSuffixes.length]!;
				expect(isPersistedSecretEnv(`${prefix}_${idx}${suf}`, `plain_${i}`)).toBe(true);
			} else if (i % 3 === 1) {
				const suf = safeSuffixes[nextRand() % safeSuffixes.length]!;
				expect(isPersistedSecretEnv(`${prefix}_${idx}${suf}`, `https://user:pw_${idx}@host.test/db`)).toBe(true);
			} else {
				const suf = safeSuffixes[nextRand() % safeSuffixes.length]!;
				expect(isPersistedSecretEnv(`${prefix}_${idx}${suf}`, `https://host.test/path/${idx}`)).toBe(false);
			}
		}
	});

	it("never writes secret env values to daemon.db or any side file (-wal/-shm), while normal restarts keep them in daemon RAM", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const secrets = {
			INVENTED_API_TOKEN: "secret_tok_9f3a1c77",
			INVENTED_SIGNING_KEY: "secret_key_8e2b4d66",
			INVENTED_WEBHOOK_SECRET: "secret_wh_7d1c5e55",
			INVENTED_SMTP_PASSWD: "secret_pw_6c0d6f44",
			DATABASE_URL: "postgres://dbuser:secret_db_5b9e7a33@127.0.0.1:5432/app",
			CUSTOM_ENDPOINT: "https://svc:secret_url_4a8f8b22@example.test/v1",
		};
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-store-secret-marker-"));
		try {
			const marker = path.join(outDir, "normal-restart-count.txt");
			// Record the received env values outside d.root so no secret literal ever appears in proc.args.
			const script = `printf '%s|%s\\n' "$INVENTED_API_TOKEN" "$PUBLIC_FLAG" >> "${marker}"; exec sleep 60`;
			await conn.openProc(
				"secret-svc",
				shProc(script, root, { env: { PATH, PUBLIC_FLAG: "visible-ok", ...secrets } }),
				{
					policy: { hold: "persist" },
				},
			);
			await until(
				() =>
					fs.existsSync(marker) && fs.readFileSync(marker, "utf8").trim().split("\n").length >= 1
						? true
						: undefined,
				"initial start marker",
			);

			// Normal restart within the same daemon keeps secret env values in memory.
			await conn.request({ op: "restart", unit: "secret-svc" });
			await until(
				() => (fs.readFileSync(marker, "utf8").trim().split("\n").length >= 2 ? true : undefined),
				"normal restart marker",
			);
			expect(fs.readFileSync(marker, "utf8").trim().split("\n")).toEqual([
				"secret_tok_9f3a1c77|visible-ok",
				"secret_tok_9f3a1c77|visible-ok",
			]);

			// Verify stored metadata records non-secret env + redacted var names only.
			const stored = readStoredUnits(d.dbPath).find(unit => unit.key === "secret-svc");
			expect(stored?.proc?.env).toEqual({ PATH, PUBLIC_FLAG: "visible-ok" });
			expect(stored?.redactedEnvKeys).toEqual(Object.keys(secrets).sort());

			// Scan every file under the daemon root (daemon.db, -wal, -shm, unit logs, etc.) as raw bytes.
			const allFiles: string[] = [];
			const walk = (dir: string) => {
				for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
					const full = path.join(dir, entry.name);
					if (entry.isDirectory()) walk(full);
					else if (entry.isFile()) allFiles.push(full);
				}
			};
			walk(d.root);
			expect(allFiles.some(file => path.basename(file) === "daemon.db")).toBe(true);
			for (const file of allFiles) {
				const bytes = fs.readFileSync(file);
				for (const [name, value] of Object.entries(secrets)) {
					expect(bytes.includes(Buffer.from(value))).toBe(false);
					if (name === "CUSTOM_ENDPOINT") {
						expect(bytes.includes(Buffer.from("secret_url_4a8f8b22"))).toBe(false);
					}
				}
			}
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	}, 30_000);

	it("after a daemon crash, restarts a service without secret env normally, but fails a service with redacted secret env naming the missing variable", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const plainLog = path.join(root, "plain-starts.txt");
		const secretLog = path.join(root, "secret-starts.txt");

		const plain = await conn.openProc(
			"plain-detached",
			shProc(`echo "start:$PUBLIC_TAG" >> "${plainLog}"; exec sleep 60`, root, {
				env: {
					PATH,
					PUBLIC_TAG: "survives-crash",
					SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
					SSH_ASKPASS: "/usr/bin/ssh-askpass",
				},
			}),
			{ policy: { hold: "detached", restart: "always" } },
		);
		const secret = await conn.openProc(
			"secret-detached",
			shProc(`echo "start" >> "${secretLog}"; exec sleep 60`, root, {
				env: { PATH, INVENTED_CRASH_TOKEN: "crash_tok_never_persisted_123" },
			}),
			{ policy: { hold: "detached", restart: "always" } },
		);

		await until(
			() => (fs.existsSync(plainLog) && fs.existsSync(secretLog) ? true : undefined),
			"both detached services to start",
		);

		// Simulate daemon crash and fresh daemon startup from daemon.db.
		await d.kill();
		const next = await d.spawn();

		// Both detached children are still alive and re-adopted across the daemon crash.
		expect((await next.describe("plain-detached")).state).toBe("running");
		expect((await next.describe("secret-detached")).state).toBe("running");

		// Explicit restart of a LIVE healthy unit with redacted secret env rejects WITHOUT killing it!
		const liveRestartErr = await rejection(next.request({ op: "restart", unit: "secret-detached" }));
		expect(liveRestartErr).toContain("INVENTED_CRASH_TOKEN");
		expect((await next.describe("secret-detached")).state).toBe("running");
		expect(pidAlive(secret.unit.pids[0])).toBe(true);

		// Kill both detached children with SIGKILL (non-zero failure) to trigger crash-restart.
		process.kill(plain.unit.pids[0], "SIGKILL");
		process.kill(secret.unit.pids[0], "SIGKILL");

		// Service WITHOUT secret env (even with SSH_AUTH_SOCK/SSH_ASKPASS) restarts cleanly.
		await until(
			() => (fs.readFileSync(plainLog, "utf8").trim().split("\n").length >= 2 ? true : undefined),
			"plain-detached to auto-restart after daemon crash",
		);
		expect(fs.readFileSync(plainLog, "utf8").trim().split("\n")).toEqual([
			"start:survives-crash",
			"start:survives-crash",
		]);
		expect((await next.describe("plain-detached")).state).toBe("running");

		// Service WITH redacted secret env must NOT restart half-configured; it fails naming the missing variable.
		const failed = await until(async () => {
			const unit = await next.describe("secret-detached");
			return unit.state === "failed" ? unit : undefined;
		}, "secret-detached to transition to failed");
		expect(failed.exitReason).toContain("INVENTED_CRASH_TOKEN");
		expect(failed.pids).toEqual([]);
		expect(fs.readFileSync(secretLog, "utf8").trim().split("\n")).toEqual(["start"]);
		expect(await logText(next, "secret-detached", 20)).toContain("INVENTED_CRASH_TOKEN");

		// Explicit manual restart on the failed unit also rejects naming the missing variable.
		const manualErr = await rejection(next.request({ op: "restart", unit: "secret-detached" }));
		expect(manualErr).toContain("INVENTED_CRASH_TOKEN");
		expect(fs.readFileSync(secretLog, "utf8").trim().split("\n")).toEqual(["start"]);
	}, 30_000);

	it("keeps stdio MCP module_state secret env and spawnEnv values out of daemon.db and its side files", async () => {
		const { daemon: d, conn, root } = await startDaemon();
		const PATH = process.env.PATH ?? "/usr/bin:/bin";
		const mcpToken = "mcp_declared_tok_11223344";
		const inheritedKey = "mcp_inherited_key_55667788";
		await conn.request({
			op: "open",
			kind: MCP_MODULE_KIND,
			scope: GLOBAL_SCOPE,
			key: "test-stdio-mcp-redaction",
			params: {
				name: "test-mcp",
				era: "modern",
				idleMs: 60_000,
				spec: {
					transport: "stdio",
					command: "/bin/sh",
					args: ["-c", "exec sleep 60"],
					cwd: root,
					env: { MCP_API_TOKEN: mcpToken, MCP_PUBLIC: "ok" },
					spawnEnv: { PATH, ANTHROPIC_API_KEY: inheritedKey, SAFE_VAR: "keep" },
					timeoutMs: 5_000,
				},
			},
		});

		const allFiles: string[] = [];
		const walk = (dir: string) => {
			for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.isFile()) allFiles.push(full);
			}
		};
		walk(d.root);
		for (const file of allFiles) {
			const bytes = fs.readFileSync(file);
			expect(bytes.includes(Buffer.from(mcpToken))).toBe(false);
			expect(bytes.includes(Buffer.from(inheritedKey))).toBe(false);
		}
		const stored = readStoredUnits(d.dbPath).find(unit => unit.key === "test-stdio-mcp-redaction");
		const state = stored?.moduleState as
			| { spec?: { env?: Record<string, string>; spawnEnv?: Record<string, string> }; redactedEnvKeys?: string[] }
			| undefined;
		expect(state?.spec?.env).toEqual({ MCP_PUBLIC: "ok" });
		expect(state?.spec?.spawnEnv).toEqual({ PATH, SAFE_VAR: "keep" });
		expect(state?.redactedEnvKeys).toEqual(["ANTHROPIC_API_KEY", "MCP_API_TOKEN"]);
	}, 30_000);
});
