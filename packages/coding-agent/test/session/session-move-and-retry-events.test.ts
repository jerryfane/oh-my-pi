import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AutoRetryStartEvent, SessionMoveEvent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { useSessionHarness } from "../helpers/agent-session-9";
import { mockSchedulerWaitWithClock } from "../helpers/mock-scheduler-clock";

type SessionAutoRetryStartEvent = Extract<AgentSessionEvent, { type: "auto_retry_start" }>;

const USAGE_LIMIT_WITH_RESET =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."}} retry-after-ms=60000';
const TRANSIENT_SERVER_ERROR = "503 service unavailable: overloaded_error";

describe("session_move and auto_retry_start metadata", () => {
	const harness = useSessionHarness({ anthropic: "anthropic-test-key" });

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	});
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("emits session_move via relocateSession only on real committed moves (never on rollback or no-op) and does not latch auto-resume on internal abort", async () => {
		const sourceDir = harness.dir.join("src-workspace");
		const targetDir = harness.dir.join("dst-workspace");
		await fs.mkdir(sourceDir, { recursive: true });
		await fs.mkdir(targetDir, { recursive: true });

		const moveEvents: SessionMoveEvent[] = [];
		const runtime = new ExtensionRuntime();
		const ext = await loadExtensionFromFactory(
			pi => {
				pi.on("session_move", event => {
					moveEvents.push(event);
				});
			},
			sourceDir,
			new EventBus(),
			runtime,
			"session-move-test",
		);
		const sessionManager = SessionManager.create(sourceDir, harness.dir.join("sessions"));
		harness.defer(() => sessionManager.close());
		const extensionRunner = new ExtensionRunner([ext], runtime, sourceDir, sessionManager, harness.registry);

		let calls = 0;
		const created = harness.create({
			sessionManager,
			extensionRunner,
			defaultRole: true,
			settings: { "compaction.enabled": false },
			agent: { getApiKey: model => harness.registry.resolver(model, created.agent.sessionId) },
			mock: {
				responses: [
					() => {
						calls++;
						return { content: [{ type: "text", text: `reply-${calls}` }] };
					},
					() => {
						calls++;
						return { content: [{ type: "text", text: `reply-${calls}` }] };
					},
				],
			},
		});

		// Establish a persisted session file first.
		await created.session.prompt("hello");
		await created.session.waitForIdle();
		await sessionManager.flush();

		const previousSessionFile = sessionManager.getSessionFile();
		const previousCwd = sessionManager.getCwd();
		expect(previousSessionFile).toBeDefined();

		// Failed rescope (rollback) must not emit session_move.
		expect(
			await created.session.relocateSession(targetDir, async previousState => {
				await sessionManager.rollbackMove(previousState);
				return false;
			}),
		).toBe(false);
		expect(moveEvents).toHaveLength(0);

		// Committed relocation emits session_move once with old and new paths.
		expect(await created.session.relocateSession(targetDir, async () => true)).toBe(true);

		expect(moveEvents).toHaveLength(1);
		expect(moveEvents[0]).toEqual({
			type: "session_move",
			previousSessionFile,
			sessionFile: sessionManager.getSessionFile(),
			previousCwd,
			cwd: targetDir,
		});
		expect(moveEvents[0]!.sessionFile).not.toBe(previousSessionFile);

		// No-op relocation to the current cwd (already in its session dir) must not emit another session_move.
		expect(await created.session.relocateSession(targetDir, async () => true)).toBe(true);
		expect(moveEvents).toHaveLength(1);

		// In-memory session no-op (/move .) must also not emit session_move.
		const inMemoryEvents: SessionMoveEvent[] = [];
		const inMemoryRuntime = new ExtensionRuntime();
		const inMemoryExt = await loadExtensionFromFactory(
			pi => {
				pi.on("session_move", event => {
					inMemoryEvents.push(event);
				});
			},
			sourceDir,
			new EventBus(),
			inMemoryRuntime,
			"session-move-in-memory-noop",
		);
		const inMemoryManager = SessionManager.inMemory(sourceDir);
		const inMemoryRunner = new ExtensionRunner(
			[inMemoryExt],
			inMemoryRuntime,
			sourceDir,
			inMemoryManager,
			harness.registry,
		);
		const inMemorySession = harness.create({
			sessionManager: inMemoryManager,
			extensionRunner: inMemoryRunner,
			defaultRole: true,
			settings: { "compaction.enabled": false },
		});
		expect(await inMemorySession.session.relocateSession(sourceDir, async () => true)).toBe(true);
		expect(inMemoryEvents).toHaveLength(0);

		// Internal abort (as used by /move and /wt) must NOT suppress subsequent aside/inbox auto-resume turns.
		await created.session.abort({ goalReason: "internal" });
		const callsBeforeAside = calls;
		await created.session.sendCustomMessage(
			{ customType: "inbox-wake", content: "wake up after move", display: false },
			{ deliverAs: "aside", triggerTurn: true },
		);
		await created.session.waitForIdle();
		expect(calls).toBeGreaterThan(callsBeforeAside);
	});

	it("emits usageLimit and resetAtMs on auto_retry_start for usage-limit waits and omits them on transient 503 retries", async () => {
		const extRetryEvents: AutoRetryStartEvent[] = [];
		const runtime = new ExtensionRuntime();
		const ext = await loadExtensionFromFactory(
			pi => {
				pi.on("auto_retry_start", event => {
					extRetryEvents.push(event);
				});
			},
			harness.dir.path(),
			new EventBus(),
			runtime,
			"retry-meta-test",
		);
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		harness.defer(() => sessionManager.close());
		const extensionRunner = new ExtensionRunner([ext], runtime, harness.dir.path(), sessionManager, harness.registry);

		const created = harness.create({
			sessionManager,
			extensionRunner,
			defaultRole: true,
			settings: {
				"compaction.enabled": false,
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 2,
				"retry.modelFallback": false,
				"retry.waitForUsageReset": true,
			},
			agent: { getApiKey: model => harness.registry.resolver(model, created.agent.sessionId) },
			mock: {
				responses: [
					() => ({ content: [], stopReason: "error", errorMessage: USAGE_LIMIT_WITH_RESET }),
					() => ({ content: [{ type: "text", text: "recovered from usage limit" }] }),
					() => ({ content: [], stopReason: "error", errorMessage: TRANSIENT_SERVER_ERROR }),
					() => ({ content: [{ type: "text", text: "recovered from 503" }] }),
				],
			},
		});

		mockSchedulerWaitWithClock();
		const sessionRetryEvents: SessionAutoRetryStartEvent[] = [];
		created.session.subscribe(event => {
			if (event.type === "auto_retry_start") sessionRetryEvents.push(event);
		});

		const beforeUsageLimit = Date.now();
		await created.session.prompt("trigger usage limit");
		await created.session.waitForIdle();

		expect(sessionRetryEvents).toHaveLength(1);
		expect(sessionRetryEvents[0]!.usageLimit).toBe(true);
		expect(sessionRetryEvents[0]!.resetAtMs).toBeGreaterThanOrEqual(beforeUsageLimit + 60_000);
		expect(extRetryEvents).toHaveLength(1);
		expect(extRetryEvents[0]!.usageLimit).toBe(true);
		expect(extRetryEvents[0]!.resetAtMs).toBe(sessionRetryEvents[0]!.resetAtMs);

		await created.session.prompt("trigger 503");
		await created.session.waitForIdle();

		expect(sessionRetryEvents).toHaveLength(2);
		expect(sessionRetryEvents[1]!.usageLimit).toBeUndefined();
		expect(sessionRetryEvents[1]!.resetAtMs).toBeUndefined();
		expect(extRetryEvents).toHaveLength(2);
		expect(extRetryEvents[1]!.usageLimit).toBeUndefined();
		expect(extRetryEvents[1]!.resetAtMs).toBeUndefined();
	});
});
