/**
 * Contract: a transcript-bound prompt's preamble (a topic's seed) counts toward
 * the request it joins (#18, #19 review). The preamble joins the prompt only at
 * admission, after every pre-prompt step, but pre-prompt context maintenance
 * sizes the prompt with it: a seed too large for the model's window promotes to
 * the configured larger model before the first request, as an inline seed
 * would. Once attached, the prompt's cached token estimate is the fresh count
 * of what was sent, not the size of the bare task it was before. A seed that
 * still does not fit the model the request goes to (its window less the output
 * reserve) is shortened at admission: the oldest messages are left out, then
 * the newest one's text is cut, each with a line that says so; forms are
 * compared as rendered, so a line that adds more than it saves never wins.
 * When even the shortest seed does not fit, the prompt is refused: nothing is
 * sent or saved, and the refusal carries the size and the limit.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { promptBudgetTokens } from "@oh-my-pi/pi-agent-core/compaction";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { PreambleTooLargeError } from "@oh-my-pi/pi-coding-agent/session/inbox-epoch";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { resolveModelCompactionSettings } from "@oh-my-pi/pi-coding-agent/session/model-compaction-threshold";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { buildTopicSeed, TopicSeed, topicSeedFloor } from "@oh-my-pi/pi-coding-agent/topics/seed";
import { requireSeedRoom } from "@oh-my-pi/pi-coding-agent/topics/seed-room";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const MARKER = "SEED-CONTEXT-MARKER";
const OLDER = "OLDER-SEED-MESSAGE about the plan";
const TASK = "Continue the topic here.";
/** One valid Inbox message, about 78k characters: far beyond a 4,000-token window. */
const BIG = `${MARKER} ${"the quarterly numbers look fine ".repeat(2_400)}`;

const sessions: AgentSession[] = [];

afterEach(async () => {
	for (const session of sessions.splice(0)) await session.dispose();
	vi.restoreAllMocks();
});

/** A topic's seed of two Inbox messages: a short older one, then `BIG`. */
async function topicSeed(): Promise<TopicSeed> {
	const inbox = SessionManager.inMemory();
	const older = inbox.appendMessage({ role: "user", content: OLDER, timestamp: 1 });
	const big = inbox.appendMessage({ role: "user", content: BIG, timestamp: 2 });
	return buildTopicSeed({ entries: inbox.getEntries(), messageIds: [older, big], summarize: async () => undefined });
}

interface Bench {
	session: AgentSession;
	/** Each provider request, by the model it went to. */
	requests: { model: string; text: string }[];
	small: Model;
}

/**
 * A session on a `window`-token model, with context promotion on, and compaction unless `compaction` is false
 * (then no turn ends in a compaction of its own). With `target`, the model names a 200,000-token promotion target.
 */
function bench({
	window,
	target,
	compaction = true,
}: {
	window: number;
	target: boolean;
	compaction?: boolean;
}): Bench {
	const requests: Bench["requests"] = [];
	const respond = (id: string) => (context: Context) => {
		requests.push({ model: id, text: JSON.stringify(context.messages) });
		return { content: ["ok"] };
	};
	const small = createMockModel({ id: "small-model", contextWindow: window, handler: respond("small-model") });
	const big = createMockModel({ id: "big-model", contextWindow: 200_000, handler: respond("big-model") });
	if (target) Object.assign(small, { contextPromotionTarget: "mock/big-model" });
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(auth);
	const available = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [small, big, ...available(kind)]);
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: small, systemPrompt: ["Topic"], tools: [] },
		convertToLlm,
		streamFn: (model, context, options) => (model.id === big.id ? big : small).stream(model, context, options),
	});
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated({
			"compaction.enabled": compaction,
			"contextPromotion.enabled": true,
			"retry.enabled": false,
			"todo.enabled": false,
			"advisor.enabled": false,
		}),
		modelRegistry,
	});
	sessions.push(session);
	return { session, requests, small };
}

/** Send `TASK` bound to a live transcript, with `seed` as its preamble. */
async function promptSeeded(session: AgentSession, seed: TopicSeed): Promise<void> {
	await session.prompt(TASK, {
		attribution: "agent",
		transcriptSignal: new AbortController().signal,
		transcriptPreamble: seed,
	});
	await session.waitForIdle();
}

describe("a bound prompt's preamble in context sizing (#18, #19 review)", () => {
	it("promotes to the larger model before the first request when the seed does not fit", async () => {
		const { session, requests } = bench({ window: 4_000, target: true });
		await promptSeeded(session, await topicSeed());

		expect(requests.map(request => request.model)).toEqual(["big-model"]);
		const [first] = requests;
		expect(first!.text.split(MARKER)).toHaveLength(2);
		expect(first!.text).toContain(OLDER);
		expect(first!.text).not.toContain("[truncated:");
		expect(first!.text.indexOf(TASK)).toBeGreaterThan(first!.text.indexOf(MARKER));
	});

	it("keeps the sent prompt's token estimate coherent: the context counts the seed it carries", async () => {
		const { session, requests, small } = bench({ window: 200_000, target: false });
		await promptSeeded(session, await topicSeed());

		expect(requests.map(request => request.model)).toEqual(["small-model"]);
		const sent = session.agent.state.messages.find(message => message.role === "user");
		if (!sent) throw new Error("expected the sent prompt");
		const fresh = new Tokenizer(small).countMessage(structuredClone(sent));
		expect(fresh).toBeGreaterThan(10_000);
		const counted = session.getContextBreakdown({ contextWindow: 200_000 })?.messagesTokens ?? 0;
		expect(counted).toBeGreaterThanOrEqual(fresh);
	});

	it("a 4,000-token model only: the seed is shortened so the first request fits, and says what it cut", async () => {
		const { session, requests, small } = bench({ window: 4_000, target: false, compaction: false });
		const seed = await topicSeed();
		await promptSeeded(session, seed);

		expect(requests.map(request => request.model)).toEqual(["small-model"]);
		const [first] = requests;
		// The older message is left out with a line that says so; the newest is cut from its end, with a marker.
		expect(first!.text).not.toContain(OLDER);
		expect(first!.text).toContain("1 earlier messages left out");
		expect(first!.text.split(MARKER)).toHaveLength(2);
		expect(first!.text).toMatch(/\[truncated: \d+ characters\]/);
		expect(first!.text.indexOf(TASK)).toBeGreaterThan(first!.text.indexOf(MARKER));
		const assistant = session.agent.state.messages.find(message => message.role === "assistant");
		if (!assistant) throw new Error("expected the answer");
		// The request: everything in context before the answer.
		const request =
			(session.getContextBreakdown({ contextWindow: 4_000 })?.usedTokens ?? Infinity) -
			session.agent.tokenizer.countMessage(assistant);
		const limit = promptBudgetTokens(4_000, resolveModelCompactionSettings(session.settings, small));
		expect(request).toBeLessThanOrEqual(limit);
		expect(request).toBeGreaterThan(limit / 2);
	});

	it("refuses the prompt when even the shortest seed does not fit: nothing is sent or saved", async () => {
		const { session, requests } = bench({ window: 60, target: false });
		const seed = await topicSeed();
		const refused = await promptSeeded(session, seed).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(refused).toBeInstanceOf(PreambleTooLargeError);
		expect(requests).toEqual([]);
		expect(session.agent.state.messages.filter(message => message.role === "user")).toEqual([]);
		expect((refused as PreambleTooLargeError).tokens).toBeGreaterThan((refused as PreambleTooLargeError).limit);
	});

	it("a seed of one short message (`hi`): no form that marks a cut is taken for smaller than the uncut one (#20 review)", async () => {
		const inbox = SessionManager.inMemory();
		const hi = inbox.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		const args = { entries: inbox.getEntries(), messageIds: [hi] };
		const seed = await buildTopicSeed({ ...args, summarize: async () => undefined });
		const model = createMockModel({ contextWindow: 200_000 });
		const tokenizer = new Tokenizer(model);
		const count = (text: string) => tokenizer.countTokens(text);
		const uncut = count(seed.text);

		// At the boundary the uncut seed fits; one token less, nothing does, and the smallest form is still the uncut one.
		expect(seed.fit(uncut, count)).toEqual({ text: seed.text, tokens: uncut });
		expect(seed.fit(uncut - 1, count)).toEqual({ text: seed.text, tokens: uncut });
		expect(seed.fit(0, count).tokens).toBe(uncut);
		// Accept checks the same floor: a window of exactly the uncut seed is enough; a smaller one is refused.
		const session = { settings: Settings.isolated() } as unknown as ToolSession;
		const floor = topicSeedFloor(args);
		expect(() => requireSeedRoom(session, { ...model, contextWindow: uncut }, floor)).not.toThrow();
		expect(() => requireSeedRoom(session, { ...model, contextWindow: uncut - 1 }, floor)).toThrow(
			expect.objectContaining({ code: "seed_too_large" }),
		);
	});

	it("serializes and validates TopicSeed plain-data snapshots without sharing mutable arrays", async () => {
		const seed = await topicSeed();
		const snapshot = seed.toData();
		const rebuilt = TopicSeed.fromData(structuredClone(snapshot));
		expect(rebuilt.text).toBe(seed.text);
		expect(rebuilt.toData()).toEqual(snapshot);

		// Mutating the returned snapshot must not affect the original seed.
		(snapshot.selection.recent as Array<{ role: "user" | "assistant"; text: string }>)[0]!.text = "mutated";
		expect(seed.toData().selection.recent[0]!.text).toBe(OLDER);

		for (const malformed of [
			null,
			{},
			{ selection: null, summary: undefined },
			{ selection: { reason: 42, older: [], recent: [] }, summary: undefined },
			{ selection: { reason: "", older: [{ role: "system", text: "x" }], recent: [] }, summary: undefined },
			{ selection: { reason: "", older: [], recent: [{ role: "user", text: "x", cut: -1 }] }, summary: undefined },
			{ selection: { reason: "", older: [], recent: [] }, summary: 123 },
		]) {
			expect(() => TopicSeed.fromData(malformed)).toThrow("topic-seed: malformed wire value");
		}
	});
});
