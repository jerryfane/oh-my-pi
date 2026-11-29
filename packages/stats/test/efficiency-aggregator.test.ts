import { describe, expect, it } from "bun:test";
import { buildUtcEfficiencySeries } from "../src/client/routes/EfficiencyRoute";
import { closeDb, initDb } from "../src/db";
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

		// Insert one canonical PR + one pre-existing mixed-case older row with different additions/deletions
		// (80/0 older vs 10/70 newer -> must pick ONE complete row = 80 LOC, never MAX(80,10)+MAX(0,70)=150)
		// plus one second repo PR (900/300 = 1200 LOC).
		upsertFactoryPrs(
			db,
			[
				{
					repo: "JerryFane/Oh-My-Pi",
					number: 10,
					title: "PR 10 new",
					mergedAt: day1,
					additions: 10,
					deletions: 70,
				},
				{ repo: "gitmoot/gitmoot", number: 20, title: "PR 20", mergedAt: day1, additions: 900, deletions: 300 },
			],
			now,
		);
		db.prepare(
			"INSERT INTO factory_prs (repo, number, title, merged_at, merged_date, additions, deletions, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
		).run(
			"JerryFane/Oh-My-Pi",
			10,
			"PR 10 legacy",
			day1,
			new Date(day1).toISOString().slice(0, 10),
			80,
			0,
			now - 10_000,
		);

		const stats = computeEfficiencyDashboardStats(db, "24h");
		expect(stats.overall.mergedPrs).toBe(2);
		expect(stats.sync.prCount).toBe(2);
		expect(stats.overall.totalLoc).toBe(1280);
		expect(stats.overall.avgLocPerPr).toBe(640);
		expect(stats.overall.totalTokens).toBe(50_000_000);
		expect(stats.overall.agyTokens).toBe(20_000_000);
		expect(stats.overall.agyTokenShare).toBeCloseTo(0.4, 6);
		expect(stats.overall.prsPer100MTokens).toBeCloseTo(4.0, 6);
		expect(stats.overall.tokensPerPr).toBeCloseTo(25_000_000, 1);
		expect(stats.overall.totalCostPerPr).toBeCloseTo(10.0, 6);
		// Direct Anthropic ($7.50 + $3 + $1) + Bedrock Claude ($2.50) = $14 -> $7.00/PR
		expect(stats.overall.claudeCost).toBeCloseTo(14.0, 6);
		expect(stats.overall.claudeCostPerPr).toBeCloseTo(7.0, 6);
		expect(stats.overall.klocPer100MTokens).toBeCloseTo(2.56, 6);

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

		// Second sync should stop after page 1 because oldest updatedAt on page 1 is older than checkpoint - 10m
		cursorsSeen.length = 0;
		const secondStatus = await syncFactoryPrs({ repos: ["jerryfane/oh-my-pi"], pageFetcher: fetcher });
		expect(secondStatus.syncing).toBe(false);
		expect(secondStatus.prCount).toBe(250);
		expect(cursorsSeen).toEqual([null]);
		expect(db.prepare("SELECT backfilled FROM factory_pr_repos WHERE repo = 'jerryfane/oh-my-pi'").get()).toEqual({
			backfilled: 1,
		});

		// Transient failure must preserve valid checkpoint so retry stays incremental (1 page, not 3)
		const failed = await syncFactoryPrs({
			repos: ["jerryfane/oh-my-pi"],
			pageFetcher: async () => {
				throw new Error("transient 502");
			},
		});
		expect(failed.errors).toHaveLength(1);
		expect(failed.lastSyncedAt).toBeNull();

		cursorsSeen.length = 0;
		const retried = await syncFactoryPrs({ repos: ["jerryfane/oh-my-pi"], pageFetcher: fetcher });
		expect(retried.errors).toEqual([]);
		expect(retried.lastSyncedAt).not.toBeNull();
		expect(cursorsSeen).toEqual([null]);
	});

	it("exhausts >100 pages without silent truncation and captures coverage checkpoint before paging", async () => {
		let db = await initDb();
		const totalPages = 105;
		const baseTs = Date.now() - 1000;
		let pagesFetched = 0;

		const manyPageFetcher: FactoryPrPageFetcher = async (repo, cursor) => {
			pagesFetched++;
			const idx = cursor ? Number(cursor) : 1;
			return {
				prs: [
					{
						repo,
						number: totalPages - idx + 1,
						title: `PR #${totalPages - idx + 1}`,
						mergedAt: baseTs - idx * 60_000,
						updatedAt: baseTs - idx * 60_000,
						additions: 1,
						deletions: 1,
					},
				],
				nextCursor: idx < totalPages ? String(idx + 1) : null,
			};
		};

		const status = await syncFactoryPrs({ repos: ["owner/large"], pageFetcher: manyPageFetcher });
		expect(pagesFetched).toBe(105);
		expect(status.prCount).toBe(105);
		expect(status.syncedRepoCount).toBe(1);
		expect(status.lastSyncedAt).not.toBeNull();

		// Empty page with valid continuation cursor must continue to page 2 rather than stopping early.
		const emptyPageCursors: Array<string | null> = [];
		const emptyPageStatus = await syncFactoryPrs({
			repos: ["owner/empty-page"],
			pageFetcher: async (repo, cursor) => {
				emptyPageCursors.push(cursor);
				if (cursor === null) {
					return { prs: [], nextCursor: "page-2" };
				}
				return {
					prs: [
						{
							repo,
							number: 77,
							title: "PR on page 2 after empty page 1",
							mergedAt: baseTs,
							updatedAt: baseTs,
							additions: 12,
							deletions: 3,
						},
					],
					nextCursor: null,
				};
			},
		});
		expect(emptyPageCursors).toEqual([null, "page-2"]);
		expect(emptyPageStatus.prCount).toBe(1);
		expect(emptyPageStatus.syncedRepoCount).toBe(1);
		expect(emptyPageStatus.lastSyncedAt).not.toBeNull();

		// Reopening a persisted DB whose factory_pr_repos row was written by an earlier build
		// (checkpoint_at = last_synced_at = 12:30, backfilled = 1, without factory_pr_checkpoint_v1)
		// must invalidate that copied checkpoint once, withhold freshness, and run a full recovery backfill.
		const legacyTs = Date.parse("2026-11-29T12:30:00Z");
		db.prepare(
			"INSERT OR REPLACE INTO factory_pr_repos (repo, last_synced_at, checkpoint_at, last_error, backfilled) VALUES (?, ?, ?, NULL, 1)",
		).run("owner/legacy-upgrade", legacyTs, legacyTs);
		db.prepare("DELETE FROM meta WHERE key = 'factory_pr_checkpoint_v1'").run();
		closeDb();

		db = await initDb();
		const invalidatedRow = db
			.prepare("SELECT checkpoint_at, backfilled FROM factory_pr_repos WHERE repo = 'owner/legacy-upgrade'")
			.get() as { checkpoint_at: number | null; backfilled: number };
		expect(invalidatedRow).toEqual({ checkpoint_at: null, backfilled: 0 });

		const legacyCursors: Array<string | null> = [];
		const recoveredLegacy = await syncFactoryPrs({
			repos: ["owner/legacy-upgrade"],
			pageFetcher: async (repo, cursor) => {
				legacyCursors.push(cursor);
				if (cursor === null) {
					return {
						prs: [
							{
								repo,
								number: 2,
								title: "Merged at 12:19",
								mergedAt: Date.parse("2026-11-29T12:19:00Z"),
								updatedAt: Date.parse("2026-11-29T12:19:00Z"),
								additions: 4,
								deletions: 2,
							},
						],
						nextCursor: "p2",
					};
				}
				return {
					prs: [
						{
							repo,
							number: 1,
							title: "Missed 12:16 merge on page 2",
							mergedAt: Date.parse("2026-11-29T12:16:00Z"),
							updatedAt: Date.parse("2026-11-29T12:16:00Z"),
							additions: 8,
							deletions: 1,
						},
					],
					nextCursor: null,
				};
			},
		});
		expect(legacyCursors).toEqual([null, "p2"]);
		expect(recoveredLegacy.lastSyncedAt).not.toBeNull();
		expect(
			db.prepare("SELECT number FROM factory_prs WHERE repo = 'owner/legacy-upgrade' AND number = 1").get(),
		).toEqual({ number: 1 });

		// A subsequent reopen with factory_pr_checkpoint_v1 set must keep the new valid checkpoint intact.
		closeDb();
		db = await initDb();
		const preservedRow = db
			.prepare("SELECT checkpoint_at, backfilled FROM factory_pr_repos WHERE repo = 'owner/legacy-upgrade'")
			.get() as { checkpoint_at: number | null; backfilled: number };
		expect(preservedRow.checkpoint_at).not.toBeNull();
		expect(preservedRow.backfilled).toBe(1);

		// Verify checkpoint_at is captured BEFORE paging (so a long sync that finishes 15m later
		// does not skip PRs merged after page 1 was read).
		const realNow = Date.now;
		let fakeNow = Date.parse("2026-11-29T12:15:00Z");
		Date.now = () => fakeNow;
		try {
			await syncFactoryPrs({
				repos: ["owner/clock"],
				pageFetcher: async (repo, cursor) => {
					if (cursor === null) {
						return {
							prs: [
								{
									repo,
									number: 10,
									title: "Before sync",
									mergedAt: Date.parse("2026-11-29T12:14:00Z"),
									updatedAt: Date.parse("2026-11-29T12:14:00Z"),
									additions: 5,
									deletions: 5,
								},
							],
							nextCursor: "p2",
						};
					}
					// Simulate paging taking 15 minutes until 12:30Z
					fakeNow = Date.parse("2026-11-29T12:30:00Z");
					return {
						prs: [
							{
								repo,
								number: 9,
								title: "Older PR",
								mergedAt: Date.parse("2026-11-29T11:00:00Z"),
								updatedAt: Date.parse("2026-11-29T11:00:00Z"),
								additions: 5,
								deletions: 5,
							},
						],
						nextCursor: null,
					};
				},
			});

			const row = db
				.prepare("SELECT checkpoint_at, last_synced_at FROM factory_pr_repos WHERE repo = 'owner/clock'")
				.get() as { checkpoint_at: number; last_synced_at: number };
			expect(row.checkpoint_at).toBe(Date.parse("2026-11-29T12:15:00Z"));
			expect(row.last_synced_at).toBe(Date.parse("2026-11-29T12:30:00Z"));

			// Next incremental sync at 12:35Z: page 1 crosses 12:20Z (which would have stopped early
			// if cutoff used completion time 12:30Z - 10m), while PR #11 merged at 12:16Z sits on page 2.
			fakeNow = Date.parse("2026-11-29T12:35:00Z");
			const nextCursors: Array<string | null> = [];
			await syncFactoryPrs({
				repos: ["owner/clock"],
				pageFetcher: async (repo, cursor) => {
					nextCursors.push(cursor);
					if (cursor === null) {
						return {
							prs: [
								{
									repo,
									number: 12,
									title: "Merged at 12:19",
									mergedAt: Date.parse("2026-11-29T12:19:00Z"),
									updatedAt: Date.parse("2026-11-29T12:19:00Z"),
									additions: 5,
									deletions: 5,
								},
							],
							nextCursor: "p2",
						};
					}
					return {
						prs: [
							{
								repo,
								number: 11,
								title: "Merged at 12:16 during long sync",
								mergedAt: Date.parse("2026-11-29T12:16:00Z"),
								updatedAt: Date.parse("2026-11-29T12:16:00Z"),
								additions: 5,
								deletions: 5,
							},
							{
								repo,
								number: 9,
								title: "Older PR",
								mergedAt: Date.parse("2026-11-29T11:00:00Z"),
								updatedAt: Date.parse("2026-11-29T11:00:00Z"),
								additions: 5,
								deletions: 5,
							},
						],
						nextCursor: "p3",
					};
				},
			});
			expect(nextCursors).toEqual([null, "p2"]);
			const pr11 = db.prepare("SELECT number FROM factory_prs WHERE repo = 'owner/clock' AND number = 11").get();
			expect(pr11).toEqual({ number: 11 });
		} finally {
			Date.now = realNow;
		}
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

	it("aborts in-flight syncs immediately on signal abort without launching further pages or writing rows", async () => {
		const db = await initDb();
		const controller = new AbortController();
		let pagesCalled = 0;
		let markPage1Started!: () => void;
		const page1Started = new Promise<void>(resolve => {
			markPage1Started = resolve;
		});
		let releasePage1!: () => void;
		const page1Gate = new Promise<void>(resolve => {
			releasePage1 = resolve;
		});

		const syncPromise = syncFactoryPrs({
			repos: ["owner/abortable"],
			pageFetcher: async (repo, cursor) => {
				pagesCalled++;
				if (cursor === null) {
					markPage1Started();
					await page1Gate;
					return {
						prs: [
							{
								repo,
								number: 1,
								title: "Should not write after abort",
								mergedAt: Date.now() - 1000,
								additions: 10,
								deletions: 5,
							},
						],
						nextCursor: "p2",
					};
				}
				return { prs: [], nextCursor: null };
			},
			signal: controller.signal,
		});

		// Wait until page 1 is actually in flight, then abort and release page 1.
		await page1Started;
		controller.abort();
		releasePage1();
		const status = await syncPromise;
		expect(pagesCalled).toBe(1);
		expect(status.prCount).toBe(0);
		expect(status.errors).toEqual([]);
		expect(db.prepare("SELECT COUNT(*) as c FROM factory_prs").get()).toEqual({ c: 0 });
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
