import { afterEach, describe, expect, it } from "bun:test";
import { AgentRegistry } from "../../src/registry/agent-registry";
import type { AgentSession } from "../../src/session/agent-session";
import { resetTopicsRegistryForTests, topicsRegistry } from "../../src/topics/workers";
import { aggregateVibeWorkerTokensPerSecond, VibeSessionRegistry } from "../../src/vibe/runtime";

const OWNER = "test-owner";

function registerWorker(id: string, state: "running" | "idle" | "detached", ownerId = OWNER) {
	VibeSessionRegistry.global().registerRecordForTests({ id, ownerId });
	if (state === "detached") return;
	const session = {
		isStreaming: state === "running",
		messages: [{ role: "assistant", timestamp: 1000, duration: 500, usage: { output: 50 } }],
	} as unknown as AgentSession;
	AgentRegistry.global().register({ id, displayName: id, kind: "sub", session, status: "running" });
}

describe("aggregateVibeWorkerTokensPerSecond", () => {
	afterEach(() => {
		AgentRegistry.resetGlobalForTests();
		VibeSessionRegistry.resetGlobalForTests();
		resetTopicsRegistryForTests();
	});

	it("sums the live rates but ignores idle, detached, and other owners' workers", () => {
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBeNull();
		registerWorker("idle", "idle");
		registerWorker("detached", "detached");
		registerWorker("unrelated", "running", "other-owner");
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBeNull();

		registerWorker("first", "running");
		registerWorker("second", "running");
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBe(200);
	});

	it("includes live streaming topics from topicsRegistry alongside Vibe workers", () => {
		topicsRegistry().registerRecordForTests({ id: "topic-1", ownerId: OWNER });
		const topicSession = {
			isStreaming: true,
			messages: [{ role: "assistant", timestamp: 1000, duration: 1000, usage: { output: 80 } }],
		} as unknown as AgentSession;
		AgentRegistry.global().register({
			id: "topic-1",
			displayName: "topic-1",
			kind: "sub",
			session: topicSession,
			status: "running",
		});
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBe(80);

		registerWorker("w1", "running", OWNER);
		expect(aggregateVibeWorkerTokensPerSecond(OWNER)).toBe(180);
	});
});
