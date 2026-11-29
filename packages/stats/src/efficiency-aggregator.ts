/**
 * Aggregates software-factory efficiency KPIs (`PRs / 100M tokens`,
 * `Tokens / PR`, `Total & Claude API-equivalent $ / PR`, `kLOC / 100M tokens`,
 * and an exact 100%-additive 4-bucket token/cost decomposition) by joining
 * merged GitHub pull requests cached in `factory_prs` against `messages` and
 * `tool_calls` in `stats.db`.
 */

import type { Database } from "bun:sqlite";
import { logger } from "@oh-my-pi/pi-utils";
import { getTimeRangeConfig } from "./aggregator";
import { AGY_CLI_PROVIDER } from "./agy-parser";
import { initDb } from "./db";
import type {
	EfficiencyBucketId,
	EfficiencyBucketRow,
	EfficiencyDailyPoint,
	EfficiencyDashboardStats,
	EfficiencyOverall,
	EfficiencyRepoRow,
	EfficiencySyncStatus,
} from "./shared-types";

const REPO_SLUG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?\/[A-Za-z0-9](?:[A-Za-z0-9_.-]*[A-Za-z0-9])?$/;
const META_LAST_SYNC_KEY = "factory_prs_last_sync";
const META_REPOS_KEY = "factory_prs_repos";
const AUTO_SYNC_TTL_MS = 15 * 60_000;
const GH_TIMEOUT_MS = 30_000;
const SYNC_CONCURRENCY = 4;
const DEFAULT_PR_LIMIT = 200;

const BUCKET_LABELS: Record<EfficiencyBucketId, string> = {
	subagent: "Subagents (Neon / agy-cli & others)",
	main: "Main-seat orchestration & context",
	wait_polling: "Wait / polling turns",
	silent_bg: "Silent background LLM calls",
};

const BUCKET_ORDER: readonly EfficiencyBucketId[] = ["subagent", "main", "wait_polling", "silent_bg"];

export interface FactoryPrInput {
	repo: string;
	number: number;
	title: string;
	mergedAt: number;
	additions: number;
	deletions: number;
	author?: string | null;
	url?: string | null;
}

interface SyncState {
	inFlight: Promise<EfficiencySyncStatus> | null;
	lastErrors: string[];
}

const syncState: SyncState = {
	inFlight: null,
	lastErrors: [],
};

/** Ensure the `factory_prs` table and index exist on `db`. */
export function ensureFactoryPrSchema(database: Database): void {
	database.exec(`
		CREATE TABLE IF NOT EXISTS factory_prs (
			repo TEXT NOT NULL,
			number INTEGER NOT NULL,
			title TEXT NOT NULL,
			merged_at INTEGER NOT NULL,
			merged_date TEXT NOT NULL,
			additions INTEGER NOT NULL DEFAULT 0,
			deletions INTEGER NOT NULL DEFAULT 0,
			author TEXT,
			url TEXT,
			synced_at INTEGER NOT NULL,
			PRIMARY KEY (repo, number)
		);
		CREATE INDEX IF NOT EXISTS idx_factory_prs_merged_at ON factory_prs(merged_at);
	`);
}

/** Parse and validate a comma-separated list of `owner/repo` slugs. */
export function parseFactoryRepoList(raw: string | undefined): string[] {
	if (!raw) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of raw.split(",")) {
		const trimmed = part.trim();
		if (!trimmed || trimmed.includes("..") || !REPO_SLUG_RE.test(trimmed) || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function utcDateKey(epochMs: number): string {
	return new Date(epochMs).toISOString().slice(0, 10);
}

function readMeta(database: Database, key: string): string | null {
	try {
		const row = database.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value?: string } | null;
		return typeof row?.value === "string" ? row.value : null;
	} catch {
		return null;
	}
}

function writeMeta(database: Database, key: string, value: string): void {
	database.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}

/** Resolve configured repositories from `OMP_STATS_FACTORY_REPOS` or cached `meta`. */
export function resolveFactoryRepos(database: Database, envValue = process.env.OMP_STATS_FACTORY_REPOS): string[] {
	const fromEnv = parseFactoryRepoList(envValue);
	if (fromEnv.length > 0) return fromEnv;

	const stored = readMeta(database, META_REPOS_KEY);
	if (stored) {
		try {
			const parsed = JSON.parse(stored);
			if (Array.isArray(parsed)) {
				return parseFactoryRepoList(parsed.filter((v): v is string => typeof v === "string").join(","));
			}
		} catch {
			// Ignore malformed cached list
		}
	}

	// Fallback: any repos already present in `factory_prs`
	const rows = database.prepare("SELECT DISTINCT repo FROM factory_prs ORDER BY repo").all() as Array<{
		repo: string;
	}>;
	return rows.map(r => r.repo).filter(r => REPO_SLUG_RE.test(r));
}

/** Upsert merged pull requests into `factory_prs`. */
export function upsertFactoryPrs(database: Database, prs: readonly FactoryPrInput[], syncedAt = Date.now()): number {
	ensureFactoryPrSchema(database);
	if (prs.length === 0) return 0;

	const stmt = database.prepare(`
		INSERT INTO factory_prs (repo, number, title, merged_at, merged_date, additions, deletions, author, url, synced_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(repo, number) DO UPDATE SET
			title = excluded.title,
			merged_at = excluded.merged_at,
			merged_date = excluded.merged_date,
			additions = excluded.additions,
			deletions = excluded.deletions,
			author = excluded.author,
			url = excluded.url,
			synced_at = excluded.synced_at
	`);

	let written = 0;
	const tx = database.transaction((items: readonly FactoryPrInput[]) => {
		for (const pr of items) {
			if (!REPO_SLUG_RE.test(pr.repo) || !Number.isFinite(pr.mergedAt) || pr.mergedAt <= 0) continue;
			stmt.run(
				pr.repo,
				pr.number,
				pr.title,
				Math.trunc(pr.mergedAt),
				utcDateKey(pr.mergedAt),
				Math.max(0, Math.trunc(pr.additions)),
				Math.max(0, Math.trunc(pr.deletions)),
				pr.author ?? null,
				pr.url ?? null,
				Math.trunc(syncedAt),
			);
			written++;
		}
	});
	tx(prs);
	return written;
}

export function getEfficiencySyncStatus(database: Database): EfficiencySyncStatus {
	ensureFactoryPrSchema(database);
	const lastRaw = readMeta(database, META_LAST_SYNC_KEY);
	const lastParsed = lastRaw ? Number.parseInt(lastRaw, 10) : Number.NaN;
	const lastSyncedAt = Number.isFinite(lastParsed) && lastParsed > 0 ? lastParsed : null;
	const countRow = database.prepare("SELECT COUNT(*) as c FROM factory_prs").get() as { c: number } | null;
	return {
		syncing: syncState.inFlight !== null,
		lastSyncedAt,
		repos: resolveFactoryRepos(database),
		prCount: countRow?.c ?? 0,
		errors: [...syncState.lastErrors],
	};
}

interface GhPrRecord {
	number?: number;
	title?: string;
	mergedAt?: string;
	additions?: number;
	deletions?: number;
	author?: { login?: string } | null;
	url?: string;
}

async function fetchMergedPrsForRepo(repo: string, limit = DEFAULT_PR_LIMIT): Promise<FactoryPrInput[]> {
	const proc = Bun.spawn(
		[
			"gh",
			"pr",
			"list",
			"--repo",
			repo,
			"--state",
			"merged",
			"--limit",
			String(limit),
			"--json",
			"number,title,mergedAt,additions,deletions,author,url",
		],
		{
			stdout: "pipe",
			stderr: "pipe",
		},
	);

	const timer = setTimeout(() => {
		try {
			proc.kill();
		} catch {
			// Already exited
		}
	}, GH_TIMEOUT_MS);

	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (exitCode !== 0) {
			throw new Error(`gh pr list ${repo} exited ${exitCode}: ${stderr.trim().slice(0, 160)}`);
		}
		const parsed = JSON.parse(stdout) as GhPrRecord[];
		if (!Array.isArray(parsed)) return [];
		const out: FactoryPrInput[] = [];
		for (const item of parsed) {
			if (typeof item.number !== "number" || typeof item.mergedAt !== "string") continue;
			const mergedAt = Date.parse(item.mergedAt);
			if (!Number.isFinite(mergedAt)) continue;
			out.push({
				repo,
				number: item.number,
				title: typeof item.title === "string" ? item.title : "",
				mergedAt,
				additions: typeof item.additions === "number" ? item.additions : 0,
				deletions: typeof item.deletions === "number" ? item.deletions : 0,
				author: item.author?.login ?? null,
				url: typeof item.url === "string" ? item.url : null,
			});
		}
		return out;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Trigger a single-flight background sync of merged PRs for all configured
 * factory repos. Safe to call repeatedly; concurrent calls share one run.
 */
export async function syncFactoryPrs(options?: {
	repos?: string[];
	limit?: number;
	fetcher?: (repo: string, limit: number) => Promise<FactoryPrInput[]>;
}): Promise<EfficiencySyncStatus> {
	const database = await initDb();
	ensureFactoryPrSchema(database);
	if (syncState.inFlight) return syncState.inFlight;

	const repos = options?.repos ? parseFactoryRepoList(options.repos.join(",")) : resolveFactoryRepos(database);
	if (repos.length === 0) {
		syncState.lastErrors = ["No repositories configured (set OMP_STATS_FACTORY_REPOS=owner/repo,...)"];
		return getEfficiencySyncStatus(database);
	}

	const limit = options?.limit ?? DEFAULT_PR_LIMIT;
	const fetcher = options?.fetcher ?? fetchMergedPrsForRepo;

	const run = (async (): Promise<EfficiencySyncStatus> => {
		const errors: string[] = [];
		const now = Date.now();
		let cursor = 0;

		const worker = async () => {
			while (cursor < repos.length) {
				const repo = repos[cursor++];
				if (!repo) break;
				try {
					const prs = await fetcher(repo, limit);
					upsertFactoryPrs(database, prs, now);
				} catch (err) {
					const msg = err instanceof Error ? err.message : String(err);
					errors.push(`${repo}: ${msg}`);
					logger.warn("Factory PR sync failed for repo", { repo, error: msg });
				}
			}
		};

		const workerCount = Math.min(SYNC_CONCURRENCY, repos.length);
		await Promise.all(Array.from({ length: workerCount }, () => worker()));

		writeMeta(database, META_REPOS_KEY, JSON.stringify(repos));
		if (errors.length < repos.length) {
			writeMeta(database, META_LAST_SYNC_KEY, String(Date.now()));
		}
		syncState.lastErrors = errors;
		return getEfficiencySyncStatus(database);
	})();

	syncState.inFlight = run;
	try {
		return await run;
	} finally {
		if (syncState.inFlight === run) syncState.inFlight = null;
	}
}

/** Fire-and-forget sync trigger for HTTP routes. */
export async function startFactoryPrSync(): Promise<EfficiencySyncStatus> {
	const database = await initDb();
	ensureFactoryPrSchema(database);
	if (!syncState.inFlight) {
		void syncFactoryPrs().catch(err => {
			logger.warn("Background factory PR sync failed", { error: String(err) });
		});
	}
	return getEfficiencySyncStatus(database);
}

function maybeTriggerAutoSync(database: Database): void {
	if (process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC === "1" || process.env.NODE_ENV === "test") return;
	if (syncState.inFlight) return;
	const repos = resolveFactoryRepos(database);
	if (repos.length === 0) return;
	const lastRaw = readMeta(database, META_LAST_SYNC_KEY);
	const last = lastRaw ? Number.parseInt(lastRaw, 10) : 0;
	if (!Number.isFinite(last) || Date.now() - last >= AUTO_SYNC_TTL_MS) {
		void syncFactoryPrs().catch(() => {});
	}
}

interface MessageRow {
	session_file: string;
	entry_id: string;
	timestamp: number;
	provider: string;
	agent_type: string;
	purpose: string | null;
	total_tokens: number;
	input_tokens: number;
	cache_read_tokens: number;
	cache_write_tokens: number;
	cost_total: number;
}

interface PrRow {
	repo: string;
	merged_at: number;
	merged_date: string;
	additions: number;
	deletions: number;
}

interface DayAcc {
	mergedPrs: number;
	loc: number;
	totalTokens: number;
	claudeTokens: number;
	agyTokens: number;
	totalCost: number;
	claudeCost: number;
}

interface BucketAcc {
	requests: number;
	tokens: number;
	totalCost: number;
	claudeCost: number;
	ctxSum: number;
}

/** Pure DB query computing software-factory efficiency KPIs over `database`. */
export function computeEfficiencyDashboardStats(
	database: Database,
	rangeParam: string | null | undefined,
): EfficiencyDashboardStats {
	ensureFactoryPrSchema(database);
	const cfg = getTimeRangeConfig(rangeParam);
	const cutoff = cfg.cutoff;
	const range = rangeParam?.trim() || "24h";

	// 1. Collect `(session_file, entry_id)` keys that invoked `wait` in range.
	const waitKeys = new Set<string>();
	const waitQuery =
		cutoff !== null
			? database.prepare("SELECT session_file, entry_id FROM tool_calls WHERE timestamp >= ? AND tool_name = 'wait'")
			: database.prepare("SELECT session_file, entry_id FROM tool_calls WHERE tool_name = 'wait'");
	const waitRows = (cutoff !== null ? waitQuery.all(cutoff) : waitQuery.all()) as Array<{
		session_file: string;
		entry_id: string;
	}>;
	for (const w of waitRows) {
		waitKeys.add(`${w.session_file}\0${w.entry_id}`);
	}

	// 2. Single-pass scan over `messages` in range.
	const dayMap = new Map<string, DayAcc>();
	const getDay = (date: string): DayAcc => {
		let d = dayMap.get(date);
		if (!d) {
			d = { mergedPrs: 0, loc: 0, totalTokens: 0, claudeTokens: 0, agyTokens: 0, totalCost: 0, claudeCost: 0 };
			dayMap.set(date, d);
		}
		return d;
	};

	const bucketMap: Record<EfficiencyBucketId, BucketAcc> = {
		subagent: { requests: 0, tokens: 0, totalCost: 0, claudeCost: 0, ctxSum: 0 },
		main: { requests: 0, tokens: 0, totalCost: 0, claudeCost: 0, ctxSum: 0 },
		wait_polling: { requests: 0, tokens: 0, totalCost: 0, claudeCost: 0, ctxSum: 0 },
		silent_bg: { requests: 0, tokens: 0, totalCost: 0, claudeCost: 0, ctxSum: 0 },
	};

	let totalTokens = 0;
	let claudeTokens = 0;
	let agyTokens = 0;
	let totalCost = 0;
	let claudeCost = 0;
	let agyCost = 0;

	const msgQuery =
		cutoff !== null
			? database.prepare(`
					SELECT session_file, entry_id, timestamp, provider, agent_type, purpose,
					       total_tokens, input_tokens, cache_read_tokens, cache_write_tokens, cost_total
					FROM messages
					WHERE timestamp >= ?
				`)
			: database.prepare(`
					SELECT session_file, entry_id, timestamp, provider, agent_type, purpose,
					       total_tokens, input_tokens, cache_read_tokens, cache_write_tokens, cost_total
					FROM messages
				`);

	const msgRows = (cutoff !== null ? msgQuery.all(cutoff) : msgQuery.all()) as MessageRow[];
	for (const m of msgRows) {
		const isClaude = m.provider === "anthropic";
		const isAgy = m.provider === AGY_CLI_PROVIDER;
		const tokens = m.total_tokens || 0;
		const cost = m.cost_total || 0;
		const cCost = isClaude ? cost : 0;

		totalTokens += tokens;
		if (isClaude) claudeTokens += tokens;
		if (isAgy) {
			agyTokens += tokens;
			agyCost += cost;
		}
		totalCost += cost;
		claudeCost += cCost;

		const day = getDay(utcDateKey(m.timestamp));
		day.totalTokens += tokens;
		if (isClaude) day.claudeTokens += tokens;
		if (isAgy) day.agyTokens += tokens;
		day.totalCost += cost;
		day.claudeCost += cCost;

		// Mutually-exclusive 4-bucket classification (sums to 100% of tokens & cost).
		let bucketId: EfficiencyBucketId;
		if (m.purpose !== null && !m.purpose.startsWith("compaction")) {
			bucketId = "silent_bg";
		} else if (waitKeys.has(`${m.session_file}\0${m.entry_id}`)) {
			bucketId = "wait_polling";
		} else if (m.agent_type === "subagent") {
			bucketId = "subagent";
		} else {
			bucketId = "main";
		}

		const b = bucketMap[bucketId];
		b.requests += 1;
		b.tokens += tokens;
		b.totalCost += cost;
		b.claudeCost += cCost;
		b.ctxSum += (m.input_tokens || 0) + (m.cache_read_tokens || 0) + (m.cache_write_tokens || 0);
	}

	// 3. Scan `factory_prs` in range (filtered to active configured repos if configured).
	const activeRepos = resolveFactoryRepos(database);
	const repoSet = activeRepos.length > 0 ? new Set(activeRepos) : null;

	const prQuery =
		cutoff !== null
			? database.prepare(
					"SELECT repo, merged_at, merged_date, additions, deletions FROM factory_prs WHERE merged_at >= ?",
				)
			: database.prepare("SELECT repo, merged_at, merged_date, additions, deletions FROM factory_prs");
	const prRows = (cutoff !== null ? prQuery.all(cutoff) : prQuery.all()) as PrRow[];

	let mergedPrs = 0;
	let totalLoc = 0;
	const repoMap = new Map<string, { mergedPrs: number; additions: number; deletions: number; lastMergedAt: number }>();

	for (const pr of prRows) {
		if (repoSet && !repoSet.has(pr.repo)) continue;
		const loc = (pr.additions || 0) + (pr.deletions || 0);
		mergedPrs += 1;
		totalLoc += loc;

		const day = getDay(pr.merged_date || utcDateKey(pr.merged_at));
		day.mergedPrs += 1;
		day.loc += loc;

		let r = repoMap.get(pr.repo);
		if (!r) {
			r = { mergedPrs: 0, additions: 0, deletions: 0, lastMergedAt: 0 };
			repoMap.set(pr.repo, r);
		}
		r.mergedPrs += 1;
		r.additions += pr.additions || 0;
		r.deletions += pr.deletions || 0;
		if (pr.merged_at > r.lastMergedAt) r.lastMergedAt = pr.merged_at;
	}

	const overall: EfficiencyOverall = {
		mergedPrs,
		totalLoc,
		avgLocPerPr: mergedPrs > 0 ? totalLoc / mergedPrs : null,
		totalTokens,
		claudeTokens,
		agyTokens,
		agyTokenShare: totalTokens > 0 ? agyTokens / totalTokens : 0,
		totalCost,
		claudeCost,
		agyCost,
		prsPer100MTokens: totalTokens > 0 ? (mergedPrs / totalTokens) * 1e8 : null,
		tokensPerPr: mergedPrs > 0 ? totalTokens / mergedPrs : null,
		totalCostPerPr: mergedPrs > 0 ? totalCost / mergedPrs : null,
		claudeCostPerPr: mergedPrs > 0 ? claudeCost / mergedPrs : null,
		klocPer100MTokens: totalTokens > 0 ? (totalLoc / 1000 / totalTokens) * 1e8 : null,
	};

	const timeSeries: EfficiencyDailyPoint[] = [...dayMap.entries()]
		.sort((a, b) => a[0].localeCompare(b[0]))
		.map(([date, d]) => ({
			date,
			mergedPrs: d.mergedPrs,
			loc: d.loc,
			totalTokens: d.totalTokens,
			claudeTokens: d.claudeTokens,
			agyTokens: d.agyTokens,
			totalCost: d.totalCost,
			claudeCost: d.claudeCost,
			prsPer100MTokens: d.totalTokens > 0 ? (d.mergedPrs / d.totalTokens) * 1e8 : null,
			tokensPerPr: d.mergedPrs > 0 ? d.totalTokens / d.mergedPrs : null,
			totalCostPerPr: d.mergedPrs > 0 ? d.totalCost / d.mergedPrs : null,
			claudeCostPerPr: d.mergedPrs > 0 ? d.claudeCost / d.mergedPrs : null,
			klocPer100MTokens: d.totalTokens > 0 ? (d.loc / 1000 / d.totalTokens) * 1e8 : null,
		}));

	const buckets: EfficiencyBucketRow[] = BUCKET_ORDER.map(id => {
		const b = bucketMap[id];
		return {
			id,
			label: BUCKET_LABELS[id],
			requests: b.requests,
			tokens: b.tokens,
			tokensPerPr: mergedPrs > 0 ? b.tokens / mergedPrs : null,
			tokenShare: totalTokens > 0 ? b.tokens / totalTokens : 0,
			totalCost: b.totalCost,
			costPerPr: mergedPrs > 0 ? b.totalCost / mergedPrs : null,
			costShare: totalCost > 0 ? b.totalCost / totalCost : 0,
			claudeCost: b.claudeCost,
			claudeCostPerPr: mergedPrs > 0 ? b.claudeCost / mergedPrs : null,
			avgContextTokens: b.requests > 0 ? b.ctxSum / b.requests : 0,
		};
	});

	const byRepo: EfficiencyRepoRow[] = [...repoMap.entries()]
		.map(([repo, r]) => {
			const loc = r.additions + r.deletions;
			return {
				repo,
				mergedPrs: r.mergedPrs,
				additions: r.additions,
				deletions: r.deletions,
				loc,
				avgLocPerPr: r.mergedPrs > 0 ? loc / r.mergedPrs : 0,
				lastMergedAt: r.lastMergedAt,
			};
		})
		.sort((a, b) => b.mergedPrs - a.mergedPrs || a.repo.localeCompare(b.repo));

	return {
		range,
		overall,
		timeSeries,
		buckets,
		byRepo,
		sync: getEfficiencySyncStatus(database),
	};
}

/** Server entrypoint for `/api/stats/efficiency`. */
export async function getEfficiencyDashboardStats(
	rangeParam: string | null | undefined,
): Promise<EfficiencyDashboardStats> {
	const database = await initDb();
	ensureFactoryPrSchema(database);
	maybeTriggerAutoSync(database);
	return computeEfficiencyDashboardStats(database, rangeParam);
}
