import { describe, expect, it } from "bun:test";
import { buildUtcEfficiencySeries } from "../src/client/routes/EfficiencyRoute";
import { initDb } from "../src/db";
import {
	canonicalizeRepoSlug,
	computeEfficiencyDashboardStats,
	type FactoryPrPageFetcher,
	parseFactoryRepoList,
	resolveFactoryRepos,
	startFactoryPrSync,
	stopFactoryPrAutoSync,
	syncFactoryPrs,
	upsertFactoryPrs,
} from "../src/efficiency-aggregator";
import { handleApi } from "../src/server";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("omp-stats-efficiency-");

describe("factory efficiency aggregator", () => {
	it("canonicalizes valid GitHub slugs (including dot-prefixed repos) and deduplicates case-insensitively", () => {
		expect(canonicalizeRepoSlug("github/.github")).toBe("github/.github");
		expect(canonicalizeRepoSlug("JerryFane/Oh-My-Pi")).toBe("jerryfane/oh-my-pi");
		expect(canonicalizeRepoSlug("owner/..")).toBeNull();
		expect(canonicalizeRepoSlug("owner/.")).toBeNull();
		expect(canonicalizeRepoSlug("owner/a..b")).toBeNull();
		expect(canonicalizeRepoSlug("-bad/repo")).toBeNull();
		expect(canonicalizeRepoSlug("bad--owner/repo")).toBeNull();

		expect(
			parseFactoryRepoList(
				"JerryFane/Oh-My-Pi, github/.github, gitmoot/gitmoot, bad repo, ../evil, jerryfane/oh-my-pi",
			),
		).toEqual(["jerryfane/oh-my-pi", "github/.github", "gitmoot/gitmoot"]);
		expect(parseFactoryRepoList(undefined)).toEqual([]);
	});

	it("owns factory_prs, factory_pr_repos, and idx_tool_calls_wait_lookup in initDb()", async () => {
		const db = await initDb();
		const objects = db
			.prepare(
				"SELECT type, name FROM sqlite_master WHERE name IN ('factory_prs', 'factory_pr_repos', 'idx_tool_calls_wait_lookup')",
			)
			.all() as Array<{ type: string; name: string }>;
		expect(objects.map(o => o.name).sort()).toEqual([
			"factory_pr_repos",
			"factory_prs",
			"idx_tool_calls_wait_lookup",
		]);
	});

	it("computes KPIs, Bedrock/Vertex Claude attribution, discarded-turn classification, wait EXISTS without fan-out, and mixed-case PR dedup", async () => {
		const db = await initDb();
		const now = Date.now();
		const day1 = now - 2 * 3600_000;

		const insertMsg = db.prepare(`
			INSERT INTO messages (
				session_file, entry_id, folder, model, provider, api, timestamp, stop_reason,
				input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens,
				premium_requests, cost_input, cost_output, cost_cache_read, cost_cache_write, cost_total,
				agent_type, purpose
			)
			VALUES (?, ?, '', ?, ?, 'anthropic', ?, 'stop', ?, 0, ?, 0, ?, 0, 0, 0, 0, 0, ?, ?, ?)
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
		// 2. Main seat (direct anthropic): 15M tokens, $7.50 total/Claude
		insertMsg.run(
			"s2",
			"e2",
			"claude-opus-5-5",
			"anthropic",
			day1,
			500_000,
			14_500_000,
			15_000_000,
			7.5,
			"main",
			null,
		);
		// 2b. Main seat via Bedrock Claude + discarded-turn purpose (must count as Claude AND stay in main, not silent_bg): 5M tokens, $2.50
		insertMsg.run(
			"s2",
			"e2b",
			"anthropic.claude-opus-4-6-v1:0",
			"amazon-bedrock",
			day1,
			100_000,
			4_900_000,
			5_000_000,
			2.5,
			"main",
			"discarded-turn",
		);
		// 3. Wait polling turn with TWO wait tool calls on the same entry (must NOT double-count!): 8M tokens, $3 total/Claude
		insertMsg.run("s2", "e3", "claude-opus-5-5", "anthropic", day1, 200_000, 7_800_000, 8_000_000, 3.0, "main", null);
		const insertTool = db.prepare(
			"INSERT INTO tool_calls (session_file, entry_id, tool_call_id, folder, tool_name, model, provider, timestamp) VALUES (?, ?, ?, '', ?, 'claude-opus-5-5', 'anthropic', ?)",
		);
		insertTool.run("s2", "e3", "tc-wait-1", "wait", day1);
		insertTool.run("s2", "e3", "tc-wait-2", "wait", day1 + 10);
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

		// Insert one canonical PR + one pre-existing mixed-case duplicate of the same PR number + one second repo PR
		upsertFactoryPrs(
			db,
			[
				{ repo: "JerryFane/Oh-My-Pi", number: 10, title: "PR 10", mergedAt: day1, additions: 600, deletions: 200 },
				{ repo: "gitmoot/gitmoot", number: 20, title: "PR 20", mergedAt: day1, additions: 900, deletions: 300 },
			],
			now,
		);
		// Simulate legacy mixed-case row already in SQLite for the exact same PR #10
		db.prepare(
			"INSERT INTO factory_prs (repo, number, title, merged_at, merged_date, additions, deletions, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run("JerryFane/Oh-My-Pi", 10, "PR 10 legacy", day1, new Date(day1).toISOString().slice(0, 10), 600, 200, now);

		const stats = computeEfficiencyDashboardStats(db, "24h");
		expect(stats.overall.mergedPrs).toBe(2);
		expect(stats.overall.totalLoc).toBe(2000);
		expect(stats.overall.avgLocPerPr).toBe(1000);
		expect(stats.overall.totalTokens).toBe(50_000_000);
		expect(stats.overall.agyTokens).toBe(20_000_000);
		expect(stats.overall.agyTokenShare).toBeCloseTo(0.4, 6);
		expect(stats.overall.prsPer100MTokens).toBeCloseTo(4.0, 6);
		expect(stats.overall.tokensPerPr).toBeCloseTo(25_000_000, 1);
		expect(stats.overall.totalCostPerPr).toBeCloseTo(10.0, 6);
		// Direct Anthropic ($7.50 + $3 + $1) + Bedrock Claude ($2.50) = $14 -> $7.00/PR
		expect(stats.overall.claudeCost).toBeCloseTo(14.0, 6);
		expect(stats.overall.claudeCostPerPr).toBeCloseTo(7.0, 6);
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
		expect(byId.main.tokens).toBe(20_000_000);
		expect(byId.wait_polling.tokens).toBe(8_000_000);
		expect(byId.wait_polling.requests).toBe(1);
		expect(byId.silent_bg.tokens).toBe(2_000_000);

		expect(stats.byRepo).toHaveLength(2);
		expect(resolveFactoryRepos(db, "")).toEqual(["gitmoot/gitmoot", "jerryfane/oh-my-pi"]);
	});

	it("paginates >200 PRs on initial backfill and stops incrementally on subsequent sync", async () => {
		const db = await initDb();
		const now = Date.now();
		const cursorsSeen: Array<string | null> = [];

		// 3 pages totaling 250 PRs (100 + 100 + 50), sorted newest-updated first
		const mkPage = (startNum: number, count: number, baseMs: number) =>
			Array.from({ length: count }, (_, idx) => {
				const num = startNum - idx;
				const ts = baseMs - idx * 60_000;
				return {
					repo: "jerryfane/oh-my-pi",
					number: num,
					title: `PR #${num}`,
					mergedAt: ts,
					updatedAt: ts,
					additions: 10,
					deletions: 5,
				};
			});

		const fetcher: FactoryPrPageFetcher = async (_repo, cursor) => {
			cursorsSeen.push(cursor);
			if (cursor === null) {
				return { prs: mkPage(250, 100, now - 60_000), nextCursor: "p2" };
			}
			if (cursor === "p2") {
				return { prs: mkPage(150, 100, now - 200 * 60_000), nextCursor: "p3" };
			}
			return { prs: mkPage(50, 50, now - 400 * 60_000), nextCursor: null };
		};

		const firstStatus = await syncFactoryPrs({ repos: ["jerryfane/oh-my-pi"], pageFetcher: fetcher });
		expect(firstStatus.syncing).toBe(false);
		expect(firstStatus.prCount).toBe(250);
		expect(firstStatus.syncedRepoCount).toBe(1);
		expect(firstStatus.lastSyncedAt).not.toBeNull();
		expect(cursorsSeen).toEqual([null, "p2", "p3"]);

		// Second sync should stop after page 1 because oldest updatedAt on page 1 is older than lastSyncedAt - 10m
		cursorsSeen.length = 0;
		const secondStatus = await syncFactoryPrs({ repos: ["jerryfane/oh-my-pi"], pageFetcher: fetcher });
		expect(secondStatus.syncing).toBe(false);
		expect(secondStatus.prCount).toBe(250);
		expect(cursorsSeen).toEqual([null]);
		expect(db.prepare("SELECT backfilled FROM factory_pr_repos WHERE repo = 'jerryfane/oh-my-pi'").get()).toEqual({
			backfilled: 1,
		});
	});

	it("reports syncing=true on startFactoryPrSync and syncing=false on completion, plus accurate partial-sync errors", async () => {
		const prevRepos = process.env.OMP_STATS_FACTORY_REPOS;
		process.env.OMP_STATS_FACTORY_REPOS = "owner/good,owner/bad";
		try {
			await initDb();
			let releaseGood!: () => void;
			const gate = new Promise<void>(resolve => {
				releaseGood = resolve;
			});

			const fetcher: FactoryPrPageFetcher = async repo => {
				if (repo === "owner/bad") {
					throw new Error("API rate limit exceeded");
				}
				await gate;
				return {
					prs: [
						{
							repo,
							number: 1,
							title: "Good PR",
							mergedAt: Date.now() - 1000,
							additions: 50,
							deletions: 10,
						},
					],
					nextCursor: null,
				};
			};

			const started = await startFactoryPrSync({ pageFetcher: fetcher });
			expect(started.syncing).toBe(true);
			expect(started.repos).toEqual(["owner/good", "owner/bad"]);

			releaseGood();
			const finished = await syncFactoryPrs({ pageFetcher: fetcher });
			expect(finished.syncing).toBe(false);
			expect(finished.syncedRepoCount).toBe(1);
			// Partial failure must NOT claim full freshness
			expect(finished.lastSyncedAt).toBeNull();
			expect(finished.errors).toHaveLength(1);
			expect(finished.errors[0]).toContain("owner/bad");
			expect(finished.errors[0]).toContain("rate limit");

			// Subsequent clean retry clears the error and sets lastSyncedAt
			const recovered = await syncFactoryPrs({
				pageFetcher: async repo => ({
					prs: [
						{
							repo,
							number: 2,
							title: "Recovered PR",
							mergedAt: Date.now() - 500,
							additions: 20,
							deletions: 5,
						},
					],
					nextCursor: null,
				}),
			});
			expect(recovered.syncing).toBe(false);
			expect(recovered.syncedRepoCount).toBe(2);
			expect(recovered.lastSyncedAt).not.toBeNull();
			expect(recovered.errors).toEqual([]);
		} finally {
			stopFactoryPrAutoSync();
			if (prevRepos === undefined) delete process.env.OMP_STATS_FACTORY_REPOS;
			else process.env.OMP_STATS_FACTORY_REPOS = prevRepos;
		}
	});

	it("keeps GET /api/stats/efficiency strictly read-only and guards POST /api/efficiency/sync", async () => {
		const prevRepos = process.env.OMP_STATS_FACTORY_REPOS;
		process.env.OMP_STATS_FACTORY_REPOS = "nonexistent-owner/nonexistent-repo";
		try {
			const res = await handleApi(new Request("http://127.0.0.1:3847/api/stats/efficiency?range=7d"));
			expect(res.status).toBe(200);
			const body = (await res.json()) as {
				overall: { mergedPrs: number };
				buckets: unknown[];
				sync: { syncing: boolean; lastSyncedAt: number | null; repos: string[] };
			};
			expect(body.overall.mergedPrs).toBe(0);
			expect(body.buckets).toHaveLength(4);
			// GET must NEVER launch a background PR sync
			expect(body.sync.syncing).toBe(false);
			expect(body.sync.lastSyncedAt).toBeNull();
			expect(body.sync.repos).toEqual(["nonexistent-owner/nonexistent-repo"]);

			const unauthSync = await handleApi(
				new Request("http://127.0.0.1:3847/api/efficiency/sync", { method: "POST" }),
			);
			expect(unauthSync.status).toBe(403);
		} finally {
			if (prevRepos === undefined) delete process.env.OMP_STATS_FACTORY_REPOS;
			else process.env.OMP_STATS_FACTORY_REPOS = prevRepos;
		}
	});

	it("builds UTC day chart axes aligned strictly to YYYY-MM-DD UTC regardless of local timezone", () => {
		const fixedNow = Date.parse("2026-11-29T18:30:00Z"); // Already 2026-11-30 in Asia/Tokyo (+09:00)
		const series = buildUtcEfficiencySeries(
			"3d",
			[
				{
					date: "2026-11-28",
					mergedPrs: 4,
					loc: 1200,
					totalTokens: 100_000_000,
					claudeTokens: 40_000_000,
					agyTokens: 60_000_000,
					totalCost: 20,
					claudeCost: 12,
					prsPer100MTokens: 4.0,
					tokensPerPr: 25_000_000,
					totalCostPerPr: 5.0,
					claudeCostPerPr: 3.0,
					klocPer100MTokens: 1.2,
				},
				{
					date: "2026-11-29",
					mergedPrs: 6,
					loc: 2400,
					totalTokens: 100_000_000,
					claudeTokens: 30_000_000,
					agyTokens: 70_000_000,
					totalCost: 18,
					claudeCost: 9,
					prsPer100MTokens: 6.0,
					tokensPerPr: 16_666_667,
					totalCostPerPr: 3.0,
					claudeCostPerPr: 1.5,
					klocPer100MTokens: 2.4,
				},
			],
			fixedNow,
		);

		expect(series.days.map(d => d.date)).toEqual(["2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29"]);
		expect(series.prsPer100M).toEqual([0, 0, 4.0, 6.0]);
		expect(series.claudeCostPerPr).toEqual([0, 0, 3.0, 1.5]);
	});
});
