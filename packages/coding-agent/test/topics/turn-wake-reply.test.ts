/**
 * Regression contracts for Topics/Vibe turn-ownership, wake, and reply-lifecycle P1s:
 *
 * 1. P1-13: `#finishTurn` keeps `record.turn` occupied (`settling = true`) across
 *    persistence awaits so concurrent `send()`/`enqueue()` queues safely and `close()`
 *    is rejected until settlement completes; `close()` marks `record.closing = true`
 *    synchronously before awaiting persistence so concurrent `send()`/`enqueue()`/`close()`
 *    and queued drains cannot start turns on a closing topic.
 * 2. P1-4: Late topic replies never wake a replacement Inbox transcript: `/clear`
 *    aborts the Inbox epoch signal attached to Inbox asks so `answerAskers` drops them,
 *    and `switchSession`/`newSession` suspension skips `onTurnSettled` on both success
 *    and failure paths.
 * 3. P1-2: Independent running topics (`deliverResults === false`) do not hold an
 *    unrelated Inbox run open in `computeOwnerWake` / `AgentSession.wakeSources`,
 *    while a topic with a live, non-aborted ask from Inbox still does (and stops
 *    holding once `/clear` aborts that ask's epoch).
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
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { computeOwnerWake } from "@oh-my-pi/pi-coding-agent/session/owner-wake";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
	output?: string;
}): SingleResult {
	return {
		index: 0,
		id: options.id,
		agent: options.agent.name,
		agentSource: options.agent.source,
		task: options.task,
		exitCode: 0,
		output: options.output ?? `answer from ${options.id}`,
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

describe("topics turn-ownership, wake, and reply lifecycle", () => {
	let tempDir: TempDir;
	let manager: AsyncJobManager;
	const sessions: AgentSession[] = [];
	const cleanupReleases: Array<() => void> = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-topics-turn-wake-reply-");
		manager = new AsyncJobManager({});
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
		resetTopicsRegistryForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const release of cleanupReleases.splice(0)) release();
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

	function createPersistedInboxSession(options?: { withInbox?: boolean; onModelCall?: () => string }): {
		session: AgentSession;
		sessionManager: SessionManager;
		toolSession: ToolSession;
		getModelCalls: () => number;
	} {
		const cwd = tempDir.path();
		const sessionsDir = path.join(cwd, "sessions");
		fs.mkdirSync(sessionsDir, { recursive: true });
		const sessionManager = SessionManager.create(cwd, sessionsDir);
		sessionManager.appendMessage({ role: "user", content: "hello", timestamp: Date.now() });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"topics.enabled": true,
		});
		let modelCalls = 0;
		const mock = createMockModel({
			handler: () => {
				modelCalls++;
				return { content: [options?.onModelCall?.() ?? `inbox reply ${modelCalls}`] };
			},
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Inbox"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, streamOptions) => mock.stream(model, context, streamOptions),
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
			modelRegistry: {
				getApiKey: async () => "test-key",
				getAvailable: () => [mock],
				find: (provider: string, id: string) => (provider === mock.provider && id === mock.id ? mock : undefined),
			} as never,
			asyncJobManager: manager,
			agentRegistry: AgentRegistry.global(),
			agentId: MAIN_AGENT_ID,
			createTopicsHost: () =>
				createTopicsHost(toolSession, options?.withInbox === false ? {} : { inbox: sessionInbox(session) }),
		});
		AgentRegistry.global().register({
			id: MAIN_AGENT_ID,
			displayName: MAIN_AGENT_ID,
			kind: "main",
			session,
			sessionFile: sessionManager.getSessionFile() ?? null,
			status: "idle",
		});
		sessions.push(session);
		return { session, sessionManager, toolSession, getModelCalls: () => modelCalls };
	}

	function mockSpawnToIdle(sessionManager: SessionManager) {
		return vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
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
	}

	// -------------------------------------------------------------------------
	// P1-13: Turn ownership across #finishTurn awaits and close() persistence
	// -------------------------------------------------------------------------

	it("P1-13: keeps turn ownership across #finishTurn persistence await so concurrent send queues and close is rejected", async () => {
		const { session, sessionManager, toolSession } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Diokan", name: "Diokan", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const settledEvents: string[] = [];
		const unsub = topicsRegistry().onChange(change => {
			if (change.id === id && change.reason === "turn-settled") settledEvents.push(change.id);
		});

		const followUpCalls: string[] = [];
		const turn2Release = Promise.withResolvers<void>();
		const turn3Started = Promise.withResolvers<string>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUpCalls.push(options.message);
			if (followUpCalls.length === 1) {
				await turn2Release.promise;
				return okResult({ id: options.id, agent: options.agent, task: options.message, output: "t2 done" });
			}
			turn3Started.resolve(options.message);
			return okResult({ id: options.id, agent: options.agent, task: options.message, output: "t3 done" });
		});

		// Start turn 2 and let its turn-started lifecycle flush complete normally.
		await host.send(id, "turn 2");
		await Bun.sleep(10);
		expect(followUpCalls).toEqual(["turn 2"]);

		// Intercept the next sessionManager.flush() (which is #finishTurn's turn-settled flush).
		const origFlush = sessionManager.flush.bind(sessionManager);
		const settleFlushReached = Promise.withResolvers<void>();
		const releaseSettleFlush = Promise.withResolvers<void>();
		let pausedOnce = false;
		vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
			if (!pausedOnce) {
				pausedOnce = true;
				settleFlushReached.resolve();
				await releaseSettleFlush.promise;
			}
			return origFlush();
		});

		// Finish turn 2 so #finishTurn enters the turn-settled persistence await.
		turn2Release.resolve();
		await settleFlushReached.promise;

		// While #finishTurn is awaiting persistence:
		// 1. No turn-settled event has been emitted yet.
		expect(settledEvents).toHaveLength(0);
		// 2. close() MUST be rejected because turn 2 still owns the topic.
		await expect(topicsRegistry().close(toolSession, id)).rejects.toThrow("is working");
		// 3. send() MUST queue onto record.queue rather than launching turn 3 concurrently.
		const concurrentSend = await topicsRegistry().send(toolSession, {
			session: id,
			message: "during settle flush",
		});
		expect(concurrentSend.mode).toBe("queued");
		expect(followUpCalls).toEqual(["turn 2"]);

		// Release the persistence flush: turn 2 settles and drains the queued turn ONCE.
		releaseSettleFlush.resolve();
		await manager.getJob(`${id}-t2`)?.promise;
		const turn3Message = await turn3Started.promise;
		expect(turn3Message).toBe("during settle flush");
		await manager.getJob(`${id}-t3`)?.promise;
		unsub();

		expect(followUpCalls).toEqual(["turn 2", "during settle flush"]);
		expect(settledEvents).toHaveLength(2);
		expect(host.list()).toMatchObject([{ id, state: "idle", turns: 3 }]);
	});

	it("P1-13: guards send, enqueue, duplicate close, and turn-settled drain against record.closing", async () => {
		const { session, sessionManager, toolSession } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Closing", name: "Closing", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const followUpSpy = vi
			.spyOn(executorModule, "runSubagentFollowUpTurn")
			.mockImplementation(async options =>
				okResult({ id: options.id, agent: options.agent, task: options.message }),
			);

		// Pause flush while close() is persisting the closed tombstone.
		const origFlush = sessionManager.flush.bind(sessionManager);
		const closeFlushReached = Promise.withResolvers<void>();
		const releaseCloseFlush = Promise.withResolvers<void>();
		let pausedClose = false;
		vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
			if (!pausedClose) {
				pausedClose = true;
				closeFlushReached.resolve();
				await releaseCloseFlush.promise;
			}
			return origFlush();
		});

		const closePromise = topicsRegistry().close(toolSession, id);
		await closeFlushReached.promise;

		// While close() is mid-persistence: send, enqueue, and duplicate close MUST all reject.
		await expect(topicsRegistry().send(toolSession, { session: id, message: "race send" })).rejects.toThrow(/clos/i);
		expect(() =>
			topicsRegistry().enqueue(toolSession, id, { text: "race enqueue", from: MAIN_AGENT_ID, askId: "m1" }),
		).toThrow(/clos/i);
		await expect(topicsRegistry().close(toolSession, id)).rejects.toThrow(/clos/i);

		releaseCloseFlush.resolve();
		await closePromise;

		expect(followUpSpy).not.toHaveBeenCalled();
		expect(host.list()).toMatchObject([{ id, state: "closed", turns: 1 }]);
	});

	it("P1-13: does not start a queued turn if a turn-settled listener initiates close()", async () => {
		const { session, sessionManager, toolSession } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "CloseOnSettle", name: "CloseOnSettle", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const turn2Release = Promise.withResolvers<void>();
		const followUpCalls: string[] = [];
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUpCalls.push(options.message);
			if (followUpCalls.length === 1) await turn2Release.promise;
			return okResult({ id: options.id, agent: options.agent, task: options.message });
		});

		await host.send(id, "turn 2");
		await Bun.sleep(10);
		// Queue a message while turn 2 is running.
		const queued = await host.send(id, "queued behind turn 2");
		expect(queued.mode).toBe("queued");

		// Synchronously start close() from the turn-settled listener.
		let closePromise: Promise<void> | undefined;
		const unsub = topicsRegistry().onChange(change => {
			if (change.id === id && change.reason === "turn-settled") {
				closePromise = topicsRegistry().close(toolSession, id);
			}
		});

		turn2Release.resolve();
		await manager.getJob(`${id}-t2`)?.promise;
		unsub();
		expect(closePromise).toBeDefined();
		await closePromise;

		// The queued message must NOT have started a turn 3 on the closing/closed topic.
		expect(followUpCalls).toEqual(["turn 2"]);
		expect(host.list()).toMatchObject([{ id, state: "closed", turns: 2 }]);
	});

	// -------------------------------------------------------------------------
	// P1-4: Late topic replies must not wake a replacement Inbox transcript
	// -------------------------------------------------------------------------

	it("P1-4: drops a late topic reply to Inbox after /clear instead of waking the replacement transcript", async () => {
		const { session, sessionManager, getModelCalls } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Diokan", name: "Diokan", message: "initial" });
		await manager.getJob(`${id}-t1`)?.promise;

		const turn2Started = Promise.withResolvers<void>();
		const turn2Release = Promise.withResolvers<string>();
		const turn3Started = Promise.withResolvers<void>();
		let followUpCount = 0;
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			followUpCount++;
			if (followUpCount === 1) {
				turn2Started.resolve();
				const output = await turn2Release.promise;
				return okResult({ id: options.id, agent: options.agent, task: options.message, output });
			}
			turn3Started.resolve();
			return okResult({ id: options.id, agent: options.agent, task: options.message, output: "fresh reply" });
		});

		const deliveredToInbox: string[] = [];
		const origDeliver = session.deliverIrcMessage.bind(session);
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			deliveredToInbox.push(message.body);
			return origDeliver(message);
		});

		// Pre-/clear Inbox asks Diokan via IRC (routed through createTopicsHost -> routeTopicMessage).
		const receipt1 = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "check clause 4" });
		expect(receipt1.outcome).toBe("woken");
		await turn2Started.promise;

		// Owner runs /clear on Inbox while Diokan is still working on the pre-/clear ask.
		expect(await session.resetSessionContext()).toBeDefined();
		const callsAfterClear = getModelCalls();

		// Diokan's turn 2 now settles with its answer: it MUST NOT be delivered to or wake the cleared Inbox.
		turn2Release.resolve("Clause 4 is final.");
		await manager.getJob(`${id}-t2`)?.promise;
		await Bun.sleep(20);

		expect(deliveredToInbox).toEqual([]);
		expect(getModelCalls()).toBe(callsAfterClear);

		// Positive path: a NEW ask from the post-/clear Inbox DOES deliver its reply to the new transcript.
		const receipt2 = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "new question after clear" });
		expect(receipt2.outcome).toBe("woken");
		await turn3Started.promise;
		await manager.getJob(`${id}-t3`)?.promise;
		await session.waitForIdle();

		expect(deliveredToInbox).toEqual(["fresh reply"]);
	});

	it("P1-4: skips onTurnSettled when a topic is suspended by switchSession / newSession", async () => {
		// Even without an `inbox` passed to createTopicsHost, record.suspended must suppress late wake relays.
		const { session, sessionManager } = createPersistedInboxSession({ withInbox: false });
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "SuspendTopic", name: "SuspendTopic", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const turn2Started = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(options => {
			turn2Started.resolve();
			return new Promise<SingleResult>(resolve => {
				options.signal?.addEventListener(
					"abort",
					() => {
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

		const deliveredToInbox: string[] = [];
		const origDeliver = session.deliverIrcMessage.bind(session);
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			deliveredToInbox.push(message.body);
			return origDeliver(message);
		});

		// Inbox asks the topic; turn 2 begins.
		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "work before switch" });
		expect(receipt.outcome).toBe("woken");
		await turn2Started.promise;

		// Switch away via newSession(): suspends the outgoing topic scope and cancels turn 2.
		expect(await session.newSession()).toBe(true);
		await manager.getJob(`${id}-t2`)?.promise.catch(() => {});
		await Bun.sleep(20);

		// No aborted wake-relay may reach the new Inbox session.
		expect(deliveredToInbox).toEqual([]);
	});

	it("P1-4: skips onTurnSettled on the catch path when a suspended topic turn throws", async () => {
		const { session, sessionManager } = createPersistedInboxSession({ withInbox: false });
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "ThrowSuspend", name: "ThrowSuspend", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const turn2Started = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(options => {
			turn2Started.resolve();
			return new Promise<SingleResult>((_resolve, reject) => {
				options.signal?.addEventListener("abort", () => reject(new Error("transport closed during suspend")), {
					once: true,
				});
			});
		});

		const deliveredToInbox: string[] = [];
		const origDeliver = session.deliverIrcMessage.bind(session);
		vi.spyOn(session, "deliverIrcMessage").mockImplementation(async message => {
			deliveredToInbox.push(message.body);
			return origDeliver(message);
		});

		const receipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "throw before switch" });
		expect(receipt.outcome).toBe("woken");
		await turn2Started.promise;

		expect(await session.newSession()).toBe(true);
		await manager.getJob(`${id}-t2`)?.promise.catch(() => {});
		await Bun.sleep(20);

		expect(deliveredToInbox).toEqual([]);
	});

	// -------------------------------------------------------------------------
	// P1-2: Independent topic work must not hold an unrelated Inbox run open
	// -------------------------------------------------------------------------

	it("P1-2: excludes independent running topics from computeOwnerWake and Inbox wakeSources, while still waiting on live Inbox asks", async () => {
		const { session, sessionManager } = createPersistedInboxSession();
		await sessionManager.ensureOnDisk();
		mockSpawnToIdle(sessionManager);

		const host = (await session.getTopicsHost())!;
		const { id } = await host.create({ title: "Independent", name: "Independent", message: "turn 1" });
		await manager.getJob(`${id}-t1`)?.promise;

		const ref = AgentRegistry.global().get(id)!;
		const markTopicRunning = () => {
			const runningSession = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
			AgentRegistry.global().unregister(id, ref);
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: runningSession,
				sessionFile: ref.sessionFile,
				status: "running",
			});
		};
		const markTopicIdle = () => {
			const current = AgentRegistry.global().get(id);
			if (current) AgentRegistry.global().unregister(id, current);
			AgentRegistry.global().register({
				id,
				displayName: id,
				kind: "sub",
				parentId: MAIN_AGENT_ID,
				session: null,
				sessionFile: ref.sessionFile,
				status: "idle",
			});
		};

		// 1. Start an INDEPENDENT owner-facing turn on the topic (via host.send, not an Inbox ask).
		const ownerTurnStarted = Promise.withResolvers<void>();
		const ownerTurnRelease = Promise.withResolvers<void>();
		const askTurnStarted = Promise.withResolvers<void>();
		const askTurnRelease = Promise.withResolvers<void>();
		cleanupReleases.push(
			() => ownerTurnRelease.resolve(),
			() => askTurnRelease.resolve(),
		);
		let turnCalls = 0;
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options => {
			turnCalls++;
			markTopicRunning();
			if (turnCalls === 1) {
				ownerTurnStarted.resolve();
				await ownerTurnRelease.promise;
			} else {
				askTurnStarted.resolve();
				await askTurnRelease.promise;
			}
			markTopicIdle();
			return okResult({ id: options.id, agent: options.agent, task: options.message });
		});

		await host.send(id, "independent owner work");
		await ownerTurnStarted.promise;

		// Independent topic must NOT appear in computeOwnerWake or hold an unrelated Inbox run open.
		expect(computeOwnerWake(manager, AgentRegistry.global(), MAIN_AGENT_ID)).toEqual({
			jobs: [],
			jobsWake: false,
			agents: [],
		});
		await session.prompt("unrelated inbox prompt");
		await session.waitForIdle();
		await Promise.resolve();
		expect(session.wakeSources).toBeUndefined();
		expect(session.isRunActive).toBe(false);

		// 2. While the independent turn is still running, Inbox queues an ask: computeOwnerWake MUST now include it.
		const queuedReceipt = await IrcBus.global().send({ from: MAIN_AGENT_ID, to: id, body: "please answer me" });
		expect(queuedReceipt.outcome).toBe("queued");
		expect(computeOwnerWake(manager, AgentRegistry.global(), MAIN_AGENT_ID).agents).toEqual([id]);

		// Release the independent turn so Inbox's queued ask starts as turn 3.
		ownerTurnRelease.resolve();
		await manager.getJob(`${id}-t2`)?.promise;
		await askTurnStarted.promise;

		// While the live Inbox ask turn runs, computeOwnerWake MUST keep including the topic.
		expect(computeOwnerWake(manager, AgentRegistry.global(), MAIN_AGENT_ID).agents).toEqual([id]);

		// 3. After /clear aborts the Inbox epoch signal, the stale ask must NO LONGER hold the new Inbox open.
		expect(await session.resetSessionContext()).toBeDefined();
		expect(computeOwnerWake(manager, AgentRegistry.global(), MAIN_AGENT_ID).agents).toEqual([]);

		askTurnRelease.resolve();
		await manager.getJob(`${id}-t3`)?.promise;

		// 4. Positive controls: an ordinary running subagent and a Vibe worker (`deliverResults: true`) still hold the run.
		const childSession = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
		AgentRegistry.global().register({
			id: "NormalSub",
			displayName: "NormalSub",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: childSession,
			status: "running",
		});
		VibeSessionRegistry.global().registerRecordForTests({
			id: "VibeWorker",
			ownerId: MAIN_AGENT_ID,
			state: "running",
		});
		AgentRegistry.global().register({
			id: "VibeWorker",
			displayName: "VibeWorker",
			kind: "sub",
			parentId: MAIN_AGENT_ID,
			session: childSession,
			status: "running",
		});
		expect(computeOwnerWake(manager, AgentRegistry.global(), MAIN_AGENT_ID).agents).toEqual([
			"NormalSub",
			"VibeWorker",
		]);
	});
});
