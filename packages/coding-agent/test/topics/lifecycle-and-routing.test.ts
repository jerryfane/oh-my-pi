/**
 * Regression contracts for Topics routing and session-lifecycle boundaries:
 *
 * 1. P0: An unseeded first topic (and any VibeSessionRegistry worker) NEVER routes
 *    to the external `agy -p` CLI runner even when `task.agySubagents` matches `task`
 *    and `topicBoard`/`launchSignal`/`launchPreamble`/`onFirstTurn` are all undefined,
 *    while ordinary `task` subagents with the same settings still route to `agy`.
 * 2. P1: Session transitions (`newSession`, `switchSession`) suspend the outgoing
 *    `topicsRegistry()` scope before cancelling async jobs so old records and
 *    `AgentRegistry` refs are detached without tombstoning running topics or
 *    causing `blockedByCollision` when another session has a same-named topic.
 * 3. P1: Inbox `/clear` (`resetSessionContext`) cancels Inbox-owned async jobs
 *    while leaving independent live background topic turns running.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { resolveAgySubagentConfig } from "@oh-my-pi/pi-coding-agent/task/agy-cli-runner";
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createTopicsHost } from "@oh-my-pi/pi-coding-agent/topics/host";
import { sessionInbox } from "@oh-my-pi/pi-coding-agent/topics/inbox";
import { resetTopicsRegistryForTests, topicsRegistry } from "@oh-my-pi/pi-coding-agent/topics/workers";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";

function okResult(options: {
	id: string;
	agent: { name: string; source: ExecutorOptions["agent"]["source"] };
	task: string;
	index?: number;
}): SingleResult {
	return {
		index: options.index ?? 0,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode: 0,
		output: `answer from ${options.id}`,
		stderr: "",
		truncated: false,
		durationMs: 1,
		tokens: 0,
		requests: 0,
	};
}

function writeChildSessionWithInit(parentSessionFile: string, id: string, cwd: string, task: string): string {
	const childFile = path.join(parentSessionFile.slice(0, -6), `${id}.jsonl`);
	fs.mkdirSync(path.dirname(childFile), { recursive: true });
	const header = {
		type: "session",
		version: 3,
		id: `${id}-session`,
		timestamp: new Date().toISOString(),
		cwd,
	};
	const init = {
		type: "session_init",
		id: "init1",
		parentId: null,
		timestamp: new Date().toISOString(),
		systemPrompt: "s",
		task,
		tools: [],
	};
	fs.writeFileSync(childFile, `${JSON.stringify(header)}\n${JSON.stringify(init)}\n`);
	return childFile;
}

describe("topics agy routing guard and lifecycle isolation", () => {
	let tempDir: TempDir;
	let manager: AsyncJobManager;
	const sessions: AgentSession[] = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-topics-lifecycle-");
		manager = new AsyncJobManager({});
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
		resetTopicsRegistryForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		for (const session of sessions.splice(0)) {
			await session.dispose();
		}
		await manager.dispose({ timeoutMs: 100 });
		await AgentLifecycleManager.global().dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
		resetTopicsRegistryForTests();
		IrcBus.resetGlobalForTests();
		tempDir.removeSync();
	});

	function createFakeAgyBin(): string {
		const bin = path.join(tempDir.path(), "fake-agy");
		fs.writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		return bin;
	}

	function createPersistedInboxSession(): {
		session: AgentSession;
		sessionManager: SessionManager;
		toolSession: ToolSession;
	} {
		const cwd = tempDir.path();
		const sessionsDir = path.join(cwd, "sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });
		const sessionManager = SessionManager.create(cwd, sessionsDir);
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const settings = Settings.isolated({ "compaction.enabled": false, "topics.enabled": true });
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Inbox"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, options) => mock.stream(model, context, options),
		});
		const toolSession = {
			cwd,
			settings,
			asyncJobManager: manager,
			sessionManager,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getArtifactsDir: () => {
				const file = sessionManager.getSessionFile();
				return file ? file.slice(0, -6) : null;
			},
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;
		const session: AgentSession = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: { getApiKey: async () => "test-key", getAvailable: () => [mock] } as never,
			asyncJobManager: manager,
			agentId: MAIN_AGENT_ID,
			createTopicsHost: () => createTopicsHost(toolSession, { inbox: sessionInbox(session) }),
		});
		sessions.push(session);
		return { session, sessionManager, toolSession };
	}

	it("never routes an unseeded first topic or Vibe worker to agy-cli-runner even when task.agySubagents matches task", async () => {
		const fakeAgy = createFakeAgyBin();
		const settings = Settings.isolated({
			"task.agyBinary": fakeAgy,
			"task.agySubagents": { task: "gemini-4-neon-medium" },
			"topics.enabled": true,
		});
		const sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		await sessionManager.ensureOnDisk();
		const parent = {
			cwd: tempDir.path(),
			settings,
			asyncJobManager: manager,
			sessionManager,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getArtifactsDir: () => {
				const file = sessionManager.getSessionFile();
				return file ? file.slice(0, -6) : null;
			},
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;

		const captured: ExecutorOptions[] = [];
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			captured.push(options);
			const childFile = writeChildSessionWithInit(
				sessionManager.getSessionFile()!,
				options.id,
				tempDir.path(),
				options.task,
			);
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: childFile,
				status: "idle",
			});
			return okResult(options);
		});

		// Unseeded Topic #1 has no sibling board, no seed preamble, no launchSignal, no onFirstTurn.
		const topicSpawn = await topicsRegistry().spawn(parent, {
			cli: "good",
			name: "FirstTopic",
			title: "First topic",
			prompt: "Start fresh",
		});
		await manager.getJob(topicSpawn.jobId)?.promise;

		const vibeSpawn = await VibeSessionRegistry.global().spawn(parent, {
			cli: "good",
			name: "VibeWorker",
			prompt: "Do work",
		});
		await manager.getJob(vibeSpawn.jobId)?.promise;

		expect(captured).toHaveLength(2);
		const [topicOptions, vibeOptions] = captured;
		expect(topicOptions!.topicBoard).toBeUndefined();
		expect(topicOptions!.launchPreamble).toBeUndefined();
		expect(topicOptions!.launchSignal).toBeUndefined();
		expect(topicOptions!.onFirstTurn).toBeUndefined();

		// Neither Topics nor Vibe workers may route to external agy-cli-runner.
		expect(resolveAgySubagentConfig(topicOptions!)).toBeUndefined();
		expect(resolveAgySubagentConfig(vibeOptions!)).toBeUndefined();

		// Ordinary `task` subagents with the exact same settings still route to agy.
		const ordinaryTaskOptions: ExecutorOptions = {
			cwd: tempDir.path(),
			agent: topicOptions!.agent,
			task: "ordinary delegated task",
			index: 0,
			id: "OrdinaryTask",
			settings,
		};
		expect(resolveAgySubagentConfig(ordinaryTaskOptions)).toEqual({
			binary: fs.realpathSync(fakeAgy),
			model: "gemini-4-neon-medium",
		});
	});

	it("suspends topicsRegistry on newSession and switchSession without blockedByCollision or tombstoning", async () => {
		const cwd = tempDir.path();
		const sessionsDir = path.join(cwd, "sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });

		// Create Session B on disk beforehand (simulating a previously persisted session from a prior process with topic "Diokan").
		const priorManager = new AsyncJobManager({});
		const sessionManagerB = SessionManager.create(cwd, sessionsDir);
		sessionManagerB.appendMessage({ role: "user", content: "session B", timestamp: Date.now() });
		await sessionManagerB.ensureOnDisk();
		const sessionBFile = sessionManagerB.getSessionFile()!;
		const toolSessionB = {
			cwd,
			settings: Settings.isolated({ "compaction.enabled": false, "topics.enabled": true }),
			asyncJobManager: priorManager,
			sessionManager: sessionManagerB,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => sessionManagerB.getSessionId(),
			getSessionFile: () => sessionBFile,
			getArtifactsDir: () => sessionBFile.slice(0, -6),
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const parentFile = options.sessionFile!;
			const childFile = writeChildSessionWithInit(parentFile, options.id, cwd, options.task);
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: childFile,
				status: "idle",
			});
			return okResult(options);
		});

		const spawnedB = await topicsRegistry().spawn(toolSessionB, {
			cli: "good",
			name: "Diokan",
			title: "Diokan B",
			prompt: "hello B",
		});
		await priorManager.getJob(spawnedB.jobId)?.promise;
		await sessionManagerB.flush();
		// Detach Session B as a prior process exit would have done.
		await topicsRegistry().suspendScope(topicsRegistry().ownerScope(toolSessionB), priorManager);
		await priorManager.dispose({ timeoutMs: 100 });
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();

		// Open Session A and spawn a same-named topic "Diokan".
		const { session, sessionManager } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		const sessionAFile = sessionManager.getSessionFile()!;
		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({ title: "Diokan A", name: "Diokan", message: "hello A" });
		await manager.getJob(`${createdA.id}-t1`)?.promise;
		const childFileA = path.resolve(sessionAFile.slice(0, -6), `${createdA.id}.jsonl`);
		const childFileB = path.resolve(sessionBFile.slice(0, -6), `${spawnedB.id}.jsonl`);
		expect(createdA.id).toBe("Diokan");
		expect(topicsRegistry().listIdsByOwner(MAIN_AGENT_ID)).toEqual(["Diokan"]);
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(childFileA);

		// Switch from Session A -> Session B: Session A's scope must suspend so Session B restores without blockedByCollision.
		expect(await session.switchSession(sessionBFile)).toBe(true);
		expect(topicsRegistry().listIdsByOwner(MAIN_AGENT_ID)).toEqual([]);
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();

		const restoredHostB = (await session.getTopicsHost())!;
		expect(restoredHostB.list()).toHaveLength(1);
		expect(restoredHostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(restoredHostB.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(childFileB);

		// Sending a follow-up to the restored Session B topic works without throwing a scope mismatch.
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
			okResult({ id: options.id, agent: options.agent, task: options.message }),
		);
		const sentB = await restoredHostB.send("Diokan", "continue B");
		expect(sentB.mode).toBe("turn");
		await manager.getJob("Diokan-t2")?.promise;
		expect(restoredHostB.list()[0]).toMatchObject({ id: "Diokan", state: "idle", turns: 2 });

		// Switch to /new (without touching getTopicsHost while on /new), then switch back to Session A:
		// SessionTopics must reset its restoration marker and restore Session A cleanly without collision.
		expect(await session.newSession()).toBe(true);
		expect(topicsRegistry().listIdsByOwner(MAIN_AGENT_ID)).toEqual([]);
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();

		expect(await session.switchSession(sessionAFile)).toBe(true);
		const restoredHostA = (await session.getTopicsHost())!;
		expect(restoredHostA.list()).toHaveLength(1);
		expect(restoredHostA.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan A", state: "idle" });
		expect(restoredHostA.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(childFileA);
	});

	it("does not tombstone a running topic when switching away via newSession", async () => {
		const { session, sessionManager } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		const sessionAFile = sessionManager.getSessionFile()!;

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(
				sessionManager.getSessionFile()!,
				options.id,
				tempDir.path(),
				options.task,
			);
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: childFile,
				status: "idle",
			});
			return okResult(options);
		});

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Running topic", name: "Runner", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		// Hold turn 2 in flight; on cancel, simulate executor unregistering the aborted ref.
		const startedTurn2 = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(options => {
			startedTurn2.resolve();
			return new Promise<SingleResult>(resolve => {
				options.signal?.addEventListener(
					"abort",
					() => {
						const ref = AgentRegistry.global().get(options.id);
						if (ref) AgentRegistry.global().unregister(options.id, ref);
						resolve({
							...okResult({ id: options.id, agent: options.agent, task: options.message }),
							exitCode: 1,
							aborted: true,
							abortReason: "cancelled",
						});
					},
					{ once: true },
				);
			});
		});

		await host.send(id, "long turn 2");
		await startedTurn2.promise;

		// Switching away must suspend (not tombstone) the running topic.
		expect(await session.newSession()).toBe(true);
		expect(topicsRegistry().listIdsByOwner(MAIN_AGENT_ID)).toEqual([]);

		// Switching back to Session A must still restore the topic as idle/resumable.
		expect(await session.switchSession(sessionAFile)).toBe(true);
		const restoredHost = (await session.getTopicsHost())!;
		expect(restoredHost.list()).toMatchObject([{ id, title: "Running topic", state: "idle" }]);
	});

	it("preserves live background topic turns across Inbox /clear while still cancelling Inbox async jobs", async () => {
		const { session, sessionManager } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(
				sessionManager.getSessionFile()!,
				options.id,
				tempDir.path(),
				options.task,
			);
			AgentRegistry.global().register({
				id: options.id,
				displayName: options.id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: childFile,
				status: "idle",
			});
			return okResult(options);
		});

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Background topic", name: "BgTopic", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		// Hold turn 2 of the topic in flight.
		const topicTurnStarted = Promise.withResolvers<AbortSignal | undefined>();
		const releaseTopicTurn = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			topicTurnStarted.resolve(options.signal);
			await releaseTopicTurn.promise;
			return okResult({ id: options.id, agent: options.agent, task: options.message });
		});

		await host.send(id, "keep running during clear");
		const topicSignal = await topicTurnStarted.promise;
		const topicJob = manager.getJob(`${id}-t2`)!;

		// Start an ordinary Inbox-owned background bash job alongside the topic turn.
		let inboxAborted = false;
		const inboxJobId = manager.register(
			"bash",
			"inbox sleep",
			async ({ signal }) => {
				await new Promise<void>(resolve => {
					signal.addEventListener(
						"abort",
						() => {
							inboxAborted = true;
							resolve();
						},
						{ once: true },
					);
				});
				return "done";
			},
			{ ownerId: MAIN_AGENT_ID },
		);

		// Run /clear on Inbox.
		expect(await session.resetSessionContext()).toBeDefined();

		// Inbox's own job must be cancelled; the independent topic turn must keep running.
		expect(inboxAborted).toBe(true);
		expect(manager.getJob(inboxJobId)?.status).toBe("cancelled");
		expect(topicSignal?.aborted).toBe(false);
		expect(topicJob.status).toBe("running");

		// Release the topic turn and confirm it settles cleanly to idle.
		releaseTopicTurn.resolve();
		await topicJob.promise;
		expect(topicJob.status).toBe("completed");
		expect(host.list()).toMatchObject([{ id, title: "Background topic", state: "idle", turns: 2 }]);
	});
});
