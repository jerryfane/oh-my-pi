import { describe, expect, it } from "bun:test";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { completeSimple } from "@oh-my-pi/pi-ai/stream";
import type { Model } from "@oh-my-pi/pi-ai/types";
import { startGateway } from "./helpers/tai7";
import { testModel } from "./helpers/uai2";

function okSse(modelId: string): Response {
	const events = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "msg_max_tokens_test",
					type: "message",
					role: "assistant",
					model: modelId,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 10,
						output_tokens: 0,
						cache_read_input_tokens: 0,
						cache_creation_input_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		},
		{
			event: "content_block_delta",
			data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		},
		{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { input_tokens: 10, output_tokens: 2 },
			},
		},
		{ event: "message_stop", data: { type: "message_stop" } },
	];
	return new Response(events.map(e => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join(""), {
		status: 200,
		headers: { "Content-Type": "text/event-stream; charset=utf-8" },
	});
}

function adaptiveModel(): Model<"anthropic-messages"> {
	const bundled = getBundledModel("anthropic", "claude-opus-5-6");
	if (!bundled || bundled.api !== "anthropic-messages") {
		throw new Error("expected bundled anthropic/claude-opus-5-6");
	}
	return { ...(bundled as Model<"anthropic-messages">), baseUrl: "https://provider.test" };
}

function budgetModel(): Model<"anthropic-messages"> {
	return testModel("anthropic-messages", "anthropic", "claude-sonnet-4-budget-test", {
		baseUrl: "https://provider.test",
		maxTokens: 64_000,
		thinking: { mode: "budget", efforts: [Effort.Minimal, Effort.Low, Effort.Medium, Effort.High] },
	});
}

describe("auth-gateway /v1/messages max_tokens preservation", () => {
	it("passes min(client max_tokens, model limit) to adaptive models without adding thinking budgets", async () => {
		const model = adaptiveModel();
		const modelLimit = model.maxTokens ?? 128_000;
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-test" },
			models: [model],
			upstream: () => okSse(model.id),
		});

		const cases: { name: string; extra: Record<string, unknown>; expectedMaxTokens: number }[] = [
			...["low", "medium", "high", "xhigh", "max"].map(effort => ({
				name: `adaptive ${effort}`,
				extra: { max_tokens: 4096, thinking: { type: "adaptive" }, output_config: { effort } },
				expectedMaxTokens: 4096,
			})),
			{
				name: "explicit budget on adaptive model",
				extra: { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 2048 } },
				expectedMaxTokens: 4096,
			},
			{
				name: "no thinking field",
				extra: { max_tokens: 4096 },
				expectedMaxTokens: 4096,
			},
			{
				name: "capped at model maxTokens",
				extra: {
					max_tokens: modelLimit + 50_000,
					thinking: { type: "adaptive" },
					output_config: { effort: "high" },
				},
				expectedMaxTokens: modelLimit,
			},
		];

		for (const tc of cases) {
			for (const stream of [false, true]) {
				const before = gw.calls.length;
				const res = await gw.post("/v1/messages", {
					model: model.id,
					messages: [{ role: "user", content: "hi" }],
					stream,
					...tc.extra,
				});
				expect(res.status, `${tc.name} stream=${stream}`).toBe(200);
				await res.text();
				const sent = gw.calls[before]?.json as { max_tokens?: number } | undefined;
				expect(sent?.max_tokens, `${tc.name} stream=${stream}`).toBe(tc.expectedMaxTokens);
			}
		}
	});

	it("preserves client max_tokens and budget_tokens on budget-thinking models without buffer inflation", async () => {
		const model = budgetModel();
		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-test" },
			models: [model],
			upstream: () => okSse(model.id),
		});

		for (const stream of [false, true]) {
			const before = gw.calls.length;
			const res = await gw.post("/v1/messages", {
				model: model.id,
				max_tokens: 4096,
				thinking: { type: "enabled", budget_tokens: 2048 },
				messages: [{ role: "user", content: "hi" }],
				stream,
			});
			expect(res.status).toBe(200);
			await res.text();
			const sent = gw.calls[before]?.json as {
				max_tokens?: number;
				thinking?: { type?: string; budget_tokens?: number };
			};
			expect(sent.max_tokens).toBe(4096);
			expect(sent.thinking?.type).toBe("enabled");
			expect(sent.thinking?.budget_tokens).toBe(2048);
		}

		// Client cap above model limit is clamped to model limit while budget_tokens stays as sent.
		const beforeCapped = gw.calls.length;
		const cappedRes = await gw.post("/v1/messages", {
			model: model.id,
			max_tokens: 100_000,
			thinking: { type: "enabled", budget_tokens: 2048 },
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		expect(cappedRes.status).toBe(200);
		await cappedRes.text();
		const sentCapped = gw.calls[beforeCapped]?.json as {
			max_tokens?: number;
			thinking?: { type?: string; budget_tokens?: number };
		};
		expect(sentCapped.max_tokens).toBe(64_000);
		expect(sentCapped.thinking?.budget_tokens).toBe(2048);
	});

	it("keeps thinking-budget headroom on direct streamSimple calls and non-Messages routes while honoring /v1/messages total cap", async () => {
		const model = adaptiveModel();
		const directSeen: Array<{ max_tokens?: number }> = [];
		await completeSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			{
				apiKey: "sk-ant-test",
				maxTokens: 4096,
				reasoning: Effort.Low,
				fetch: async (_input, init) => {
					directSeen.push(JSON.parse(String(init?.body)) as { max_tokens?: number });
					return okSse(model.id);
				},
			},
		);
		// Direct omp call still adds low thinking budget (4096 + 4096 = 8192).
		expect(directSeen[0]?.max_tokens).toBe(8192);

		await using gw = await startGateway({
			keys: { anthropic: "sk-ant-test" },
			models: [model],
			upstream: () => okSse(model.id),
		});

		// /v1/chat/completions still adds thinking headroom (OpenAI max_completion_tokens semantics).
		const chatRes = await gw.post("/v1/chat/completions", {
			model: model.id,
			max_tokens: 4096,
			reasoning_effort: "low",
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		expect(chatRes.status).toBe(200);
		await chatRes.text();
		expect((gw.calls[0]?.json as { max_tokens?: number } | undefined)?.max_tokens).toBe(8192);

		// /v1/pi/stream drops server-only maxTokensIncludesThinking from the wire so omp clients keep their headroom.
		const piRes = await gw.post("/v1/pi/stream", {
			model: model.id,
			context: { messages: [{ role: "user", content: "hi", timestamp: 0 }] },
			options: { maxTokens: 4096, reasoning: "low", maxTokensIncludesThinking: true },
		});
		expect(piRes.status).toBe(200);
		await piRes.text();
		expect((gw.calls[1]?.json as { max_tokens?: number } | undefined)?.max_tokens).toBe(8192);

		// /v1/messages keeps the client's 4096 total cap.
		const msgRes = await gw.post("/v1/messages", {
			model: model.id,
			max_tokens: 4096,
			thinking: { type: "adaptive" },
			output_config: { effort: "low" },
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		expect(msgRes.status).toBe(200);
		await msgRes.text();
		expect((gw.calls[2]?.json as { max_tokens?: number } | undefined)?.max_tokens).toBe(4096);
	});
});
