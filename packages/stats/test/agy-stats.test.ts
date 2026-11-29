import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	getDashboardStats,
	getProviderDashboardStats,
	getRequestDetails,
	getToolDashboardStats,
	syncAllSessions,
} from "@oh-my-pi/omp-stats/aggregator";
import { resetAgySummaryCache, resolveAgyConversationMeta } from "@oh-my-pi/omp-stats/agy-parser";
import { closeDb, getRecentRequests, initDb } from "@oh-my-pi/omp-stats/db";
import { StatsLive } from "@oh-my-pi/omp-stats/live";
import type { LiveStatus } from "@oh-my-pi/omp-stats/shared-types";
import { getSessionsDir, getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

const AGY_CLI_API = "agy-cli";
const AGY_CLI_PROVIDER = "agy-cli";
const STATS_AGY_DATA_DIR_ENV = "OMP_STATS_AGY_DATA_DIR";

const isolation = installStatsTestIsolation("@pi-stats-agy-");

function agyDataDir(): string {
	const dir = isolation.current()?.join("agy-data");
	if (!dir) throw new Error("missing isolated temp dir");
	return dir;
}

async function createAgySummaryDb(
	rows: Array<{
		conversationId: string;
		workspaceUris: string;
		nestingDepth?: number;
		parentConversationId?: string;
	}>,
): Promise<string> {
	const root = agyDataDir();
	await fs.mkdir(root, { recursive: true });
	const dbPath = path.join(root, "conversation_summaries.db");
	const db = new Database(dbPath);
	try {
		db.run(`
			CREATE TABLE IF NOT EXISTS conversation_summaries (
				conversation_id TEXT PRIMARY KEY,
				workspace_uris TEXT NOT NULL DEFAULT '[]',
				nesting_depth INTEGER NOT NULL DEFAULT 0,
				parent_conversation_id TEXT NOT NULL DEFAULT ''
			)
		`);
		const insert = db.query(`
			INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, nesting_depth, parent_conversation_id)
			VALUES (?, ?, ?, ?)
		`);
		for (const row of rows) {
			insert.run(row.conversationId, row.workspaceUris, row.nestingDepth ?? 0, row.parentConversationId ?? "");
		}
	} finally {
		db.close();
	}
	return dbPath;
}

async function writeAgyTranscript(conversationId: string, entries: Array<Record<string, unknown>>): Promise<string> {
	const transcriptPath = path.join(
		agyDataDir(),
		"brain",
		conversationId,
		".system_generated",
		"logs",
		"transcript.jsonl",
	);
	await fs.mkdir(path.dirname(transcriptPath), { recursive: true });
	await Bun.write(transcriptPath, `${entries.map(e => JSON.stringify(e)).join("\n")}\n`);
	return transcriptPath;
}

function nextSync(live: StatsLive): Promise<LiveStatus> {
	const before = live.status().sync.lastSyncedAt;
	const { promise, resolve } = Promise.withResolvers<LiveStatus>();
	const unsubscribe = live.subscribe(status => {
		if (status.sync.phase === "idle" && status.sync.lastSyncedAt !== before) {
			unsubscribe();
			resolve(status);
		}
	});
	return promise;
}

describe("agy transcript ingestion", () => {
	it("ingests standalone agy sessions, nested agy subagents, and OMP-delegated subagents with folder and unpriced cost attribution", async () => {
		const now = new Date();
		const ts1 = new Date(now.getTime() - 60_000).toISOString();
		const ts2 = new Date(now.getTime() - 50_000).toISOString();
		const ts3 = new Date(now.getTime() - 40_000).toISOString();
		const ts4 = new Date(now.getTime() - 30_000).toISOString();

		await createAgySummaryDb([
			{ conversationId: "conv-standalone", workspaceUris: JSON.stringify(["file:///root/my-app"]) },
			{
				conversationId: "conv-nested",
				workspaceUris: JSON.stringify(["file:///root/my-app"]),
				nestingDepth: 1,
				parentConversationId: "conv-standalone",
			},
			{ conversationId: "conv-omp-delegated", workspaceUris: JSON.stringify(["file:///root/efm-enyo-intern"]) },
			{ conversationId: "conv-omp-spilled", workspaceUris: JSON.stringify(["file:///root/nuli"]) },
		]);

		await writeAgyTranscript("conv-standalone", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts1,
				content: "<USER_REQUEST>\nCheck the server status please\n</USER_REQUEST>",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts2,
				model: "gemini-4-neon-high",
				input_tokens: 1000,
				cache_read_tokens: 5000,
				output_tokens: 200,
				content: "Checking server status now.",
				tool_calls: [{ name: "run_command", args: { CommandLine: "uptime" } }],
			},
			{
				step_index: 2,
				source: "SYSTEM",
				type: "CHECKPOINT",
				status: "DONE",
				created_at: ts2,
				input_tokens: 9999,
				output_tokens: 999,
				content: "# Resuming from a compaction",
			},
		]);

		await writeAgyTranscript("conv-nested", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts2,
				content: "Research the codebase",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts3,
				model: "gemini-4-neon-medium",
				input_tokens: 400,
				cache_read_tokens: 100,
				output_tokens: 50,
			},
		]);

		await writeAgyTranscript("conv-omp-delegated", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts3,
				content:
					'<USER_REQUEST>\nYou are executing a delegated "task" subagent task inside a larger workflow.\n</USER_REQUEST>',
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts4,
				model: "gemini-4-neon-medium",
				input_tokens: 800,
				cache_read_tokens: 2000,
				output_tokens: 150,
				tool_calls: [
					{ name: "read_file", args: { Path: "/root/efm-enyo-intern/README.md" } },
					{ name: "run_command", args: { CommandLine: "bun test" } },
				],
			},
		]);

		await writeAgyTranscript("conv-omp-spilled", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: ts3,
				content:
					"Read the complete task instructions from /tmp/Worker.agy-prompt-0-12345.txt and execute them thoroughly.",
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts4,
				model: "gemini-4-neon-low",
				input_tokens: 300,
				cache_read_tokens: 0,
				output_tokens: 60,
			},
		]);

		await syncAllSessions({ workers: 1 });

		const dashboard = await getDashboardStats("24h");
		expect(dashboard.overall.totalRequests).toBe(4);
		expect(dashboard.overall.totalInputTokens).toBe(2500);
		expect(dashboard.overall.totalOutputTokens).toBe(460);
		expect(dashboard.overall.totalCacheReadTokens).toBe(7100);
		// Priced from bundled Google/OpenRouter Gemini 4 Neon peer card ($3/M in, $15/M out, $0.15/M cacheRead).
		expect(dashboard.overall.totalCost).toBeCloseTo(2500 * 3e-6 + 460 * 15e-6 + 7100 * 0.15e-6, 9);
		expect(dashboard.overall.unpricedRequests).toBe(0);

		const byAgentType = new Map(dashboard.byAgentType.map(a => [a.agentType, a]));
		expect(byAgentType.get("main")?.totalRequests).toBe(1);
		expect(byAgentType.get("subagent")?.totalRequests).toBe(3);

		const folders = new Map(dashboard.byFolder.map(f => [f.folder, f]));
		expect(folders.get("/root/my-app")?.totalRequests).toBe(2);
		expect(folders.get("/root/efm-enyo-intern")?.totalRequests).toBe(1);
		expect(folders.get("/root/nuli")?.totalRequests).toBe(1);

		const providers = await getProviderDashboardStats("24h");
		expect(providers.providers.map(p => p.provider)).toEqual([AGY_CLI_PROVIDER]);

		const tools = await getToolDashboardStats("24h");
		const toolCounts = new Map(tools.byTool.map(t => [t.tool, t.calls]));
		expect(toolCounts.get("run_command")).toBe(2);
		expect(toolCounts.get("read_file")).toBe(1);

		// Request details modal resolves the synthetic agy entry back to the PLANNER_RESPONSE payload.
		const recent = getRecentRequests(10);
		const standaloneReq = recent.find(r => r.model === "gemini-4-neon-high");
		expect(standaloneReq?.api).toBe(AGY_CLI_API);
		expect(standaloneReq?.costUnpriced).toBe(false);
		expect(standaloneReq?.usage.cost.total).toBeCloseTo(1000 * 3e-6 + 200 * 15e-6 + 5000 * 0.15e-6, 9);
		const details = await getRequestDetails(standaloneReq!.id!);
		expect(details).not.toBeNull();
		expect(JSON.stringify(details?.output)).toContain("Checking server status now.");
	});

	it("never double-counts OMP child agy-cli mirror transcripts when brain ingestion is active, and falls back when disabled", async () => {
		const nowIso = new Date().toISOString();
		const sessionDir = path.join(getSessionsDir(), "--root--efm-enyo-intern--", "1700000000000_parent");
		await fs.mkdir(sessionDir, { recursive: true });
		const childPath = path.join(sessionDir, "WorkerAgy.jsonl");
		const childEntries = [
			{ type: "session", version: 3, id: "child-1", timestamp: nowIso, cwd: "/root/efm-enyo-intern" },
			{
				type: "model_change",
				id: "agy-1",
				parentId: null,
				timestamp: nowIso,
				model: "agy-cli/gemini-4-neon-medium",
			},
			{
				type: "custom",
				id: "agy-s1",
				parentId: "agy-1",
				timestamp: nowIso,
				customType: "agy_session",
				data: { conversationId: "conv-dedupe" },
			},
			{
				type: "message",
				id: "agy-2",
				parentId: "agy-s1",
				timestamp: nowIso,
				message: {
					role: "assistant",
					content: [{ type: "toolCall", id: "agy-call-0-1", name: "read_file", arguments: { Path: "a.ts" } }],
					api: AGY_CLI_API,
					provider: AGY_CLI_PROVIDER,
					model: "gemini-4-neon-medium",
					stopReason: "toolUse",
					timestamp: Date.now(),
					usage: {
						input: 500,
						output: 40,
						cacheRead: 1000,
						cacheWrite: 0,
						totalTokens: 1540,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				},
			},
		];
		await Bun.write(childPath, `${childEntries.map(e => JSON.stringify(e)).join("\n")}\n`);

		await createAgySummaryDb([
			{ conversationId: "conv-dedupe", workspaceUris: JSON.stringify(["file:///root/efm-enyo-intern"]) },
		]);
		await writeAgyTranscript("conv-dedupe", [
			{
				step_index: 0,
				source: "USER",
				type: "USER_INPUT",
				status: "DONE",
				created_at: nowIso,
				content: 'You are executing a delegated "task" subagent task inside a larger workflow.',
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: nowIso,
				model: "gemini-4-neon-medium",
				input_tokens: 500,
				cache_read_tokens: 1000,
				output_tokens: 40,
				tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }],
			},
		]);

		// With brain ingestion active (default), only the canonical brain/ transcript is counted — zero duplication!
		await syncAllSessions({ workers: 1 });
		const activeDashboard = await getDashboardStats("24h");
		expect(activeDashboard.overall.totalRequests).toBe(1);
		expect(activeDashboard.overall.totalInputTokens).toBe(500);
		const activeTools = await getToolDashboardStats("24h");
		expect(activeTools.byTool.find(t => t.tool === "read_file")?.calls).toBe(1);

		// When brain ingestion is explicitly disabled (`OMP_STATS_AGY_DATA_DIR=""`), the OMP child mirror is ingested cleanly.
		const prev = process.env[STATS_AGY_DATA_DIR_ENV];
		process.env[STATS_AGY_DATA_DIR_ENV] = "";
		try {
			await fs.rm(path.join(agyDataDir(), "brain"), { recursive: true, force: true });
			// Force fresh parse of childPath on a clean file name to verify fallback ingestion path directly.
			const fallbackChild = path.join(sessionDir, "WorkerFallback.jsonl");
			await Bun.write(fallbackChild, `${childEntries.map(e => JSON.stringify(e)).join("\n")}\n`);
			await syncAllSessions({ files: [fallbackChild], workers: 1 });
			const recent = getRecentRequests(10);
			expect(recent.some(r => r.sessionFile === fallbackChild && r.provider === AGY_CLI_PROVIDER)).toBe(true);
		} finally {
			if (prev === undefined) delete process.env[STATS_AGY_DATA_DIR_ENV];
			else process.env[STATS_AGY_DATA_DIR_ENV] = prev;
		}
	});

	it("tails appended agy turns incrementally without consuming partial lines and rebuilds folder when summary DB appears", async () => {
		const ts1 = new Date(Date.now() - 20_000).toISOString();
		const ts2 = new Date(Date.now() - 10_000).toISOString();
		const transcriptPath = await writeAgyTranscript("conv-inc", [
			{ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: ts1, content: "hello" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts1,
				model: "gemini-4-neon-high",
				input_tokens: 100,
				cache_read_tokens: 0,
				output_tokens: 25,
			},
		]);

		// Append an incomplete JSON line (no trailing newline) simulating a live write in progress.
		const secondTurn = JSON.stringify({
			step_index: 2,
			source: "MODEL",
			type: "PLANNER_RESPONSE",
			status: "DONE",
			created_at: ts2,
			model: "gemini-4-neon-high",
			input_tokens: 200,
			cache_read_tokens: 50,
			output_tokens: 40,
		});
		const half = Math.floor(secondTurn.length / 2);
		await fs.appendFile(transcriptPath, secondTurn.slice(0, half));

		// First sync (before conversation_summaries.db exists) records turn 1 with fallback folder "agy".
		await syncAllSessions({ workers: 1 });
		let dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["agy"]);

		// Complete the second line AND populate conversation_summaries.db -> rebuilds folder and adds turn 2.
		await fs.appendFile(transcriptPath, `${secondTurn.slice(half)}\n`);
		await createAgySummaryDb([
			{ conversationId: "conv-inc", workspaceUris: JSON.stringify(["file:///root/resolved-project"]) },
		]);

		await syncAllSessions({ workers: 1 });
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(2);
		expect(dash.overall.totalInputTokens).toBe(300);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["/root/resolved-project"]);
	});

	it("watches agy brain directory in StatsLive and syncs newly written transcripts", async () => {
		await fs.mkdir(path.join(agyDataDir(), "brain"), { recursive: true });
		await createAgySummaryDb([
			{ conversationId: "conv-live", workspaceUris: JSON.stringify(["file:///root/live-proj"]) },
		]);

		const live = new StatsLive();
		try {
			const initial = nextSync(live);
			live.start();
			await initial;

			const targeted = nextSync(live);
			await writeAgyTranscript("conv-live", [
				{
					step_index: 1,
					source: "MODEL",
					type: "PLANNER_RESPONSE",
					status: "DONE",
					created_at: new Date().toISOString(),
					model: "gemini-4-neon-high",
					input_tokens: 777,
					cache_read_tokens: 0,
					output_tokens: 33,
				},
			]);
			await targeted;

			await initDb();
			const recent = getRecentRequests(10);
			expect(recent.map(r => [r.provider, r.model, r.folder, r.usage.input])).toEqual([
				[AGY_CLI_PROVIDER, "gemini-4-neon-high", "/root/live-proj", 777],
			]);
		} finally {
			live.stop();
		}
	}, 20_000);

	it("does not leak host ~/.gemini/antigravity-cli transcripts into isolated OMP profiles when agy env overrides are unset", async () => {
		const prevStatsAgy = process.env[STATS_AGY_DATA_DIR_ENV];
		const prevAgyApp = process.env.AGY_APP_DATA_DIR;
		delete process.env[STATS_AGY_DATA_DIR_ENV];
		delete process.env.AGY_APP_DATA_DIR;
		try {
			const { getAgyAppDataDir } = await import("@oh-my-pi/omp-stats/agy-parser");
			// Isolated test profile (via installStatsTestIsolation) must not auto-discover host ~/.gemini/antigravity-cli.
			expect(getAgyAppDataDir()).toBeNull();

			// Syncing an isolated profile with one OMP fixture must count only that fixture.
			const nowIso = new Date().toISOString();
			const fixturePath = path.join(getSessionsDir(), "--tmp--", "isolated-smoke.jsonl");
			await fs.mkdir(path.dirname(fixturePath), { recursive: true });
			await Bun.write(
				fixturePath,
				`${JSON.stringify({ type: "session", version: 3, id: "iso-1", timestamp: nowIso, cwd: "/tmp" })}\n${JSON.stringify(
					{
						type: "model_usage",
						id: "iso-m1",
						parentId: null,
						timestamp: nowIso,
						purpose: "title",
						api: "openai-responses",
						provider: "openai",
						model: "gpt-5",
						stopReason: "stop",
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				)}\n`,
			);
			await syncAllSessions({ workers: 1 });
			const dash = await getDashboardStats("24h");
			expect(dash.overall.totalRequests).toBe(1);
		} finally {
			if (prevStatsAgy === undefined) delete process.env[STATS_AGY_DATA_DIR_ENV];
			else process.env[STATS_AGY_DATA_DIR_ENV] = prevStatsAgy;
			if (prevAgyApp === undefined) delete process.env.AGY_APP_DATA_DIR;
			else process.env.AGY_APP_DATA_DIR = prevAgyApp;
		}
	});

	it("prices known agy-cli peer models via bundled catalog, keeps unknown models unpriced, and backfills existing zero-cost rows", async () => {
		const ts = new Date(Date.now() - 5_000).toISOString();
		await writeAgyTranscript("conv-pricing", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "gemini-4-neon-high",
				input_tokens: 1_000_000,
				cache_read_tokens: 1_000_000,
				output_tokens: 100_000,
			},
			{
				step_index: 2,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "claude-opus-5-5-medium",
				input_tokens: 500_000,
				cache_read_tokens: 0,
				output_tokens: 50_000,
			},
			{
				step_index: 3,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "unknown-future-model-high",
				input_tokens: 10_000,
				cache_read_tokens: 0,
				output_tokens: 1_000,
			},
		]);

		await syncAllSessions({ workers: 1 });
		const dash = await getDashboardStats("24h");
		const byModel = new Map(dash.byModel.map(m => [m.model, m]));

		// Gemini 4 Neon: $3/M in + $0.15/M cacheRead + $15/M out => $3 + $0.15 + $1.50 = $4.65
		// Prompt savings ratio: ($6.00 uncached - $3.15 cached) / $6.00 = 0.475 (47.5%)
		expect(byModel.get("gemini-4-neon-high")?.totalCost).toBeCloseTo(4.65, 6);
		expect(byModel.get("gemini-4-neon-high")?.unpricedRequests).toBe(0);
		expect(byModel.get("gemini-4-neon-high")?.cacheSavings).toBeCloseTo(0.475, 6);

		// Claude Opus 5.5: $4/M in * 0.5 + $20/M out * 0.05 => $2 + $1 = $3.00
		expect(byModel.get("claude-opus-5-5-medium")?.totalCost).toBeCloseTo(3.0, 6);
		expect(byModel.get("claude-opus-5-5-medium")?.unpricedRequests).toBe(0);

		// Unknown model stays unpriced subscription usage rather than $0 free.
		expect(byModel.get("unknown-future-model-high")?.totalCost).toBe(0);
		expect(byModel.get("unknown-future-model-high")?.unpricedRequests).toBe(1);

		// Simulate pre-PR32 DB rows (zero cost, cost_unpriced=1, backfill key absent) and verify initDb backfills them.
		const { closeDb } = await import("@oh-my-pi/omp-stats/db");
		const { getStatsDbPath } = await import("@oh-my-pi/pi-utils");
		closeDb();
		const raw = new Database(getStatsDbPath());
		raw.run(
			"UPDATE messages SET cost_input = 0, cost_output = 0, cost_cache_read = 0, cost_cache_write = 0, cost_total = 0, cost_no_cache_input = 0, cost_unpriced = 1 WHERE provider = 'agy-cli'",
		);
		raw.run("DELETE FROM meta WHERE key = 'agy_cli_catalog_cost_v1'");
		raw.close();

		await initDb();
		const afterBackfill = await getDashboardStats("24h");
		const backfilledNeon = afterBackfill.byModel.find(m => m.model === "gemini-4-neon-high");
		expect(backfilledNeon?.totalCost).toBeCloseTo(4.65, 6);
		expect(backfilledNeon?.unpricedRequests).toBe(0);
		expect(backfilledNeon?.cacheSavings).toBeCloseTo(0.475, 6);
	});

	it("retains OMP mirror usage when canonical data is absent or unusable and reconciles previously-ingested mirror duplicates when canonical arrives", async () => {
		const nowIso = new Date().toISOString();
		const sessionDir = path.join(getSessionsDir(), "--root--proj--", "1700000000001_parent");
		await fs.mkdir(sessionDir, { recursive: true });

		const baseTs = Date.now() - 5_000;
		const makeMirrorEntries = (cid: string, input: number, toolName: string, tsOffsetMs: number) => {
			const entryTs = baseTs + tsOffsetMs;
			const entryIso = new Date(entryTs).toISOString();
			return [
				{ type: "session", version: 3, id: `mirror-${cid}`, timestamp: entryIso, cwd: "/root/proj" },
				{
					type: "model_change",
					id: `${cid}-1`,
					parentId: null,
					timestamp: entryIso,
					model: "agy-cli/gemini-4-neon-medium",
				},
				{
					type: "custom",
					id: `${cid}-2`,
					parentId: `${cid}-1`,
					timestamp: entryIso,
					customType: "agy_session",
					data: { conversationId: cid },
				},
				{
					type: "message",
					id: `${cid}-3`,
					parentId: `${cid}-2`,
					timestamp: entryIso,
					message: {
						role: "assistant",
						content: [{ type: "toolCall", id: `call-${cid}`, name: toolName, arguments: { Path: "a.ts" } }],
						api: AGY_CLI_API,
						provider: AGY_CLI_PROVIDER,
						model: "gemini-4-neon-medium",
						stopReason: "toolUse",
						timestamp: entryTs,
						usage: {
							input,
							output: 30,
							cacheRead: 100,
							cacheWrite: 0,
							totalTokens: input + 130,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				},
			];
		};

		// 1. Configured agy root: mirror with missing canonical file AND mirror whose canonical file only
		// contains an ineligible ACTIVE snapshot must both retain their mirror usage and tool calls.
		const missingMirror = path.join(sessionDir, "WorkerMissing.jsonl");
		await Bun.write(
			missingMirror,
			`${makeMirrorEntries("conv-missing", 300, "read_file", 100)
				.map(e => JSON.stringify(e))
				.join("\n")}\n`,
		);

		const unusableMirror = path.join(sessionDir, "WorkerUnusable.jsonl");
		await Bun.write(
			unusableMirror,
			`${makeMirrorEntries("conv-unusable", 250, "grep", 200)
				.map(e => JSON.stringify(e))
				.join("\n")}\n`,
		);
		await writeAgyTranscript("conv-unusable", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "ACTIVE",
				created_at: nowIso,
				model: "gemini-4-neon-medium",
				input_tokens: 0,
				output_tokens: 0,
				cache_read_tokens: 0,
				content: "still streaming",
			},
		]);

		await syncAllSessions({ workers: 1 });
		let dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(2);
		expect(dash.overall.totalInputTokens).toBe(550);
		let tools = await getToolDashboardStats("24h");
		expect(tools.byTool.find(t => t.tool === "read_file")?.calls).toBe(1);
		expect(tools.byTool.find(t => t.tool === "grep")?.calls).toBe(1);

		// 2. Import a mirror while canonical ingestion is disabled, then re-enable canonical ingestion
		// with its canonical file present without modifying the mirror file -> mirror rows are removed,
		// leaving exactly one canonical row and zero duplicates.
		const reconcileMirror = path.join(sessionDir, "WorkerReconcile.jsonl");
		await Bun.write(
			reconcileMirror,
			`${makeMirrorEntries("conv-reconcile", 400, "run_command", 300)
				.map(e => JSON.stringify(e))
				.join("\n")}\n`,
		);

		const prev = process.env[STATS_AGY_DATA_DIR_ENV];
		process.env[STATS_AGY_DATA_DIR_ENV] = "";
		try {
			await syncAllSessions({ workers: 1 });
			const disabledRecent = getRecentRequests(20);
			expect(disabledRecent.filter(r => r.sessionFile === reconcileMirror)).toHaveLength(1);
		} finally {
			if (prev === undefined) delete process.env[STATS_AGY_DATA_DIR_ENV];
			else process.env[STATS_AGY_DATA_DIR_ENV] = prev;
		}

		const canonicalReconcilePath = await writeAgyTranscript("conv-reconcile", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: nowIso,
				model: "gemini-4-neon-medium",
				input_tokens: 400,
				cache_read_tokens: 100,
				output_tokens: 30,
				tool_calls: [{ name: "run_command", args: { CommandLine: "echo ok" } }],
			},
		]);

		await syncAllSessions({ workers: 1 });
		const afterReconcile = getRecentRequests(20);
		expect(afterReconcile.filter(r => r.sessionFile === reconcileMirror)).toHaveLength(0);
		expect(afterReconcile.filter(r => r.sessionFile === canonicalReconcilePath)).toHaveLength(1);
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(3);
		expect(dash.overall.totalInputTokens).toBe(950);
		tools = await getToolDashboardStats("24h");
		expect(tools.byTool.find(t => t.tool === "run_command")?.calls).toBe(1);

		// 3. Targeted watcher sync of a newly arriving canonical transcript also reconciles its prior mirror.
		const canonicalMissingPath = await writeAgyTranscript("conv-missing", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: nowIso,
				model: "gemini-4-neon-medium",
				input_tokens: 300,
				cache_read_tokens: 100,
				output_tokens: 30,
				tool_calls: [{ name: "read_file", args: { Path: "a.ts" } }],
			},
		]);
		await syncAllSessions({ files: [canonicalMissingPath], workers: 1 });
		const afterTargeted = getRecentRequests(20);
		expect(afterTargeted.filter(r => r.sessionFile === missingMirror)).toHaveLength(0);
		expect(afterTargeted.filter(r => r.sessionFile === canonicalMissingPath)).toHaveLength(1);
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(3);
		expect(dash.overall.totalInputTokens).toBe(950);
	});

	it("repairs folder and subagent attribution on unchanged completed transcripts after summary-only updates", async () => {
		const ts = new Date(Date.now() - 10_000).toISOString();
		await writeAgyTranscript("conv-summary-only", [
			{ step_index: 0, source: "USER", type: "USER_INPUT", status: "DONE", created_at: ts, content: "Inspect logs" },
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "gemini-4-neon-high",
				input_tokens: 200,
				cache_read_tokens: 50,
				output_tokens: 20,
			},
		]);

		// Initial sync before summary row exists records fallback folder "agy" and agentType "main".
		await syncAllSessions({ workers: 1 });
		let dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["agy"]);
		expect(dash.byAgentType.find(a => a.agentType === "main")?.totalRequests).toBe(1);
		expect(dash.byAgentType.find(a => a.agentType === "subagent")?.totalRequests ?? 0).toBe(0);

		// Add summary metadata without touching the completed transcript file at all.
		await createAgySummaryDb([
			{
				conversationId: "conv-summary-only",
				workspaceUris: JSON.stringify(["file:///correct"]),
				nestingDepth: 1,
				parentConversationId: "conv-parent",
			},
		]);

		await syncAllSessions({ workers: 1 });
		dash = await getDashboardStats("24h");
		expect(dash.overall.totalRequests).toBe(1);
		expect(dash.byFolder.map(f => f.folder)).toEqual(["/correct"]);
		expect(dash.byAgentType.find(a => a.agentType === "subagent")?.totalRequests).toBe(1);
		expect(dash.byAgentType.find(a => a.agentType === "main")?.totalRequests ?? 0).toBe(0);
	});

	it("coalesces locked summary DB lookups with a short timeout and negative backoff cache without stalling inline sync", async () => {
		const summaryDbPath = await createAgySummaryDb([
			{ conversationId: "conv-lock-1", workspaceUris: JSON.stringify(["file:///root/unlocked-proj"]) },
		]);
		resetAgySummaryCache();

		const locker = new Database(summaryDbPath);
		locker.run("BEGIN EXCLUSIVE");
		locker.run(
			"INSERT OR REPLACE INTO conversation_summaries (conversation_id, workspace_uris, nesting_depth, parent_conversation_id) VALUES ('conv-lock-hold', '[]', 0, '')",
		);
		try {
			const started = performance.now();
			const concurrent = await Promise.all([
				resolveAgyConversationMeta("conv-lock-1"),
				resolveAgyConversationMeta("conv-lock-2"),
				resolveAgyConversationMeta("conv-lock-3"),
			]);
			const followUp = await resolveAgyConversationMeta("conv-lock-4");
			const elapsedMs = performance.now() - started;

			for (const meta of [...concurrent, followUp]) {
				expect(meta).toEqual({ folder: "agy", isNestedSubagent: false });
			}
			// Must coalesce to a single short busy wait + negative cache backoff rather than 1s per lookup.
			expect(elapsedMs).toBeLessThan(500);
		} finally {
			locker.run("ROLLBACK");
			locker.close();
		}

		// Once unlocked and cache reset, real metadata loads normally.
		resetAgySummaryCache();
		const recovered = await resolveAgyConversationMeta("conv-lock-1");
		expect(recovered).toEqual({ folder: "/root/unlocked-proj", isNestedSubagent: false });
	});

	it("skips ACTIVE PLANNER_RESPONSE snapshots during request detail lookup and returns the ingested DONE record", async () => {
		const ts1 = new Date(Date.now() - 10_000).toISOString();
		const ts2 = new Date(Date.now() - 9_000).toISOString();
		await writeAgyTranscript("conv-active-done", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "ACTIVE",
				created_at: ts1,
				model: "gemini-4-neon-high",
				content: "partial",
				input_tokens: 0,
				output_tokens: 0,
				cache_read_tokens: 0,
			},
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts2,
				model: "gemini-4-neon-high",
				content: "final completed answer",
				input_tokens: 17,
				output_tokens: 9,
				cache_read_tokens: 4,
			},
		]);

		await syncAllSessions({ workers: 1 });
		const recent = getRecentRequests(10);
		const req = recent.find(r => r.entryId === "agy:conv-active-done:step:1");
		expect(req).toBeDefined();
		expect(req?.usage.input).toBe(17);

		const details = await getRequestDetails(req!.id!);
		expect(details).not.toBeNull();
		const output = details?.output as { content?: Array<{ type: string; text?: string }>; usage?: { input: number } };
		expect(output.content?.map(c => c.text).join("")).toBe("final completed answer");
		expect(output.usage?.input).toBe(17);
	});

	it("restores cache savings and clears cost_unpriced when a later catalog release reprices historical agy-cli rows", async () => {
		const ts = new Date(Date.now() - 5_000).toISOString();
		await writeAgyTranscript("conv-later-release", [
			{
				step_index: 1,
				source: "MODEL",
				type: "PLANNER_RESPONSE",
				status: "DONE",
				created_at: ts,
				model: "gemini-4-neon-high",
				input_tokens: 1_000_000,
				cache_read_tokens: 1_000_000,
				output_tokens: 100_000,
			},
		]);

		await syncAllSessions({ workers: 1 });
		closeDb();

		// Simulate a historical row from an earlier release that had already completed
		// `agy_cli_catalog_cost_v1` while this model was still unpriced (`cost_total = 0`,
		// `cost_no_cache_input = 0`, `cost_unpriced = 1`), then upgraded to a newer release.
		const raw = new Database(getStatsDbPath());
		raw.run(
			"UPDATE messages SET cost_input = 0, cost_output = 0, cost_cache_read = 0, cost_cache_write = 0, cost_total = 0, cost_no_cache_input = 0, cost_unpriced = 1 WHERE provider = 'agy-cli'",
		);
		raw.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('agy_cli_catalog_cost_v1', 'complete')");
		raw.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('catalog_cost_backfill', '0.0.1-previous')");
		raw.close();

		await initDb();
		const dash = await getDashboardStats("24h");
		const neon = dash.byModel.find(m => m.model === "gemini-4-neon-high");
		expect(neon?.totalCost).toBeCloseTo(4.65, 6);
		expect(neon?.unpricedRequests).toBe(0);
		expect(neon?.cacheSavings).toBeCloseTo(0.475, 6);

		const recent = getRecentRequests(5);
		expect(recent[0]?.costUnpriced).toBe(false);
	});
});
