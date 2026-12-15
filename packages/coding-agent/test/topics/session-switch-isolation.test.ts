/**
 * Regression contracts for cross-session-switch Topics/Vibe isolation P1s:
 *
 * 1. P1-12 (forward interleaving): `getTopicsHost()` racing `switchSession` after
 *    `setSessionFile(B)` and before `#suspendTopicsScope(A)` completes must wait
 *    for the transition fence instead of restoring B while A's `AgentRef`s are
 *    still registered (which permanently caches `blockedByCollision`).
 * 2. P1-12 (reverse interleaving): `getTopicsHost()` racing `newSession` after
 *    `#suspendTopicsScope(A)` resets `#restoredFor` and before `sessionManager.newSession`
 *    switches away from A must wait for the transition fence instead of re-restoring
 *    outgoing A's topics and leaking A's `AgentRef`s.
 * 3. P1-12 (in-flight `rehydrate` staleness): a `rehydrate(A)` already suspended
 *    mid-restore when `switchSession(B)` begins must detect staleness and skip
 *    publishing A's `AgentRef`s or records, and `session_switch` hooks calling
 *    `getTopicsHost()` must not deadlock.
 * 4. P1-3: late failed or cancelled seeded-launch cleanup (`endTopic`) for session A
 *    settling after switching to session B (which has a healthy topic with the same
 *    id) must no-op against session B's topic and write zero `explicit-kill` tombstone
 *    into session B's journal, while still cleaning up a failed launch in its own session.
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
import type { ExecutorOptions } from "@oh-my-pi/pi-coding-agent/task/executor";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { SingleResult } from "@oh-my-pi/pi-coding-agent/task/task-details";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createTopicsHost } from "@oh-my-pi/pi-coding-agent/topics/host";
import { sessionInbox } from "@oh-my-pi/pi-coding-agent/topics/inbox";
import { resetTopicsRegistryForTests, topicsRegistry } from "@oh-my-pi/pi-coding-agent/topics/workers";
import { parseLifecycleEvent, VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";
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

async function flushTicks(count = 10): Promise<void> {
	for (let i = 0; i < count; i++) {
		await Promise.resolve();
	}
	await new Promise(resolve => setTimeout(resolve, 20));
}

describe("topics cross-session-switch isolation (P1-12 & P1-3)", () => {
	let tempDir: TempDir;
	let manager: AsyncJobManager;
	const sessions: AgentSession[] = [];
	const cleanupReleases: Array<() => void> = [];
	const cleanupPromises: Array<Promise<unknown>> = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-topics-switch-isolation-");
		manager = new AsyncJobManager({});
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
		resetTopicsRegistryForTests();
		IrcBus.resetGlobalForTests();
	});

	afterEach(async () => {
		for (const release of cleanupReleases.splice(0)) release();
		await Promise.allSettled(cleanupPromises.splice(0));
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

	function createPersistedInboxSession(options?: { cwd?: string; sessionsDir?: string; extensionRunner?: unknown }): {
		session: AgentSession;
		sessionManager: SessionManager;
		toolSession: ToolSession;
		seedMsgId: string;
	} {
		const cwd = options?.cwd ?? tempDir.path();
		const sessionsDir = options?.sessionsDir ?? path.join(tempDir.path(), "sessions");
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(sessionsDir, { recursive: true });
		const sessionManager = SessionManager.create(cwd, sessionsDir);
		const seedMsgId = sessionManager.appendMessage({
			role: "user",
			content: "Discuss the Diokan plan",
			timestamp: Date.now(),
		});
		const settings = Settings.isolated({ "compaction.enabled": false, "topics.enabled": true });
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: mock, systemPrompt: ["Inbox"], tools: [], messages: [] },
			convertToLlm,
			streamFn: (model, context, opts) => mock.stream(model, context, opts),
		});
		const modelRegistry = {
			getApiKey: async () => "test-key",
			getAvailable: () => [mock],
			find: () => mock,
			fitContextWindow: (m: unknown) => m,
		};
		const toolSession = {
			cwd,
			settings,
			modelRegistry,
			asyncJobManager: manager,
			sessionManager,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => sessionManager.getSessionId(),
			getSessionFile: () => sessionManager.getSessionFile() ?? null,
			getArtifactsDir: () => {
				const file = sessionManager.getSessionFile();
				return file ? file.slice(0, -6) : null;
			},
			getActiveModelString: () => `${mock.provider}/${mock.id}`,
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;
		const session: AgentSession = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: modelRegistry as never,
			asyncJobManager: manager,
			agentId: MAIN_AGENT_ID,
			extensionRunner: options?.extensionRunner as never,
			createTopicsHost: () =>
				createTopicsHost(toolSession, {
					inbox: sessionInbox(session),
					summarize: async text => `summary: ${text.slice(0, 40)}`,
				}),
		});
		sessions.push(session);
		return { session, sessionManager, toolSession, seedMsgId };
	}

	/** Persist an independent session on disk with one completed topic and detach it (as from a prior process). */
	async function createDetachedPersistedSessionWithTopic(args: {
		cwd: string;
		sessionsDir: string;
		topicName: string;
		topicTitle: string;
		prompt: string;
	}): Promise<{ sessionFile: string; childFile: string; sessionId: string }> {
		fs.mkdirSync(args.cwd, { recursive: true });
		fs.mkdirSync(args.sessionsDir, { recursive: true });
		const priorManager = new AsyncJobManager({});
		const sm = SessionManager.create(args.cwd, args.sessionsDir);
		sm.appendMessage({ role: "user", content: `inbox for ${args.topicTitle}`, timestamp: Date.now() });
		await sm.ensureOnDisk();
		const sessionFile = sm.getSessionFile()!;
		const toolSession = {
			cwd: args.cwd,
			settings: Settings.isolated({ "compaction.enabled": false, "topics.enabled": true }),
			asyncJobManager: priorManager,
			sessionManager: sm,
			getAgentId: () => MAIN_AGENT_ID,
			getSessionId: () => sm.getSessionId(),
			getSessionFile: () => sessionFile,
			getArtifactsDir: () => sessionFile.slice(0, -6),
			taskDepth: 0,
			enableLsp: false,
		} as unknown as ToolSession;

		const spy = vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const parentFile = options.sessionFile!;
			const childFile = writeChildSessionWithInit(parentFile, options.id, args.cwd, options.task);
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
		try {
			const spawned = await topicsRegistry().spawn(toolSession, {
				cli: "good",
				name: args.topicName,
				title: args.topicTitle,
				prompt: args.prompt,
			});
			await priorManager.getJob(spawned.jobId)?.promise;
			await sm.flush();
			await topicsRegistry().suspendScope(topicsRegistry().ownerScope(toolSession), priorManager);
			await priorManager.dispose({ timeoutMs: 100 });
			return {
				sessionFile,
				childFile: path.resolve(sessionFile.slice(0, -6), `${spawned.id}.jsonl`),
				sessionId: sm.getSessionId(),
			};
		} finally {
			spy.mockRestore();
		}
	}

	it("P1-12 forward interleaving: concurrent getTopicsHost during switchSession waits for suspension and never caches blockedByCollision", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwdA = path.join(tempDir.path(), "work-a");
		const cwdB = path.join(tempDir.path(), "work-b");

		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd: cwdB,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "hello from B",
		});

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(options.sessionFile!, options.id, cwdA, options.task);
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

		const { session, sessionManager } = createPersistedInboxSession({ cwd: cwdA, sessionsDir });
		await sessionManager.ensureOnDisk();
		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({ title: "Diokan A", name: "Diokan", message: "hello from A" });
		await manager.getJob(`${createdA.id}-t1`)?.promise;
		expect(createdA.id).toBe("Diokan");

		// Pause switchSession inside onCwdChange: sessionManager already points to B,
		// while A's "Diokan" AgentRef is still registered because #suspendTopicsScope(A) has not run yet.
		const enteredCwdGate = Promise.withResolvers<void>();
		const releaseCwdGate = Promise.withResolvers<boolean>();
		cleanupReleases.push(() => releaseCwdGate.resolve(false));

		const switchPromise = session.switchSession(sessionB.sessionFile, {
			onCwdChange: async () => {
				enteredCwdGate.resolve();
				return releaseCwdGate.promise;
			},
		});
		cleanupPromises.push(switchPromise);

		await enteredCwdGate.promise;
		// Verify we are genuinely inside the swap-before-suspend window.
		expect(sessionManager.getSessionFile()).toBe(sessionB.sessionFile);
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).not.toBe(sessionB.childFile);

		// Concurrent RPC/UI caller requests TopicsHost right in the middle of the window.
		let concurrentResolvedEarly = false;
		const concurrentHostPromise = session.getTopicsHost().then(host => {
			concurrentResolvedEarly = true;
			return host;
		});
		cleanupPromises.push(concurrentHostPromise);
		await flushTicks();
		const resolvedBeforeRelease = concurrentResolvedEarly;

		releaseCwdGate.resolve(true);
		const [switched, concurrentHost] = await Promise.all([switchPromise, concurrentHostPromise]);
		expect(switched).toBe(true);
		expect(concurrentHost).toBeDefined();

		const listFromConcurrent = concurrentHost!.list();
		expect(listFromConcurrent).toHaveLength(1);
		expect(listFromConcurrent[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(listFromConcurrent[0]?.lastActivity).not.toBe("blocked by an agent id collision");

		const hostAfter = (await session.getTopicsHost())!;
		expect(hostAfter.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);
		expect(resolvedBeforeRelease).toBe(false);

		// Follow-up send to B's restored topic succeeds.
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
			okResult({ id: options.id, agent: options.agent, task: options.message }),
		);
		const sent = await hostAfter.send("Diokan", "continue B");
		expect(sent.mode).toBe("turn");
		await manager.getJob("Diokan-t2")?.promise;
	});

	it("P1-12 hook non-deadlock: session_switch hook calling getTopicsHost during switchSession completes cleanly without deadlock", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");
		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "hello from B",
		});

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(options.sessionFile!, options.id, cwd, options.task);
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

		let hookObservedTopics: ReturnType<NonNullable<Awaited<ReturnType<AgentSession["getTopicsHost"]>>>["list"]> = [];
		const holder: { session?: AgentSession } = {};
		const extensionRunner = {
			hasHandlers: (event: string) => event === "session_switch",
			emit: async (event: { type: string }) => {
				if (event.type === "session_switch" && holder.session) {
					const host = await holder.session.getTopicsHost();
					hookObservedTopics = host?.list() ?? [];
				}
				return undefined;
			},
			emitContext: async (messages: unknown) => messages,
			emitBeforeAgentStart: async () => undefined,
			emitResourcesDiscover: async () => ({ skillPaths: [], promptPaths: [], themePaths: [] }),
			setSession: () => {},
		};

		const { session, sessionManager } = createPersistedInboxSession({ cwd, sessionsDir, extensionRunner });
		holder.session = session;
		await sessionManager.ensureOnDisk();
		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({ title: "Diokan A", name: "Diokan", message: "hello A" });
		await manager.getJob(`${createdA.id}-t1`)?.promise;

		expect(await session.switchSession(sessionB.sessionFile)).toBe(true);
		expect(hookObservedTopics).toHaveLength(1);
		expect(hookObservedTopics[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(hookObservedTopics[0]?.lastActivity).not.toBe("blocked by an agent id collision");
	});

	it("P1-12 reverse interleaving: concurrent getTopicsHost during newSession waits for swap and never re-restores outgoing session A", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");

		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "hello from B",
		});

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(options.sessionFile!, options.id, cwd, options.task);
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

		const { session, sessionManager } = createPersistedInboxSession({ cwd, sessionsDir });
		await sessionManager.ensureOnDisk();
		const sessionAFile = sessionManager.getSessionFile()!;
		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({ title: "Diokan A", name: "Diokan", message: "hello from A" });
		await manager.getJob(`${createdA.id}-t1`)?.promise;
		await sessionManager.flush();

		// Pause newSession right at sessionManager.flush() — AFTER #suspendTopicsScope(A)
		// has cleared #restoredFor and detached A, and BEFORE sessionManager.newSession() switches away from A.
		const origFlush = sessionManager.flush.bind(sessionManager);
		const enteredFlush = Promise.withResolvers<void>();
		const releaseFlush = Promise.withResolvers<void>();
		cleanupReleases.push(() => releaseFlush.resolve());
		let intercepted = false;
		vi.spyOn(sessionManager, "flush").mockImplementation(async () => {
			if (!intercepted) {
				intercepted = true;
				enteredFlush.resolve();
				await releaseFlush.promise;
			}
			return origFlush();
		});

		const newSessionPromise = session.newSession();
		cleanupPromises.push(newSessionPromise);
		await enteredFlush.promise;

		// Verify we are inside the suspend-before-swap window: sessionManager still points to A,
		// while A's topics have already been suspended.
		expect(sessionManager.getSessionFile()).toBe(sessionAFile);
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();

		// Concurrent caller invokes getTopicsHost() right here.
		let concurrentResolvedEarly = false;
		const concurrentHostPromise = session.getTopicsHost().then(host => {
			concurrentResolvedEarly = true;
			return host;
		});
		cleanupPromises.push(concurrentHostPromise);
		await flushTicks();
		const resolvedBeforeRelease = concurrentResolvedEarly;

		releaseFlush.resolve();
		const [createdNew, concurrentHost] = await Promise.all([newSessionPromise, concurrentHostPromise]);
		expect(createdNew).toBe(true);
		expect(concurrentHost).toBeDefined();

		// Outgoing Session A's "Diokan" must NOT have been re-restored or leaked.
		expect(concurrentHost!.list()).toEqual([]);
		expect(topicsRegistry().listIdsByOwner(MAIN_AGENT_ID)).toEqual([]);
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();
		expect(resolvedBeforeRelease).toBe(false);

		// Subsequent switch to Session B restores B's "Diokan" cleanly with no collision.
		expect(await session.switchSession(sessionB.sessionFile)).toBe(true);
		const hostB = (await session.getTopicsHost())!;
		expect(hostB.list()).toHaveLength(1);
		expect(hostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(hostB.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);
	});

	it("P1-12 in-flight rehydrate staleness: a rehydrate(A) suspended mid-restore does not publish A's refs after switchSession(B) begins", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");

		const sessionA = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan A",
			prompt: "hello from A",
		});
		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "hello from B",
		});

		const { session } = createPersistedInboxSession({ cwd, sessionsDir });
		// Load Session A onto this AgentSession without calling getTopicsHost() yet.
		expect(await session.switchSession(sessionA.sessionFile)).toBe(true);
		expect(AgentRegistry.global().get("Diokan")).toBeUndefined();

		// Hold SessionManager.peekSessionInit on Session A's child file so rehydrate(A) is suspended mid-flight.
		const origPeek = SessionManager.peekSessionInit.bind(SessionManager);
		const enteredPeekA = Promise.withResolvers<void>();
		const releasePeekA = Promise.withResolvers<void>();
		cleanupReleases.push(() => releasePeekA.resolve());
		let heldA = false;
		vi.spyOn(SessionManager, "peekSessionInit").mockImplementation(async (filePath, storage) => {
			if (!heldA && path.resolve(filePath) === sessionA.childFile) {
				heldA = true;
				enteredPeekA.resolve();
				await releasePeekA.promise;
			}
			return origPeek(filePath, storage);
		});

		const staleRestorePromise = session.getTopicsHost();
		await enteredPeekA.promise;

		// While rehydrate(A) is paused mid-await, switch to Session B.
		expect(await session.switchSession(sessionB.sessionFile)).toBe(true);

		// Now let the stale rehydrate(A) resume and finish.
		releasePeekA.resolve();
		const host = (await staleRestorePromise)!;

		// Stale rehydrate(A) must NOT have registered A's ref or stamped #restoredFor=A;
		// the session must cleanly hold Session B's "Diokan".
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);
		expect(host.list()).toHaveLength(1);
		expect(host.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(host.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
	});

	it("P1-3: late cancelled or failed seeded launch cleanup for session A does not kill or tombstone session B's same-id topic", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");

		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "healthy topic in B",
		});

		topicsRegistry().setTeardownGraceForTesting(15);

		const { session, sessionManager, seedMsgId } = createPersistedInboxSession({ cwd, sessionsDir });
		await sessionManager.ensureOnDisk();

		// Hold Session A's seeded launch until AFTER we switch to Session B and restore B's "Diokan",
		// then settle it with a start-failed outcome so afterStart() invokes endTopic("Diokan", ...).
		const launchEntered = Promise.withResolvers<void>();
		const releaseLateFailure = Promise.withResolvers<void>();
		cleanupReleases.push(() => releaseLateFailure.resolve());

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			launchEntered.resolve();
			// Deliberately ignore options.signal so suspendScope detaches after its short grace window,
			// reproducing a late-settling failed launch after switching to Session B.
			await releaseLateFailure.promise;
			options.onFirstTurn?.({
				kind: "start-failed",
				code: "start_failed",
				error: "late provider refusal in session A",
			});
			return {
				...okResult(options),
				exitCode: 1,
				error: "late provider refusal in session A",
			};
		});

		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({
			title: "Diokan A",
			name: "Diokan",
			message: "start seeded topic A",
			seedMessageIds: [seedMsgId],
		});
		expect(createdA.id).toBe("Diokan");
		const jobA = manager.getJob(`${createdA.id}-t1`);
		await launchEntered.promise;

		// Switch to Session B and restore Session B's healthy "Diokan" topic.
		expect(await session.switchSession(sessionB.sessionFile)).toBe(true);
		const hostB = (await session.getTopicsHost())!;
		expect(hostB.list()).toHaveLength(1);
		expect(hostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);

		// Now let Session A's late seeded launch fail, triggering afterStart -> endTopic("Diokan").
		releaseLateFailure.resolve();
		await jobA?.promise.catch(() => {});
		await flushTicks();

		// Session B's healthy "Diokan" must still be alive, registered to B, and untouched in B's journal.
		expect(hostB.list()).toHaveLength(1);
		expect(hostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);
		expect(AgentRegistry.global().get("Diokan")?.status).not.toBe("aborted");

		const tombstonesInB = sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
			.map(entry => parseLifecycleEvent(entry.type === "custom" ? entry.data : undefined))
			.filter(event => event?.action === "tombstone" && event.id === "Diokan");
		expect(tombstonesInB).toEqual([]);

		// Follow-up send to Session B's "Diokan" still works.
		vi.spyOn(executorModule, "runSubagentFollowUpTurn").mockImplementation(async options =>
			okResult({ id: options.id, agent: options.agent, task: options.message }),
		);
		const sentB = await hostB.send("Diokan", "still alive in B");
		expect(sentB.mode).toBe("turn");
		await manager.getJob("Diokan-t2")?.promise;
	});

	it("P1-12 rollback: rejected switchSession releases fence and keeps outgoing session A topics intact", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwdA = path.join(tempDir.path(), "work-a");
		const cwdB = path.join(tempDir.path(), "work-b");

		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd: cwdB,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "hello from B",
		});

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			const childFile = writeChildSessionWithInit(options.sessionFile!, options.id, cwdA, options.task);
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

		const { session, sessionManager } = createPersistedInboxSession({ cwd: cwdA, sessionsDir });
		await sessionManager.ensureOnDisk();
		const sessionAFile = sessionManager.getSessionFile()!;
		const childFileA = path.resolve(sessionAFile.slice(0, -6), "Diokan.jsonl");
		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({ title: "Diokan A", name: "Diokan", message: "hello A" });
		await manager.getJob(`${createdA.id}-t1`)?.promise;

		const enteredCwdGate = Promise.withResolvers<void>();
		const releaseCwdGate = Promise.withResolvers<boolean>();
		cleanupReleases.push(() => releaseCwdGate.resolve(false));

		const switchPromise = session.switchSession(sessionB.sessionFile, {
			onCwdChange: async () => {
				enteredCwdGate.resolve();
				return releaseCwdGate.promise;
			},
		});
		cleanupPromises.push(switchPromise);
		await enteredCwdGate.promise;

		const concurrentHostPromise = session.getTopicsHost();
		cleanupPromises.push(concurrentHostPromise);
		await flushTicks();

		// Reject the cwd change so switchSession rolls back to Session A.
		releaseCwdGate.resolve(false);
		const [switched, hostAfterRollback] = await Promise.all([switchPromise, concurrentHostPromise]);
		expect(switched).toBe(false);
		expect(sessionManager.getSessionFile()).toBe(sessionAFile);
		expect(hostAfterRollback!.list()).toHaveLength(1);
		expect(hostAfterRollback!.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan A", state: "idle" });
		expect(hostAfterRollback!.list()[0]?.lastActivity).not.toBe("blocked by an agent id collision");
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(childFileA);
	});

	it("P1-3 cancelled path: late cancelled seeded launch cleanup for session A does not touch session B's same-id topic", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");

		const sessionB = await createDetachedPersistedSessionWithTopic({
			cwd,
			sessionsDir,
			topicName: "Diokan",
			topicTitle: "Diokan B",
			prompt: "healthy topic in B",
		});

		topicsRegistry().setTeardownGraceForTesting(15);

		const { session, sessionManager, seedMsgId } = createPersistedInboxSession({ cwd, sessionsDir });
		await sessionManager.ensureOnDisk();

		const launchEntered = Promise.withResolvers<void>();
		const releaseLateCancel = Promise.withResolvers<void>();
		cleanupReleases.push(() => releaseLateCancel.resolve());

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			launchEntered.resolve();
			await releaseLateCancel.promise;
			// Do not call onFirstTurn: signal was aborted during switchSession(B), so endFirstTurn
			// resolves firstTurn with { kind: "cancelled" } and afterStart invokes endTopic("Diokan").
			return {
				...okResult(options),
				exitCode: 1,
				aborted: true,
				abortReason: "cancelled",
			};
		});

		const hostA = (await session.getTopicsHost())!;
		const createdA = await hostA.create({
			title: "Diokan A",
			name: "Diokan",
			message: "start seeded topic A",
			seedMessageIds: [seedMsgId],
		});
		const jobA = manager.getJob(`${createdA.id}-t1`);
		await launchEntered.promise;

		expect(await session.switchSession(sessionB.sessionFile)).toBe(true);
		const hostB = (await session.getTopicsHost())!;
		expect(hostB.list()).toHaveLength(1);
		expect(hostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });

		releaseLateCancel.resolve();
		await jobA?.promise.catch(() => {});
		await flushTicks();

		expect(hostB.list()).toHaveLength(1);
		expect(hostB.list()[0]).toMatchObject({ id: "Diokan", title: "Diokan B", state: "idle" });
		expect(AgentRegistry.global().get("Diokan")?.sessionFile).toBe(sessionB.childFile);
		expect(AgentRegistry.global().get("Diokan")?.status).not.toBe("aborted");

		const tombstonesInB = sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
			.map(entry => parseLifecycleEvent(entry.type === "custom" ? entry.data : undefined))
			.filter(event => event?.action === "tombstone" && event.id === "Diokan");
		expect(tombstonesInB).toEqual([]);
	});

	it("P1-3 same-session cleanup: failed seeded launch in the still-active session still ends and tombstones its own topic", async () => {
		const sessionsDir = path.join(tempDir.path(), "sessions");
		const cwd = path.join(tempDir.path(), "work");
		const { session, sessionManager, seedMsgId } = createPersistedInboxSession({ cwd, sessionsDir });
		await sessionManager.ensureOnDisk();

		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.onFirstTurn?.({
				kind: "start-failed",
				code: "start_failed",
				error: "provider rejected first request",
			});
			return {
				...okResult(options),
				exitCode: 1,
				error: "provider rejected first request",
			};
		});

		const hostA = (await session.getTopicsHost())!;
		const created = await hostA.create({
			title: "Failing topic",
			name: "FailTopic",
			message: "start seeded topic",
			seedMessageIds: [seedMsgId],
		});
		await manager.getJob(`${created.id}-t1`)?.promise.catch(() => {});
		await flushTicks();

		expect(hostA.list()).toEqual([]);
		const tombstones = sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)
			.map(entry => parseLifecycleEvent(entry.type === "custom" ? entry.data : undefined))
			.filter(event => event?.action === "tombstone" && event.id === created.id);
		expect(tombstones.length).toBeGreaterThanOrEqual(1);
	});
});
