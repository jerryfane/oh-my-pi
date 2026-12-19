import { describe, expect, test } from "bun:test";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { cfgOffline } from "@oh-my-pi/pi-coding-agent/config/auxiliary-model-policy";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveSubagentStartModel } from "@oh-my-pi/pi-coding-agent/task/subagent-start-model";

function mk(provider: string, id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: `https://${provider}.example.com`,
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

describe("resolveSubagentStartModel", () => {
	const parent = mk("deepseek", "deepseek-v4-pro");
	const pinned = mk("opencode-zen", "qwen3.6-plus-free");
	// Only the parent's provider has credentials: an unpinned agent would fall back to the parent's model.
	const registry = {
		getAvailable: () => [parent, pinned],
		getApiKey: async (model: Model<Api>) => (model.provider === "deepseek" ? "sk-test" : undefined),
	} as unknown as ModelRegistry;
	const offline = () => {
		const settings = Settings.isolated({});
		cfgOffline.set(settings, true);
		return settings;
	};

	test("a pinned agent offline stays pinned to the parent's provider, named only by its model pattern", async () => {
		const { allowedProvider, resolution } = await resolveSubagentStartModel({
			modelPatterns: ["opencode-zen/qwen3.6-plus-free"],
			parentActiveModelPattern: "deepseek/deepseek-v4-pro",
			noParentFallback: true,
			exactOnly: false,
			modelRegistry: registry,
			settings: offline(),
		});
		expect(allowedProvider).toBe("deepseek");
		// Its own model is off the allowed provider and the parent's is never its fallback: nothing resolves.
		expect(resolution.model).toBeUndefined();
		expect(resolution.authFallbackUsed).toBe(false);
	});

	test("an unpinned agent offline falls back to the parent's model on the parent's provider", async () => {
		const { allowedProvider, resolution } = await resolveSubagentStartModel({
			modelPatterns: ["opencode-zen/qwen3.6-plus-free"],
			parentActiveModelPattern: "deepseek/deepseek-v4-pro",
			exactOnly: false,
			modelRegistry: registry,
			settings: offline(),
		});
		expect(allowedProvider).toBe("deepseek");
		expect(resolution.model?.provider).toBe("deepseek");
	});
});
