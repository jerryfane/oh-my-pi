import { describe, expect, it, vi } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { readSseEvents } from "@oh-my-pi/pi-utils";
import { GW_TOKEN, startGateway, startMockGateway } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";

// Captured from OpenRouter -> "Claude Platform on AWS" for anthropic/claude-opus-5.
const OPUS_5_SIGNATURE =
	"CAISnAIKrgEIERgCKkBun5aw4pp8OwMcmPih8WPkWUcibrzQ8Jg5AooTtYTxb4OGtHksxfgAiCJWYNO0xqC4zVwgAFZ0nU0+5/QoKQStMg1jbGF1ZGUtb3B1cy01OAFCCHRoaW5raW5nWiQ0YzBmMDQ2Zi0yNWZkLTQ1ZmItYmZiMy1hMDhhOGUyNDljYTd6HnVwcm9mXzAxMUNlUVRqY1ZkV2lES1F4d0Zlc3BldqgBndWi1QYSDDfLtFY9SutE7G2OLhoMvcDeJZgBIoqoYb4IIjBvpyKZu6JlaYZEy4cKXscU+OxzGZkpQapVraxYNEwKypi+Dbvz9FD2bO0yHjFhi5kqGwmcLJKipAse80nNfJfANbVYCqh6yW6HgnkXAxgB";

const REQUESTED_MODEL_ID = "claude-sonnet-4-6";

function anthropicModel(id = REQUESTED_MODEL_ID): Model<"anthropic-messages"> {
	return testModel("anthropic-messages", "anthropic", id, {
		baseUrl: "https://provider.test",
	});
}

function messagesBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		model: REQUESTED_MODEL_ID,
		max_tokens: 128,
		messages: [{ role: "user", content: "hi" }],
		...extra,
	};
}

interface ProviderSseEvent {
	event: string;
	data: Record<string, unknown>;
}

function encodeSse(events: readonly ProviderSseEvent[]): string {
	return events.map(e => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join("");
}

function sseResponse(events: readonly ProviderSseEvent[], status = 200): Response {
	return new Response(encodeSse(events), {
		status,
		headers: { "Content-Type": "text/event-stream; charset=utf-8" },
	});
}

function standardAnthropicEvents(options: {
	model?: string | null;
	text?: string;
	thinkingSignature?: string;
	includeStop?: boolean;
}): ProviderSseEvent[] {
	const startMessage: Record<string, unknown> = {
		id: "msg_upstream_1",
		type: "message",
		role: "assistant",
		content: [],
		stop_reason: null,
		stop_sequence: null,
		usage: { input_tokens: 12, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
	};
	if (options.model !== undefined && options.model !== null) {
		startMessage.model = options.model;
	}
	const events: ProviderSseEvent[] = [
		{ event: "message_start", data: { type: "message_start", message: startMessage } },
	];
	let blockIndex = 0;
	if (options.thinkingSignature !== undefined) {
		events.push(
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: blockIndex,
					content_block: { type: "thinking", thinking: "" },
				},
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: blockIndex,
					delta: { type: "thinking_delta", thinking: "pondering" },
				},
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: blockIndex,
					delta: { type: "signature_delta", signature: options.thinkingSignature },
				},
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: blockIndex } },
		);
		blockIndex++;
	}
	if (options.text !== undefined) {
		events.push(
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: blockIndex,
					content_block: { type: "text", text: "" },
				},
			},
			{
				event: "content_block_delta",
				data: {
					type: "content_block_delta",
					index: blockIndex,
					delta: { type: "text_delta", text: options.text },
				},
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: blockIndex } },
		);
	}
	if (options.includeStop !== false) {
		events.push(
			{
				event: "message_delta",
				data: {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { input_tokens: 12, output_tokens: 5 },
				},
			},
			{ event: "message_stop", data: { type: "message_stop" } },
		);
	}
	return events;
}

interface ParsedUpstreamComment {
	rawBlock: string;
	payload: Record<string, unknown>;
	index: number;
	blocks: string[];
}

function extractUpstreamComments(rawSse: string): ParsedUpstreamComment[] {
	const blocks = rawSse.split("\n\n").filter(block => block.length > 0);
	const found: ParsedUpstreamComment[] = [];
	for (let i = 0; i < blocks.length; i++) {
		const block = blocks[i];
		if (!block.startsWith(": omp-upstream ")) continue;
		const jsonText = block.slice(": omp-upstream ".length);
		found.push({
			rawBlock: `${block}\n\n`,
			payload: JSON.parse(jsonText) as Record<string, unknown>,
			index: i,
			blocks,
		});
	}
	return found;
}

describe("auth-gateway /v1/messages upstream model and attempt metadata", () => {
	it("reports provider-named model differing from requested model in non-streaming headers and streaming comment", async () => {
		const model = anthropicModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => sseResponse(standardAnthropicEvents({ model: "claude-opus-5-6", text: "hello" })),
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-opus-5-6");
		expect(nonStreamRes.headers.get("x-omp-upstream-models")).toBeNull();
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("1");
		const nonStreamJson = (await nonStreamRes.json()) as { model: string };
		// Existing wire body `model` stays the requested model id.
		expect(nonStreamJson.model).toBe(REQUESTED_MODEL_ID);

		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const rawSse = await streamRes.text();
		const comments = extractUpstreamComments(rawSse);
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-opus-5-6", attempts: 1 });
		// Directly before message_stop, not after.
		const nextBlock = comments[0].blocks[comments[0].index + 1];
		expect(nextBlock).toContain("event: message_stop");
		// message_start keeps the requested model id.
		const startBlock = comments[0].blocks.find(b => b.startsWith("event: message_start\n"));
		expect(startBlock).toBeDefined();
		const startData = JSON.parse(startBlock!.split("\ndata: ")[1]) as { message: { model: string } };
		expect(startData.message.model).toBe(REQUESTED_MODEL_ID);
	});

	it("omits non-streaming model header and emits null in streaming comment when provider names no model", async () => {
		const model = anthropicModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => sseResponse(standardAnthropicEvents({ model: undefined, text: "anonymous" })),
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBeNull();
		expect(nonStreamRes.headers.get("x-omp-upstream-models")).toBeNull();
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("1");

		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: null, attempts: 1 });
		expect(comments[0].blocks[comments[0].index + 1]).toContain("event: message_stop");
	});

	it("reports distinct provider models as an array without joining when message_start and thinking signature differ", async () => {
		const model = anthropicModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () =>
				sseResponse(
					standardAnthropicEvents({
						model: "claude-sonnet-4-6",
						thinkingSignature: OPUS_5_SIGNATURE,
						text: "reasoned",
					}),
				),
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-sonnet-4-6");
		expect(nonStreamRes.headers.get("x-omp-upstream-models")).toBe(
			JSON.stringify(["claude-sonnet-4-6", "claude-opus-5"]),
		);
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("1");

		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({
			model: "claude-sonnet-4-6",
			models: ["claude-sonnet-4-6", "claude-opus-5"],
			attempts: 1,
		});
	});

	it("counts 500 retries as total attempts on both 2xx and terminal non-2xx responses", async () => {
		const model = anthropicModel();
		let calls = 0;
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => {
				calls++;
				if (calls <= 2) {
					return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "boom" } }), {
						status: 500,
						headers: { "Content-Type": "application/json", "retry-after-ms": "1" },
					});
				}
				return sseResponse(standardAnthropicEvents({ model: "claude-opus-5-6", text: "recovered" }));
			},
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-opus-5-6");
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("3");

		calls = 0;
		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-opus-5-6", attempts: 3 });

		// Terminal failure after 2 sends (second returns non-retryable 400).
		let failCalls = 0;
		await using failGw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => {
				failCalls++;
				if (failCalls === 1) {
					return new Response(
						JSON.stringify({ type: "error", error: { type: "api_error", message: "try again" } }),
						{
							status: 500,
							headers: { "Content-Type": "application/json", "retry-after-ms": "1" },
						},
					);
				}
				return new Response(
					JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "bad input" } }),
					{ status: 400, headers: { "Content-Type": "application/json", "x-should-retry": "false" } },
				);
			},
		});

		const errRes = await failGw.post("/v1/messages", messagesBody({ stream: false }));
		expect(errRes.status).toBeGreaterThanOrEqual(400);
		expect(errRes.headers.get("x-omp-upstream-attempts")).toBe("2");
		expect(errRes.headers.get("x-omp-upstream-model")).toBeNull();

		failCalls = 0;
		const streamErrRes = await failGw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamErrRes.status).toBe(200);
		const errComments = extractUpstreamComments(await streamErrRes.text());
		expect(errComments).toHaveLength(1);
		expect(errComments[0].payload).toEqual({ model: null, attempts: 2 });
		expect(errComments[0].blocks[errComments[0].index + 1]).toContain("event: error");
	});

	it("counts account rotation after usage limit on account A to answer from account B as 2 attempts", async () => {
		const model = anthropicModel();
		const storage = await AuthStorage.create(":memory:", { usageProviderResolver: () => undefined });
		let currentKey = "sk-ant-account-a";
		vi.spyOn(storage.keys, "getWithCredential").mockImplementation(async () => ({ apiKey: currentKey }));
		vi.spyOn(storage.limits, "rotate").mockImplementation(async () => {
			currentKey = "sk-ant-account-b";
			return { switched: true };
		});

		const sentCredential = (call: { headers: Headers; auth: string | null }): string | null =>
			call.headers.get("x-api-key") ?? call.auth?.replace(/^Bearer\s+/i, "") ?? null;

		await using gw = await startGateway({
			storage,
			models: [model],
			upstream: call => {
				const apiKey = sentCredential(call);
				if (apiKey === "sk-ant-account-a") {
					return new Response(
						JSON.stringify({
							type: "error",
							error: { type: "rate_limit_error", message: "You have reached your usage limit" },
						}),
						{ status: 429, headers: { "Content-Type": "application/json", "x-should-retry": "false" } },
					);
				}
				return sseResponse(standardAnthropicEvents({ model: "claude-opus-5-6", text: "from-b" }));
			},
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-opus-5-6");
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("2");
		expect(gw.calls.map(sentCredential)).toEqual(["sk-ant-account-a", "sk-ant-account-b"]);

		currentKey = "sk-ant-account-a";
		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-opus-5-6", attempts: 2 });
	});

	it("reports only the delivered second attempt model after a cut before content on attempt one", async () => {
		const model = anthropicModel();
		let attempt = 0;
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => {
				attempt++;
				if (attempt === 1) {
					// Sends message_start naming model A, then cuts before any content or stop.
					return sseResponse(standardAnthropicEvents({ model: "claude-attempt-one", includeStop: false }));
				}
				return sseResponse(standardAnthropicEvents({ model: "claude-attempt-two", text: "delivered" }));
			},
		});

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-attempt-two");
		expect(nonStreamRes.headers.get("x-omp-upstream-models")).toBeNull();
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("2");

		attempt = 0;
		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-attempt-two", attempts: 2 });

		// If attempt 1 names a model, cuts, and attempt 2 names NO model, model must be null/omitted (never attempt 1).
		let anonAttempt = 0;
		await using anonGw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => {
				anonAttempt++;
				if (anonAttempt === 1) {
					return sseResponse(standardAnthropicEvents({ model: "claude-stale-attempt", includeStop: false }));
				}
				return sseResponse(standardAnthropicEvents({ model: undefined, text: "delivered-anon" }));
			},
		});
		const anonStreamRes = await anonGw.post("/v1/messages", messagesBody({ stream: true }));
		expect(anonStreamRes.status).toBe(200);
		const anonComments = extractUpstreamComments(await anonStreamRes.text());
		expect(anonComments).toHaveLength(1);
		expect(anonComments[0].payload).toEqual({ model: null, attempts: 2 });
	});

	it("omits attempts when the send path cannot be counted instead of guessing 1", async () => {
		await using gw = await startMockGateway({ provider: "anthropic", id: REQUESTED_MODEL_ID });
		gw.mock.push({ content: ["mocked"], upstreamModel: "claude-mock-served" });
		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }));
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-mock-served");
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBeNull();

		gw.mock.push({ content: ["mocked-stream"], upstreamModel: "claude-mock-served" });
		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-mock-served" });
		expect("attempts" in comments[0].payload).toBe(false);
	});

	it("produces identical SSE-parsed messages with and without the comment and caps comment size to 1 KiB", async () => {
		const model = anthropicModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => sseResponse(standardAnthropicEvents({ model: "claude-opus-5-6", text: "parity check" })),
		});

		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }));
		expect(streamRes.status).toBe(200);
		const withComment = await streamRes.text();
		const comments = extractUpstreamComments(withComment);
		expect(comments).toHaveLength(1);
		const withoutComment = withComment.replace(comments[0].rawBlock, "");
		expect(withoutComment).not.toBe(withComment);

		// Standard SSE parser yields identical event stream with and without the comment.
		const collectEvents = async (sseText: string) => {
			const res = new Response(sseText, { headers: { "Content-Type": "text/event-stream" } });
			const out: { event?: string | null; data: string }[] = [];
			for await (const frame of readSseEvents(res.body!)) {
				out.push({ event: frame.event, data: frame.data });
			}
			return out;
		};
		expect(await collectEvents(withComment)).toEqual(await collectEvents(withoutComment));

		// End-to-end Anthropic client parsing through completeSimple produces identical AssistantMessage.
		const clientModel: Model<"anthropic-messages"> = testModel(
			"anthropic-messages",
			"anthropic",
			REQUESTED_MODEL_ID,
			{
				baseUrl: gw.url,
			},
		);
		const parseViaAnthropicClient = async (sseText: string) =>
			completeSimple(
				clientModel,
				{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
				{
					apiKey: GW_TOKEN,
					fetch: async () =>
						new Response(sseText, {
							status: 200,
							headers: { "Content-Type": "text/event-stream; charset=utf-8" },
						}),
				},
			);
		const msgWith = await parseViaAnthropicClient(withComment);
		const msgWithout = await parseViaAnthropicClient(withoutComment);
		expect({
			content: msgWith.content,
			stopReason: msgWith.stopReason,
			usage: msgWith.usage,
			model: msgWith.model,
		}).toEqual({
			content: msgWithout.content,
			stopReason: msgWithout.stopReason,
			usage: msgWithout.usage,
			model: msgWithout.model,
		});

		// Pathologically huge provider model name with control chars / quotes stays single-line escaped JSON <= 1 KiB.
		const hugeModel = `claude-"quoted"\r\n${"x".repeat(1500)}🚀`;
		await using hugeGw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => sseResponse(standardAnthropicEvents({ model: hugeModel, text: "capped" })),
		});
		const hugeNonStreamRes = await hugeGw.post("/v1/messages", messagesBody({ stream: false }));
		expect(hugeNonStreamRes.status).toBe(200);
		expect(hugeNonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("1");
		expect(hugeNonStreamRes.headers.get("x-omp-upstream-model")).toContain('claude-"quoted"');

		const hugeRes = await hugeGw.post("/v1/messages", messagesBody({ stream: true }));
		expect(hugeRes.status).toBe(200);
		const hugeComments = extractUpstreamComments(await hugeRes.text());
		expect(hugeComments).toHaveLength(1);
		expect(Buffer.byteLength(hugeComments[0].rawBlock, "utf8")).toBeLessThanOrEqual(1024);
		expect(hugeComments[0].rawBlock.split("\n")).toEqual([expect.stringMatching(/^: omp-upstream \{.*\}$/), "", ""]);
		expect(hugeComments[0].payload.attempts).toBe(1);
		expect(typeof hugeComments[0].payload.model).toBe("string");
	});

	it("never forwards inbound x-omp-* client headers upstream and ignores spoofed upstream values", async () => {
		const model = anthropicModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-key" },
			models: [model],
			upstream: () => sseResponse(standardAnthropicEvents({ model: "claude-real-model", text: "ok" })),
		});

		const spoofHeaders = {
			"x-omp-upstream-model": "spoofed-model",
			"x-omp-upstream-models": '["spoofed-a","spoofed-b"]',
			"x-omp-upstream-attempts": "99",
			"x-omp-install-id": "client-install-1",
		};

		const nonStreamRes = await gw.post("/v1/messages", messagesBody({ stream: false }), spoofHeaders);
		expect(nonStreamRes.status).toBe(200);
		expect(nonStreamRes.headers.get("x-omp-upstream-model")).toBe("claude-real-model");
		expect(nonStreamRes.headers.get("x-omp-upstream-models")).toBeNull();
		expect(nonStreamRes.headers.get("x-omp-upstream-attempts")).toBe("1");

		const streamRes = await gw.post("/v1/messages", messagesBody({ stream: true }), spoofHeaders);
		expect(streamRes.status).toBe(200);
		const comments = extractUpstreamComments(await streamRes.text());
		expect(comments).toHaveLength(1);
		expect(comments[0].payload).toEqual({ model: "claude-real-model", attempts: 1 });

		expect(gw.calls).toHaveLength(2);
		for (const call of gw.calls) {
			for (const [name] of call.headers) {
				expect(name.toLowerCase().startsWith("x-omp-")).toBe(false);
			}
		}
	});
});
