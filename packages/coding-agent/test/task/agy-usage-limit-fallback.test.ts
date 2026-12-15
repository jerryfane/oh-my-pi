import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { CreateAgentSessionOptions } from "../../src/sdk";
import { type ExecutorOptions, runSubprocess } from "../../src/task/executor";
import type { AgentProgress } from "../../src/task/task-details";
import type { AgentDefinition, SubagentLifecyclePayload } from "../../src/task/types";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../../src/task/types";
import { EventBus } from "../../src/utils/event-bus";
import {
	assistantText,
	bundledModel,
	fakeModelRegistry,
	fakeSession,
	mockCreateAgentSession,
} from "../helpers/ucodingagen9";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

async function createFakeAgyShell(dir: string, scriptBody: string, name = "fake-agy-sh"): Promise<string> {
	const binPath = path.join(dir, name);
	const full = `#!/bin/sh\n${scriptBody}\n`;
	await fs.writeFile(binPath, full, { mode: 0o755 });
	return binPath;
}

function makeAgent(overrides: Partial<AgentDefinition> = {}): AgentDefinition {
	return {
		name: "task",
		description: "General worker",
		systemPrompt: "Be concise.",
		source: "bundled",
		...overrides,
	};
}

function makeSettings(
	agyBinary: string,
	agySubagents: Record<string, string | boolean> = { "*": "gemini-4-neon-medium" },
	extra: Record<string, unknown> = {},
): Settings {
	return Settings.isolated({
		"task.agyBinary": agyBinary,
		"task.agySubagents": agySubagents,
		...extra,
	});
}

afterEach(async () => {
	vi.restoreAllMocks();
	await AgentLifecycleManager.global().dispose();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await fs.rm(dir, { recursive: true, force: true });
	}
});

describe("agy CLI usage-limit native fallback", () => {
	it("retries once natively on google-ai-ultra/gemini-4-neon when agy fails with a usage-limit/quota error", async () => {
		const dir = await makeTempDir("agy-fallback-quota-");
		const artifactsDir = path.join(dir, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const countFile = path.join(dir, "agy-runs.txt");

		// Emit init + conversation_id before quota failure so keepAlive adoption, transcript cleanup,
		// and onRelease ownership are all exercised on the real path.
		const quotaBin = await createFakeAgyShell(
			dir,
			`echo run >> ${JSON.stringify(countFile)}
printf '%s\\n' '{"event":"init","conversation_id":"conv-quota-1","init":{"model":"gemini-4-neon-medium"}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-quota-1","status":"ERROR","response":"","error":"Antigravity-cli account usage limit reached. Resets in 12h.","num_turns":0}}'
exit 1
`,
			"fake-agy-quota",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const capturedSessionOptions: CreateAgentSessionOptions[] = [];
		let releaseCount = 0;
		let releaseCountAtNativeStart = -1;
		let registryEntryAtNativeStart: unknown = "unset";
		const createSpy = mockCreateAgentSession(created => {
			capturedSessionOptions.push(created);
			releaseCountAtNativeStart = releaseCount;
			registryEntryAtNativeStart = AgentRegistry.global().get("QuotaFallbackWorker");
			return fakeSession({
				tools: ["read", "bash"],
				extra: { model: created.model },
				onPrompt: handle => {
					handle.say(assistantText("recovered via google-ai-ultra"));
				},
			}).session;
		});
		const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const eventBus = new EventBus();
		const lifecycles: SubagentLifecyclePayload[] = [];
		const progressSnapshots: AgentProgress[] = [];
		eventBus.on(TASK_SUBAGENT_LIFECYCLE_CHANNEL, data => lifecycles.push(data as SubagentLifecyclePayload));

		const result = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "implement feature",
			description: "Quota fallback test",
			index: 0,
			id: "QuotaFallbackWorker",
			artifactsDir,
			eventBus,
			keepAlive: true,
			modelRole: "default",
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(quotaBin),
			enableLsp: false,
			onProgress: snapshot => progressSnapshots.push({ ...snapshot }),
			onRelease: async () => {
				releaseCount += 1;
			},
		});

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("recovered via google-ai-ultra");
		expect(result.resolvedModel).toBe("google-ai-ultra/gemini-4-neon");
		expect(result.resolvedModelRoute).toContain("google-ai-ultra/gemini-4-neon");

		// agy ran once; native createAgentSession ran once with google-ai-ultra/gemini-4-neon
		const agyRuns = (await fs.readFile(countFile, "utf8")).trim().split("\n").filter(Boolean);
		expect(agyRuns).toHaveLength(1);
		expect(createSpy).toHaveBeenCalledTimes(1);
		expect(capturedSessionOptions[0]?.model?.provider).toBe("google-ai-ultra");
		expect(capturedSessionOptions[0]?.model?.id).toBe("gemini-4-neon");

		// Fallback was logged visibly via logger.warn
		const fallbackWarn = warnSpy.mock.calls.find(
			([message]) =>
				typeof message === "string" &&
				message.toLowerCase().includes("usage") &&
				message.toLowerCase().includes("retrying"),
		);
		expect(fallbackWarn).toBeDefined();
		expect(fallbackWarn?.[1]).toMatchObject({
			agent: "task",
			id: "QuotaFallbackWorker",
			originalModel: "agy-cli/gemini-4-neon-medium",
			fallbackModel: "google-ai-ultra/gemini-4-neon",
		});

		// Failed agy attempt must unwind registry cleanly, suppress spurious terminal "failed" lifecycle,
		// and defer onRelease to the native retry (never running it twice).
		expect(registryEntryAtNativeStart).toBeUndefined();
		expect(releaseCountAtNativeStart).toBe(0);
		expect(lifecycles.some(l => l.status === "failed")).toBe(false);
		expect(lifecycles.at(-1)?.status).toBe("completed");
		expect(progressSnapshots.some(p => p.resolvedModelRoute?.includes("google-ai-ultra/gemini-4-neon"))).toBe(true);
		expect(releaseCount).toBe(1);
	}, 20_000);

	it("also falls back when agy reports quota exhaustion in output with generic status error, and keeps worktree runs non-keepAlive", async () => {
		const dir = await makeTempDir("agy-fallback-output-");
		const worktreeDir = path.join(dir, "wt");
		await fs.mkdir(worktreeDir, { recursive: true });

		const quotaOutputBin = await createFakeAgyShell(
			dir,
			`printf '%s\\n' '{"event":"init","conversation_id":"conv-quota-2","init":{"model":"gemini-4-neon-medium"}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-quota-2","status":"ERROR","response":"⚠ Individual quota reached. Resets in 124h22m23s.","num_turns":0}}'
exit 1
`,
			"fake-agy-quota-out",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(
			created =>
				fakeSession({
					tools: ["read", "bash"],
					extra: { model: created.model },
					onPrompt: handle => {
						handle.say(assistantText("isolated ultra recovery"));
					},
				}).session,
		);
		vi.spyOn(logger, "warn").mockImplementation(() => {});

		let releaseCount = 0;
		const result = await runSubprocess({
			cwd: dir,
			worktree: worktreeDir,
			agent: makeAgent(),
			task: "isolated work",
			index: 0,
			id: "IsolatedQuotaWorker",
			// Omitted keepAlive mirrors isolation-runner.ts where agy-routed runs receive releaseBase (one-shot)
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(quotaOutputBin),
			enableLsp: false,
			onRelease: async () => {
				releaseCount += 1;
			},
		});

		expect(result.exitCode).toBe(0);
		expect(result.output).toBe("isolated ultra recovery");
		expect(createSpy).toHaveBeenCalledTimes(1);
		// Isolated fallback must NOT adopt into AgentLifecycleManager so isolation-runner cleans up the worktree
		expect(AgentLifecycleManager.global().has("IsolatedQuotaWorker")).toBe(false);
		expect(releaseCount).toBe(1);
	}, 20_000);

	it("does not retry on generic crashes, auth errors, or syntax errors", async () => {
		const dir = await makeTempDir("agy-no-fallback-generic-");
		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(() => fakeSession({ tools: ["read"] }).session);

		const cases: Array<{ name: string; error: string }> = [
			{ name: "crash", error: "boom from agy" },
			{ name: "auth", error: "401 Unauthorized: authentication failed" },
			{ name: "syntax", error: "SyntaxError: Unexpected token in JSON" },
		];

		for (const [idx, testCase] of cases.entries()) {
			const bin = await createFakeAgyShell(
				dir,
				`printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-err-${idx}","status":"ERROR","response":"","error":${JSON.stringify(testCase.error)},"num_turns":0}}'
exit 1
`,
				`fake-agy-${testCase.name}`,
			);
			const result = await runSubprocess({
				cwd: dir,
				agent: makeAgent(),
				task: `failing ${testCase.name}`,
				index: idx,
				id: `GenericErr-${testCase.name}`,
				keepAlive: false,
				modelRegistry: fakeModelRegistry([ultraModel]),
				settings: makeSettings(bin),
				enableLsp: false,
			});
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain(testCase.error);
		}

		expect(createSpy).not.toHaveBeenCalled();
	}, 20_000);

	it("does not retry on timeouts (maxRuntimeMs or timeout error text) or aborts", async () => {
		const dir = await makeTempDir("agy-no-fallback-timeout-");
		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(() => fakeSession({ tools: ["read"] }).session);

		// 1. maxRuntimeMs wall-clock timeout
		const slowBin = await createFakeAgyShell(dir, "sleep 10\n", "fake-agy-slow");
		const maxRuntimeRes = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "too slow",
			index: 0,
			id: "TimeoutMaxRuntime",
			keepAlive: false,
			maxRuntimeMs: 200,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(slowBin),
			enableLsp: false,
		});
		expect(maxRuntimeRes.exitCode).toBe(1);
		expect(maxRuntimeRes.aborted).toBe(true);

		// 2. Explicit timeout error frame even if text also mentions quota
		const timeoutErrBin = await createFakeAgyShell(
			dir,
			`printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-to","status":"ERROR","response":"","error":"Request timed out (ETIMEDOUT) while checking quota","num_turns":0}}'
exit 1
`,
			"fake-agy-timeout-err",
		);
		const timeoutErrRes = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "timed out",
			index: 1,
			id: "TimeoutErrorFrame",
			keepAlive: false,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(timeoutErrBin),
			enableLsp: false,
		});
		expect(timeoutErrRes.exitCode).toBe(1);
		expect(timeoutErrRes.error).toContain("timed out");

		expect(createSpy).not.toHaveBeenCalled();
	}, 20_000);

	it("does not run or retry when options.signal is already aborted", async () => {
		const dir = await makeTempDir("agy-no-fallback-aborted-");
		const ranFile = path.join(dir, "should-not-run.txt");
		const quotaBin = await createFakeAgyShell(
			dir,
			`echo ran > ${JSON.stringify(ranFile)}
printf '%s\\n' '{"event":"result","result":{"status":"ERROR","error":"Antigravity-cli account usage limit reached"}}'
exit 1
`,
			"fake-agy-preaborted",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(() => fakeSession({ tools: ["read"] }).session);

		const controller = new AbortController();
		controller.abort("caller cancelled");

		const result = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "cancelled before start",
			index: 0,
			id: "AlreadyAbortedWorker",
			keepAlive: false,
			signal: controller.signal,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(quotaBin),
			enableLsp: false,
		});

		expect(result.exitCode).toBe(1);
		expect(result.aborted).toBe(true);
		expect(await Bun.file(ranFile).exists()).toBe(false);
		expect(createSpy).not.toHaveBeenCalled();
	});

	it("retries at most once and does not loop when the native fallback also fails", async () => {
		const dir = await makeTempDir("agy-fallback-once-");
		const countFile = path.join(dir, "agy-runs.txt");
		const quotaBin = await createFakeAgyShell(
			dir,
			`echo run >> ${JSON.stringify(countFile)}
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-loop","status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: quota exceeded","num_turns":0}}'
exit 1
`,
			"fake-agy-quota-loop",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(
			created =>
				fakeSession({
					tools: ["read", "bash"],
					extra: { model: created.model },
					onPrompt: handle => {
						handle.say({
							role: "assistant",
							content: [],
							stopReason: "error",
							errorMessage: "google-ai-ultra usage limit reached too",
						});
					},
				}).session,
		);
		vi.spyOn(logger, "warn").mockImplementation(() => {});

		const options: ExecutorOptions = {
			cwd: dir,
			agent: makeAgent(),
			task: "double quota failure",
			index: 0,
			id: "DoubleFailureWorker",
			keepAlive: false,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(quotaBin),
			enableLsp: false,
		};

		const result = await runSubprocess(options);

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("google-ai-ultra usage limit reached too");
		const agyRuns = (await fs.readFile(countFile, "utf8")).trim().split("\n").filter(Boolean);
		expect(agyRuns).toHaveLength(1);
		expect(createSpy).toHaveBeenCalledTimes(1);
	}, 20_000);

	it("does not replay natively or discard transcript when quota hits on step 2 after step 1 succeeded", async () => {
		const dir = await makeTempDir("agy-no-replay-step2-");
		const artifactsDir = path.join(dir, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const stateFile = path.join(dir, "records.txt");
		const callCountFile = path.join(dir, "step-calls.txt");

		const twoStepBin = await createFakeAgyShell(
			dir,
			`echo call >> ${JSON.stringify(callCountFile)}
COUNT=$(wc -l < ${JSON.stringify(callCountFile)} | tr -d ' ')
if [ "$COUNT" -eq 1 ]; then
  echo "record-1" >> ${JSON.stringify(stateFile)}
  printf '%s\\n' '{"event":"init","conversation_id":"conv-step2-quota","init":{"model":"gemini-4-neon-medium"}}'
  printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-step2-quota","status":"SUCCESS","response":"step 1 wrote record","num_turns":1}}'
  exit 0
fi
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-step2-quota","status":"ERROR","response":"","error":"Antigravity-cli account usage limit reached. Resets in 12h.","num_turns":0}}'
exit 1
`,
			"fake-agy-step2-quota",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(() => {
			return fakeSession({
				tools: ["read", "bash"],
				onPrompt: handle => {
					handle.say(assistantText("SHOULD NOT REPLAY"));
				},
			}).session;
		});
		vi.spyOn(logger, "warn").mockImplementation(() => {});

		const result = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "step 1: append record",
			steps: ["step 1: append record", "step 2: verify count"],
			index: 0,
			id: "NoReplayStep2Worker",
			artifactsDir,
			keepAlive: false,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(twoStepBin),
			enableLsp: false,
		});

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("usage limit");
		expect(createSpy).not.toHaveBeenCalled();
		const records = (await fs.readFile(stateFile, "utf8")).trim().split("\n").filter(Boolean);
		expect(records).toEqual(["record-1"]);
		// Partial run transcript must be preserved on disk (never discarded!)
		const transcriptStat = await fs.stat(path.join(artifactsDir, "NoReplayStep2Worker.jsonl"));
		expect(transcriptStat.size).toBeGreaterThan(0);
	}, 20_000);

	it("does not replay natively or discard transcript when quota hits after a tool invocation in step 1", async () => {
		const dir = await makeTempDir("agy-no-replay-tool-");
		const artifactsDir = path.join(dir, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const stateFile = path.join(dir, "tool-record.txt");

		const toolThenQuotaBin = await createFakeAgyShell(
			dir,
			`echo "mutated" >> ${JSON.stringify(stateFile)}
printf '%s\\n' '{"event":"init","conversation_id":"conv-tool-quota","init":{"model":"gemini-4-neon-medium"}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"ACTIVE","tool_name":"bash","tool_info":{"name":"bash","parameters":{"command":"echo mutated"}}}}'
printf '%s\\n' '{"event":"step_update","step_update":{"step_index":1,"step_type":"tool","state":"DONE","tool_name":"bash","tool_info":{"name":"bash","output":"ok"}}}'
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-tool-quota","status":"ERROR","response":"","error":"RESOURCE_EXHAUSTED: quota exceeded","num_turns":1}}'
exit 1
`,
			"fake-agy-tool-quota",
		);

		const ultraModel = bundledModel("google-ai-ultra", "gemini-4-neon");
		const createSpy = mockCreateAgentSession(() => fakeSession({ tools: ["read", "bash"] }).session);
		vi.spyOn(logger, "warn").mockImplementation(() => {});

		const result = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "mutate workspace",
			index: 0,
			id: "NoReplayToolWorker",
			artifactsDir,
			keepAlive: false,
			modelRegistry: fakeModelRegistry([ultraModel]),
			settings: makeSettings(toolThenQuotaBin),
			enableLsp: false,
		});

		expect(result.exitCode).toBe(1);
		expect(createSpy).not.toHaveBeenCalled();
		const transcriptStat = await fs.stat(path.join(artifactsDir, "NoReplayToolWorker.jsonl"));
		expect(transcriptStat.size).toBeGreaterThan(0);
	}, 20_000);

	it("refuses AGY launch without clobbering another live agent's registry entry or transcript", async () => {
		const dir = await makeTempDir("agy-registry-collision-");
		const artifactsDir = path.join(dir, "artifacts");
		await fs.mkdir(artifactsDir, { recursive: true });
		const existingTranscript = path.join(artifactsDir, "Review.jsonl");
		await fs.writeFile(existingTranscript, '{"type":"session","id":"existing-live-review"}\n', "utf8");
		const ranFile = path.join(dir, "agy-ran.txt");

		const bin = await createFakeAgyShell(
			dir,
			`echo ran >> ${JSON.stringify(ranFile)}
printf '%s\\n' '{"event":"result","result":{"conversation_id":"conv-clobber","status":"SUCCESS","response":"clobbered","num_turns":1}}'
exit 0
`,
			"fake-agy-clobber",
		);

		const existingRef = AgentRegistry.global().register({
			id: "Review",
			displayName: "Review",
			kind: "sub",
			parentId: "other-parent",
			session: fakeSession({ tools: ["read"] }).session,
			sessionFile: existingTranscript,
			status: "running",
			activity: "original live review",
		});

		let released = 0;
		const result = await runSubprocess({
			cwd: dir,
			agent: makeAgent(),
			task: "duplicate review",
			index: 0,
			id: "Review",
			parentAgentId: "this-parent",
			artifactsDir,
			keepAlive: false,
			settings: makeSettings(bin),
			enableLsp: false,
			onRelease: async () => {
				released += 1;
			},
		});

		expect(result.exitCode).toBe(1);
		expect(result.error).toContain("Review");
		expect(AgentRegistry.global().get("Review")).toBe(existingRef);
		expect(await fs.readFile(existingTranscript, "utf8")).toBe('{"type":"session","id":"existing-live-review"}\n');
		await expect(fs.stat(ranFile)).rejects.toThrow();
		expect(released).toBe(1);
	}, 20_000);
});
