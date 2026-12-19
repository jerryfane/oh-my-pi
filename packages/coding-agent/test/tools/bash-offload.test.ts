import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import type { BashOffloadRule } from "@oh-my-pi/pi-coding-agent/exec/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { parseSimpleOffloadCommand, resolveBashOffload } from "@oh-my-pi/pi-coding-agent/tools/bash-offload";
import { toolSession } from "../helpers/ucodingagen7";

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.find(entry => entry.type === "text")?.text ?? "";
}

function makeSession(cwd: string, overrides: Record<string, unknown> = {}): ToolSession {
	return toolSession(cwd, {
		skills: [],
		settings: Settings.isolated({
			"bash.direnv": "off",
			"bashInterceptor.enabled": false,
			...overrides,
		}),
		getClientBridge: () => undefined,
	});
}

describe("parseSimpleOffloadCommand", () => {
	it("parses simple commands with quotes, escapes, and leading env vars", () => {
		expect(parseSimpleOffloadCommand("cargo test --workspace")).toEqual({
			envAssignments: [],
			argv: ["cargo", "test", "--workspace"],
			commandWithoutEnv: "cargo test --workspace",
		});

		expect(parseSimpleOffloadCommand(`RUST_BACKTRACE=1 FOO="bar baz" cargo test -p 'my pkg'`)).toEqual({
			envAssignments: [
				{ name: "RUST_BACKTRACE", value: "1" },
				{ name: "FOO", value: "bar baz" },
			],
			argv: ["cargo", "test", "-p", "my pkg"],
			commandWithoutEnv: "cargo test -p 'my pkg'",
		});

		// Quoted globs are literal tool filters (safe), unlike unquoted shell globs
		expect(parseSimpleOffloadCommand(`pytest -k "test_*" tests/unit`)).toEqual({
			envAssignments: [],
			argv: ["pytest", "-k", "test_*", "tests/unit"],
			commandWithoutEnv: `pytest -k "test_*" tests/unit`,
		});
	});

	it.each([
		"cargo test | head -n 20",
		"cargo test > out.log",
		"cargo test 2>&1",
		"cargo test < input.txt",
		"cargo test && echo done",
		"cargo test; echo done",
		"cargo test || echo fail",
		"cargo test &",
		"cargo test\necho next",
		"(cargo test)",
		"{ cargo test; }",
		"cargo test $(echo foo)",
		'cargo test "$FILTER"',
		"cargo test `echo foo`",
		"cargo test ~/project",
		"cargo test # comment",
		"cd /tmp",
		"export FOO=1",
		"FOO=1",
		"FOO+=bar cargo test",
		"fleet-job run -- cargo test",
		"sudo cargo test",
		"ssh host cargo test",
		"/root/real-estate/.venv/bin/pytest tests/",
		"cargo test --manifest-path /root/worktrees/x/Cargo.toml",
		"pytest /tmp/foo.py",
		"pytest tests/test_*.py",
		"pytest tests/test_?.py",
		"pytest tests/test_[ab].py",
		"-flag arg",
		'cargo test "unterminated',
		"cargo test trailing\\",
	])("declines complex, interactive-risk, builtin, wrapper, or host-path command: %s", cmd => {
		expect(parseSimpleOffloadCommand(cmd)).toBeNull();
	});
});

describe("resolveBashOffload", () => {
	const tmpDirs: string[] = [];

	afterEach(async () => {
		while (tmpDirs.length > 0) {
			const dir = tmpDirs.pop()!;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	async function makeGitRepo(): Promise<string> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-offload-repo-")));
		tmpDirs.push(dir);
		await fs.mkdir(path.join(dir, ".git"));
		return dir;
	}

	async function makeNonGitDir(): Promise<string> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-offload-nogit-")));
		tmpDirs.push(dir);
		return dir;
	}

	const defaultRules: BashOffloadRule[] = [
		{ pattern: "^cargo\\s+(?:test|clippy|check)\\b", cpu: 4, memGb: 4 },
		{ pattern: "^go\\s+test\\b.*-race\\b", cpu: 2, memGb: 2 },
		{ pattern: "^docker\\s+build\\b", needs: ["docker"], out: ["dist"], waitMax: "10m" },
	];

	it("stays off by default when bashOffload.enabled is false", async () => {
		const repo = await makeGitRepo();
		const settings = Settings.isolated({
			"bashOffload.enabled": false,
			"bashOffload.rules": defaultRules,
		});
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });
	});

	it("wraps matching commands with configured flags and env prefix, and fails open outside git or without binary", async () => {
		const repo = await makeGitRepo();
		const nonGit = await makeNonGitDir();
		const settings = Settings.isolated({
			"bashOffload.enabled": true,
			"bashOffload.role": "enyo-worker",
			"bashOffload.rules": defaultRules,
		});

		const hit = resolveBashOffload({
			command: "RUST_BACKTRACE=1 cargo test --workspace",
			cwd: repo,
			settings,
			env: {},
			which: () => "/usr/local/bin/fleet-job",
		});
		expect(hit.offloaded).toBe(true);
		if (hit.offloaded) {
			expect(hit.command).toContain(
				"/usr/local/bin/fleet-job run --role enyo-worker --cpu 4 --mem 4 -- env RUST_BACKTRACE=1 cargo test --workspace",
			);
			expect(hit.command).toContain('"$__omp_offload_rc" -eq 3');
		}

		// Docker rule carries --needs, --out, --wait-max
		const dockerHit = resolveBashOffload({
			command: "docker build .",
			cwd: repo,
			settings,
			env: {},
			which: () => "/usr/local/bin/fleet-job",
		});
		expect(dockerHit.offloaded).toBe(true);
		if (dockerHit.offloaded) {
			expect(dockerHit.command).toContain("--needs docker --out dist --wait-max 10m -- docker build .");
		}

		// Non-git directory fails open
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: nonGit,
				settings,
				env: {},
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });

		// Missing fleet-job binary fails open
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				env: {},
				which: () => null,
			}),
		).toEqual({ offloaded: false });

		// PTY, managed service, virtual cwd, and mounted tool commands never offload
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				pty: true,
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				isService: true,
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				isVirtualCwd: true,
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });
		expect(
			resolveBashOffload({
				command: "cargo test",
				cwd: repo,
				settings,
				toolCommands: new Set(["cargo"]),
				which: () => "/usr/local/bin/fleet-job",
			}),
		).toEqual({ offloaded: false });
	});

	it("respects bypassEnv both inline and inherited, with last-assignment-wins semantics", async () => {
		const repo = await makeGitRepo();
		const settings = Settings.isolated({
			"bashOffload.enabled": true,
			"bashOffload.rules": defaultRules,
		});
		const which = () => "/usr/local/bin/fleet-job";

		expect(
			resolveBashOffload({ command: "FLEET_JOB_LOCAL=1 cargo test", cwd: repo, settings, env: {}, which }),
		).toEqual({
			offloaded: false,
		});
		expect(
			resolveBashOffload({ command: "cargo test", cwd: repo, settings, env: { FLEET_JOB_LOCAL: "true" }, which }),
		).toEqual({
			offloaded: false,
		});
		// Falsy values do NOT bypass
		expect(
			resolveBashOffload({ command: "FLEET_JOB_LOCAL=0 cargo test", cwd: repo, settings, env: {}, which }).offloaded,
		).toBe(true);
		expect(
			resolveBashOffload({
				command: "FLEET_JOB_LOCAL=1 FLEET_JOB_LOCAL=0 cargo test",
				cwd: repo,
				settings,
				env: {},
				which,
			}).offloaded,
		).toBe(true);
		// Inline falsy overrides nothing if inherited env is truthy? Wait: inline explicit 0 overrides inherited 1!
		expect(
			resolveBashOffload({
				command: "FLEET_JOB_LOCAL=0 cargo test",
				cwd: repo,
				settings,
				env: { FLEET_JOB_LOCAL: "1" },
				which,
			}).offloaded,
		).toBe(true);
	});

	it("seeded property test: 300 randomized commands preserve parser safety, opt-out, and fail-open invariants", async () => {
		const repo = await makeGitRepo();
		const settings = Settings.isolated({
			"bashOffload.enabled": true,
			"bashOffload.rules": [{ pattern: "^(?:cargo|go|pytest)\\b", cpu: 2, memGb: 2 }],
		});
		const which = () => "/usr/local/bin/fleet-job";

		let seed = 0x5eed1234;
		const next = () => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const pick = <T>(arr: readonly T[]): T => arr[next() % arr.length]!;

		const heads = ["cargo", "go", "pytest", "echo", "cd", "fleet-job", "/root/.venv/bin/pytest"];
		const args = [
			"test",
			"-race",
			"./...",
			"--flag",
			"'a b'",
			'"plain"',
			"foo/bar",
			"/tmp/leak",
			"$(id)",
			"| wc -l",
			"> out",
			"&& true",
			"~user/x",
		];
		const envs = ["", "RUST_LOG=info ", "FLEET_JOB_LOCAL=1 ", "FLEET_JOB_LOCAL=0 ", "BAD+=1 "];

		const start = performance.now();
		for (let i = 0; i < 300; i++) {
			const envPrefix = pick(envs);
			const head = pick(heads);
			const nArgs = 1 + (next() % 4);
			const parts = [head];
			for (let j = 0; j < nArgs; j++) parts.push(pick(args));
			const cmd = `${envPrefix}${parts.join(" ")}`;

			const res = resolveBashOffload({ command: cmd, cwd: repo, settings, env: {}, which });
			const hasHazard =
				envPrefix.includes("FLEET_JOB_LOCAL=1") ||
				envPrefix.includes("+=") ||
				head === "echo" ||
				head === "cd" ||
				head === "fleet-job" ||
				head.startsWith("/root/") ||
				parts.some(
					p =>
						p === "/tmp/leak" ||
						p === "$(id)" ||
						p === "| wc -l" ||
						p === "> out" ||
						p === "&& true" ||
						p === "~user/x",
				);

			if (hasHazard) {
				expect(res.offloaded).toBe(false);
			} else {
				expect(res.offloaded).toBe(true);
				if (res.offloaded) {
					expect(res.command).toContain("/usr/local/bin/fleet-job run");
					expect(res.command).toContain('"$__omp_offload_rc" -eq 3');
				}
			}
		}
		expect(performance.now() - start).toBeLessThan(2000);
	});
});

describe.skipIf(process.platform === "win32")("BashTool & eval sh() end-to-end offload", () => {
	const tmpDirs: string[] = [];

	// BashTool and eval sh() load the global Settings; keep it in memory and drop it after each test, so no
	// on-disk agent.db outlives this file in a shared bun process.
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: os.tmpdir() });
	});

	afterEach(async () => {
		resetSettingsForTest();
		while (tmpDirs.length > 0) {
			const dir = tmpDirs.pop()!;
			await fs.rm(dir, { recursive: true, force: true });
		}
	});

	async function setupFixture() {
		const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-offload-e2e-")));
		tmpDirs.push(root);
		const binDir = path.join(root, "bin");
		const repoDir = path.join(root, "repo");
		const logFile = path.join(root, "fleet-job.log");
		const rcFile = path.join(root, "fleet-rc");
		await fs.mkdir(binDir);
		await fs.mkdir(path.join(repoDir, ".git"), { recursive: true });
		await Bun.write(rcFile, "0\n");

		// Fake local tool inside repoDir ("./fakebuild") so local fallback works without mutating global PATH
		const fakeBuild = path.join(repoDir, "fakebuild");
		await Bun.write(
			fakeBuild,
			`#!/bin/sh
echo "LOCAL_RAN:$* env_foo=\${FOO:-}"
exit 0
`,
		);
		await fs.chmod(fakeBuild, 0o755);

		// Fake fleet-job binary: logs args and reads exit code from rcFile
		const fakeFleet = path.join(binDir, "fleet-job");
		await Bun.write(
			fakeFleet,
			`#!/bin/sh
printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}
rc=$(cat ${JSON.stringify(rcFile)} 2>/dev/null || echo 0)
if [ "$rc" -eq 0 ]; then
  echo "REMOTE_RAN:$*"
  exit 0
fi
if [ "$rc" -eq 3 ]; then
  echo "no slot" >&2
  exit 3
fi
echo "REMOTE_FAIL:$rc" >&2
exit "$rc"
`,
		);
		await fs.chmod(fakeFleet, 0o755);
		return { root, binDir, repoDir, fakeFleet, logFile, rcFile };
	}

	it("routes matching BashTool commands through fleet-job, preserves remote failures, and falls back locally ONLY on exit 3", async () => {
		const { repoDir, fakeFleet, logFile, rcFile } = await setupFixture();
		const rules: BashOffloadRule[] = [{ pattern: "^\\./fakebuild\\b", cpu: 3, memGb: 4 }];

		const tool = new BashTool(
			makeSession(repoDir, {
				"bashOffload.enabled": true,
				"bashOffload.binary": fakeFleet,
				"bashOffload.rules": rules,
			}),
		);

		// 1) Remote success (exit 0): runs remotely, never locally.
		await Bun.write(rcFile, "0\n");
		const okRes = await tool.execute("call-1", { command: "FOO=hello ./fakebuild check" });
		const okText = textOf(okRes);
		expect(okText).toContain("REMOTE_RAN:run --cpu 3 --mem 4 -- env FOO=hello ./fakebuild check");
		expect(okText).not.toContain("LOCAL_RAN:");

		// 2) Remote exit 3 (no slot): transparently falls back locally with env intact!
		await Bun.write(rcFile, "3\n");
		const fbRes = await tool.execute("call-2", { command: "FOO=hello ./fakebuild check" });
		const fbText = textOf(fbRes);
		expect(fbText).toContain("LOCAL_RAN:check env_foo=hello");
		expect(fbText).toContain("falling back locally");

		// 3) Remote failure (exit 1): surfaces failure and does NOT run locally!
		await Bun.write(rcFile, "1\n");
		const fail1 = await tool.execute("call-3", { command: "./fakebuild check" });
		expect(fail1.isError).toBe(true);
		expect(textOf(fail1)).toContain("REMOTE_FAIL:1");
		expect(textOf(fail1)).not.toContain("LOCAL_RAN:");
		const logLines = (await fs.readFile(logFile, "utf8")).trim().split("\n");
		expect(logLines).toHaveLength(3);

		// 4) Remote fleetup error (exit 125): surfaces failure and does NOT run locally!
		await Bun.write(rcFile, "125\n");
		const fail125 = await tool.execute("call-4", { command: "./fakebuild check" });
		expect(fail125.isError).toBe(true);
		expect(textOf(fail125)).toContain("REMOTE_FAIL:125");
		expect(textOf(fail125)).not.toContain("LOCAL_RAN:");

		// 5) FLEET_JOB_LOCAL=1 bypasses fleet-job completely.
		await Bun.write(rcFile, "0\n");
		const localRes = await tool.execute("call-5", { command: "FLEET_JOB_LOCAL=1 ./fakebuild check" });
		expect(textOf(localRes)).toContain("LOCAL_RAN:check");
		expect(textOf(localRes)).not.toContain("REMOTE_RAN:");

		// 6) Piped command fails open and runs locally.
		const pipeRes = await tool.execute("call-6", { command: "./fakebuild check | cat" });
		expect(textOf(pipeRes)).toContain("LOCAL_RAN:check");
		expect(textOf(pipeRes)).not.toContain("REMOTE_RAN:");

		// 7) Leading cd into git repo still offloads cleanly.
		const parentTool = new BashTool(
			makeSession(path.dirname(repoDir), {
				"bashOffload.enabled": true,
				"bashOffload.binary": fakeFleet,
				"bashOffload.rules": rules,
			}),
		);
		const cdRes = await parentTool.execute("call-7", {
			command: `cd ${path.basename(repoDir)} && ./fakebuild check`,
		});
		expect(textOf(cdRes)).toContain("REMOTE_RAN:run --cpu 3 --mem 4 -- ./fakebuild check");

		// 8) eval sh() also offloads and falls back locally on exit 3.
		const evalSession = makeSession(repoDir, {
			"bashOffload.enabled": true,
			"bashOffload.binary": fakeFleet,
			"bashOffload.rules": rules,
		});
		await Bun.write(rcFile, "0\n");
		const evalOk = await runEvalShell({ command: "./fakebuild eval-test" }, { session: evalSession });
		expect(evalOk.exitCode).toBe(0);
		expect(evalOk.output).toContain("REMOTE_RAN:run --cpu 3 --mem 4 -- ./fakebuild eval-test");

		await Bun.write(rcFile, "3\n");
		const evalFb = await runEvalShell({ command: "./fakebuild eval-test" }, { session: evalSession });
		expect(evalFb.exitCode).toBe(0);
		expect(evalFb.output).toContain("LOCAL_RAN:eval-test");
	});
});
