import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
	computeEfficiencyDashboardStats,
	ensureFactoryPrSchema,
	parseFactoryRepoList,
	resolveFactoryRepos,
	upsertFactoryPrs,
} from "../src/efficiency-aggregator";
import { handleApi } from "../src/server";

function createTestDb(): Database {
	const db = new Database(":memory:");
	db.exec(`
		CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
		CREATE TABLE messages (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			folder TEXT NOT NULL DEFAULT '',
			model TEXT NOT NULL,
			provider TEXT NOT NULL,
			api TEXT NOT NULL DEFAULT 'anthropic',
			timestamp INTEGER NOT NULL,
			input_tokens INTEGER NOT NULL DEFAULT 0,
			output_tokens INTEGER NOT NULL DEFAULT 0,
			cache_read_tokens INTEGER NOT NULL DEFAULT 0,
			cache_write_tokens INTEGER NOT NULL DEFAULT 0,
			total_tokens INTEGER NOT NULL DEFAULT 0,
			cost_total REAL NOT NULL DEFAULT 0,
			agent_type TEXT NOT NULL DEFAULT 'main',
			purpose TEXT
		);
		CREATE TABLE tool_calls (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			session_file TEXT NOT NULL,
			entry_id TEXT NOT NULL,
			tool_call_id TEXT NOT NULL,
			tool_name TEXT NOT NULL,
			timestamp INTEGER NOT NULL
		);
	`);
	ensureFactoryPrSchema(db);
	return db;
}

describe("factory efficiency aggregator", () => {
	it("parses and validates comma-separated owner/repo slugs", () => {
		expect(
			parseFactoryRepoList("jerryfane/oh-my-pi, gitmoot/gitmoot, bad repo, ../evil, jerryfane/oh-my-pi"),
		).toEqual(["jerryfane/oh-my-pi", "gitmoot/gitmoot"]);
		expect(parseFactoryRepoList(undefined)).toEqual([]);
	});

	it("computes PRs/100M tokens, Claude $/PR, kLOC/100M, and exact 100% additive 4-bucket split", () => {
		const db = createTestDb();
		const now = Date.now();
		const day1 = now - 2 * 3600_000;

		const insertMsg = db.prepare(`
			INSERT INTO messages (session_file, entry_id, model, provider, timestamp, input_tokens, cache_read_tokens, total_tokens, cost_total, agent_type, purpose)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		`);
		// 1. Subagent (agy-cli): 20M tokens, $6 total, $0 Claude
		insertMsg.run(
			"s1",
			"e1",
			"gemini-4-neon-medium",
			"agy-cli",
			day1,
			1_000_000,
			19_000_000,
			20_000_000,
			6.0,
			"subagent",
			null,
		);
		// 2. Main seat (anthropic): 20M tokens, $10 total/Claude
		insertMsg.run(
			"s2",
			"e2",
			"claude-opus-5-5",
			"anthropic",
			day1,
			500_000,
			19_500_000,
			20_000_000,
			10.0,
			"main",
			null,
		);
		// 3. Wait polling turn (anthropic): 8M tokens, $3 total/Claude
		insertMsg.run("s2", "e3", "claude-opus-5-5", "anthropic", day1, 200_000, 7_800_000, 8_000_000, 3.0, "main", null);
		db.prepare(
			"INSERT INTO tool_calls (session_file, entry_id, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, ?, ?)",
		).run("s2", "e3", "tc-wait-1", "wait", day1);
		// 4. Silent background call (anthropic): 2M tokens, $1 total/Claude
		insertMsg.run(
			"s2",
			"e4",
			"claude-opus-5-5",
			"anthropic",
			day1,
			100_000,
			1_900_000,
			2_000_000,
			1.0,
			"main",
			"job-widget",
		);
		// Compaction purpose stays in main (not silent_bg) -> 0 extra rows needed, verify total = 50M tok, $20 total, $14 Claude

		upsertFactoryPrs(
			db,
			[
				{ repo: "jerryfane/oh-my-pi", number: 10, title: "PR 10", mergedAt: day1, additions: 600, deletions: 200 },
				{ repo: "gitmoot/gitmoot", number: 20, title: "PR 20", mergedAt: day1, additions: 900, deletions: 300 },
			],
			now,
		);

		const stats = computeEfficiencyDashboardStats(db, "24h");
		expect(stats.overall.mergedPrs).toBe(2);
		expect(stats.overall.totalLoc).toBe(2000);
		expect(stats.overall.avgLocPerPr).toBe(1000);
		expect(stats.overall.totalTokens).toBe(50_000_000);
		expect(stats.overall.agyTokens).toBe(20_000_000);
		expect(stats.overall.agyTokenShare).toBeCloseTo(0.4, 6);
		// 2 PRs / 50M tokens = 4.0 PRs / 100M tokens
		expect(stats.overall.prsPer100MTokens).toBeCloseTo(4.0, 6);
		expect(stats.overall.tokensPerPr).toBeCloseTo(25_000_000, 1);
		expect(stats.overall.totalCostPerPr).toBeCloseTo(10.0, 6);
		expect(stats.overall.claudeCostPerPr).toBeCloseTo(7.0, 6);
		// 2 kLOC / 50M tokens = 4.0 kLOC / 100M tokens
		expect(stats.overall.klocPer100MTokens).toBeCloseTo(4.0, 6);

		// Verify 4 buckets are mutually exclusive and sum to 100% of tokens & cost
		const sumTokens = stats.buckets.reduce((s, b) => s + b.tokens, 0);
		const sumCost = stats.buckets.reduce((s, b) => s + b.totalCost, 0);
		const sumClaudeCost = stats.buckets.reduce((s, b) => s + b.claudeCost, 0);
		const sumTokenShare = stats.buckets.reduce((s, b) => s + b.tokenShare, 0);
		const sumCostShare = stats.buckets.reduce((s, b) => s + b.costShare, 0);

		expect(sumTokens).toBe(50_000_000);
		expect(sumCost).toBeCloseTo(20.0, 6);
		expect(sumClaudeCost).toBeCloseTo(14.0, 6);
		expect(sumTokenShare).toBeCloseTo(1.0, 6);
		expect(sumCostShare).toBeCloseTo(1.0, 6);

		const byId = Object.fromEntries(stats.buckets.map(b => [b.id, b]));
		expect(byId.subagent.tokens).toBe(20_000_000);
		expect(byId.subagent.claudeCost).toBe(0);
		expect(byId.main.tokens).toBe(20_000_000);
		expect(byId.wait_polling.tokens).toBe(8_000_000);
		expect(byId.silent_bg.tokens).toBe(2_000_000);

		expect(stats.byRepo).toHaveLength(2);
		expect(resolveFactoryRepos(db, "")).toEqual(["gitmoot/gitmoot", "jerryfane/oh-my-pi"]);
	});

	it("handles zero PRs and empty database without NaN or division by zero", () => {
		const db = createTestDb();
		const stats = computeEfficiencyDashboardStats(db, "7d");
		expect(stats.overall.mergedPrs).toBe(0);
		expect(stats.overall.prsPer100MTokens).toBeNull();
		expect(stats.overall.tokensPerPr).toBeNull();
		expect(stats.overall.totalCostPerPr).toBeNull();
		expect(stats.overall.claudeCostPerPr).toBeNull();
		expect(stats.timeSeries).toEqual([]);
		expect(stats.byRepo).toEqual([]);
	});

	it("serves /api/stats/efficiency and guards /api/efficiency/sync via handleApi", async () => {
		const prev = process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC;
		process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC = "1";
		try {
			const res = await handleApi(new Request("http://127.0.0.1:3847/api/stats/efficiency?range=7d"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as { overall: { mergedPrs: number }; buckets: unknown[] };
			expect(typeof body.overall.mergedPrs).toBe("number");
			expect(body.buckets).toHaveLength(4);

			const unauthSync = await handleApi(
				new Request("http://127.0.0.1:3847/api/efficiency/sync", { method: "POST" }),
			);
			expect(unauthSync.status).toBe(403);
		} finally {
			if (prev === undefined) delete process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC;
			else process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC = prev;
		}
	});
});
