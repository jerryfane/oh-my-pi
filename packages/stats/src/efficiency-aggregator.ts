/**
 * Aggregates software-factory efficiency KPIs (`PRs / 100M tokens`,
 * `Tokens / PR`, `Total & Claude API-equivalent $ / PR`, `kLOC / 100M tokens`,
 * and an exact 100%-additive 4-bucket token/cost decomposition) by joining
 * merged GitHub pull requests cached in `factory_prs` against `messages` and
 * `tool_calls` in `stats.db`.
 */

import type { Database } from "bun:sqlite";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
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
	EfficiencyRepoSyncStatus,
	EfficiencySyncStatus,
} from "./shared-types";
import { sideChannelCategory } from "./side-channels";

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const REPO_NAME_RE = /^[A-Za-z0-9_.-]{1,100}$/;
const META_REPOS_KEY = "factory_prs_repos";
const AUTO_SYNC_INTERVAL_MS = 15 * 60_000;
const INCREMENTAL_OVERLAP_MS = 10 * 60_000;
const GH_TIMEOUT_MS = 30_000;
const SYNC_CONCURRENCY = 4;
const GRAPHQL_PAGE_SIZE = 100;
const MAX_GRAPHQL_PAGES = 100;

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
	updatedAt?: number;
	additions: number;
	deletions: number;
	author?: string | null;
	url?: string | null;
}

export interface FactoryPrFetchPage {
	prs: FactoryPrInput[];
	nextCursor: string | null;
}

export type FactoryPrPageFetcher = (repo: string, cursor: string | null) => Promise<FactoryPrFetchPage>;

interface SyncState {
	inFlight: Promise<EfficiencySyncStatus> | null;
	autoTimer: NodeJS.Timeout | null;
	onComplete: (() => void) | null;
}

const syncState: SyncState = {
	inFlight: null,
	autoTimer: null,
	onComplete: null,
};

/**
 * Validate and canonicalize a single GitHub `owner/repo` slug to lowercase.
 * Accepts valid GitHub names such as `github/.github` while rejecting traversal
 * (`..`), whitespace, or invalid owner syntax.
 */
export function canonicalizeRepoSlug(raw: string): string | null {
	const trimmed = raw.trim();
	const slash = trimmed.indexOf("/");
	if (slash <= 0 || slash !== trimmed.lastIndexOf("/")) return null;
	const owner = trimmed.slice(0, slash);
	const name = trimmed.slice(slash + 1);
	if (!OWNER_RE.test(owner) || owner.includes("--")) return null;
	if (!REPO_NAME_RE.test(name) || name === "." || name === ".." || name.includes("..")) return null;
	return `${owner.toLowerCase()}/${name.toLowerCase()}`;
}

/** Parse, validate, canonicalize, and deduplicate a comma-separated list of `owner/repo` slugs. */
export function parseFactoryRepoList(raw: string | undefined): string[] {
	if (!raw) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const part of raw.split(",")) {
		const slug = canonicalizeRepoSlug(part);
		if (!slug || seen.has(slug)) continue;
		seen.add(slug);
		out.push(slug);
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

/** Resolve canonical configured repositories from `OMP_STATS_FACTORY_REPOS`, cached `meta`, or existing rows. */
export function resolveFactoryRepos(database: Database, envValue = process.env.OMP_STATS_FACTORY_REPOS): string[] {
	const fromEnv = parseFactoryRepoList(envValue);
	if (fromEnv.length > 0) return fromEnv;

	const stored = readMeta(database, META_REPOS_KEY);
	if (stored) {
		try {
			const parsed = JSON.parse(stored);
			if (Array.isArray(parsed)) {
				const list = parseFactoryRepoList(parsed.filter((v): v is string => typeof v === "string").join(","));
				if (list.length > 0) return list;
			}
		} catch {
			// Ignore malformed cached list
		}
	}

	const rows = database.prepare("SELECT DISTINCT LOWER(repo) as repo FROM factory_prs ORDER BY repo").all() as Array<{
		repo: string;
	}>;
	return parseFactoryRepoList(rows.map(r => r.repo).join(","));
}

/** Upsert merged pull requests into `factory_prs` under canonical lowercase repo keys. */
export function upsertFactoryPrs(database: Database, prs: readonly FactoryPrInput[], syncedAt = Date.now()): number {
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
			const canonical = canonicalizeRepoSlug(pr.repo);
			if (!canonical || !Number.isFinite(pr.mergedAt) || pr.mergedAt <= 0) continue;
			stmt.run(
				canonical,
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

interface RepoSyncRow {
	repo: string;
	last_synced_at: number | null;
	last_error: string | null;
	backfilled: number;
}

function readRepoSyncMap(database: Database): Map<string, RepoSyncRow> {
	const rows = database
		.prepare("SELECT repo, last_synced_at, last_error, backfilled FROM factory_pr_repos")
		.all() as RepoSyncRow[];
	const map = new Map<string, RepoSyncRow>();
	for (const r of rows) {
		const canonical = canonicalizeRepoSlug(r.repo);
		if (canonical) map.set(canonical, r);
	}
	return map;
}

function recordRepoSyncResult(
	database: Database,
	repo: string,
	result: { ok: true; syncedAt: number; backfilled: boolean } | { ok: false; error: string },
): void {
	if (result.ok) {
		database
			.prepare(`
				INSERT INTO factory_pr_repos (repo, last_synced_at, last_error, backfilled)
				VALUES (?, ?, NULL, ?)
				ON CONFLICT(repo) DO UPDATE SET
					last_synced_at = excluded.last_synced_at,
					last_error = NULL,
					backfilled = MAX(factory_pr_repos.backfilled, excluded.backfilled)
			`)
			.run(repo, Math.trunc(result.syncedAt), result.backfilled ? 1 : 0);
	} else {
		database
			.prepare(`
				INSERT INTO factory_pr_repos (repo, last_synced_at, last_error, backfilled)
				VALUES (?, NULL, ?, 0)
				ON CONFLICT(repo) DO UPDATE SET
					last_error = excluded.last_error
			`)
			.run(repo, result.error);
	}
}

export function getEfficiencySyncStatus(database: Database): EfficiencySyncStatus {
	const repos = resolveFactoryRepos(database);
	const repoMap = readRepoSyncMap(database);
	const repoStatus: EfficiencyRepoSyncStatus[] = repos.map(repo => {
		const row = repoMap.get(repo);
		return {
			repo,
			lastSyncedAt: row?.last_synced_at ?? null,
			lastError: row?.last_error ?? null,
			backfilled: row?.backfilled === 1,
		};
	});

	const syncedRepos = repoStatus.filter(r => r.lastSyncedAt !== null && r.lastError === null);
	// Only report an overall fresh timestamp when EVERY configured repo succeeded cleanly.
	const allSynced = repos.length > 0 && syncedRepos.length === repos.length;
	const lastSyncedAt = allSynced ? Math.min(...syncedRepos.map(r => r.lastSyncedAt as number)) : null;

	const errors: string[] = [];
	for (const r of repoStatus) {
		if (r.lastError) errors.push(`${r.repo}: ${r.lastError}`);
	}

	const countRow = (
		repos.length > 0
			? database
					.prepare(
						`SELECT COUNT(*) as c FROM factory_prs WHERE LOWER(repo) IN (${repos.map(() => "?").join(", ")})`,
					)
					.get(...repos)
			: database.prepare("SELECT COUNT(*) as c FROM factory_prs").get()
	) as { c: number } | null;
	return {
		syncing: syncState.inFlight !== null,
		lastSyncedAt,
		repos,
		syncedRepoCount: syncedRepos.length,
		repoStatus,
		prCount: countRow?.c ?? 0,
		errors,
	};
}

const MERGED_PRS_GRAPHQL = `
query($owner: String!, $name: String!, $first: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, orderBy: { field: UPDATED_AT, direction: DESC }, first: $first, after: $after) {
      pageInfo { hasNextPage endCursor }
      nodes {
        number
        title
        mergedAt
        updatedAt
        additions
        deletions
        author { login }
        url
      }
    }
  }
}
`;

interface GraphQlPrNode {
	number?: number;
	title?: string;
	mergedAt?: string;
	updatedAt?: string;
	additions?: number;
	deletions?: number;
	author?: { login?: string } | null;
	url?: string;
}

interface GraphQlResponse {
	data?: {
		repository?: {
			pullRequests?: {
				pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
				nodes?: GraphQlPrNode[];
			};
		} | null;
	};
	errors?: Array<{ message?: string }>;
}

async function fetchMergedPrPageGraphQl(repo: string, cursor: string | null): Promise<FactoryPrFetchPage> {
	const [owner, name] = repo.split("/");
	const args = [
		"gh",
		"api",
		"graphql",
		"-f",
		`query=${MERGED_PRS_GRAPHQL}`,
		"-f",
		`owner=${owner}`,
		"-f",
		`name=${name}`,
		"-F",
		`first=${GRAPHQL_PAGE_SIZE}`,
	];
	if (cursor) args.push("-f", `after=${cursor}`);

	const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe" });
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
			throw new Error(`gh api graphql ${repo} exited ${exitCode}: ${stderr.trim().slice(0, 160)}`);
		}
		const parsed = JSON.parse(stdout) as GraphQlResponse;
		if (parsed.errors && parsed.errors.length > 0) {
			throw new Error(
				parsed.errors
					.map(e => e.message ?? "GraphQL error")
					.join("; ")
					.slice(0, 160),
			);
		}
		const prConn = parsed.data?.repository?.pullRequests;
		if (!prConn) {
			throw new Error(`repository ${repo} not found or inaccessible`);
		}
		const prs: FactoryPrInput[] = [];
		for (const item of prConn.nodes ?? []) {
			if (typeof item.number !== "number" || typeof item.mergedAt !== "string") continue;
			const mergedAt = Date.parse(item.mergedAt);
			if (!Number.isFinite(mergedAt)) continue;
			const updatedAt = typeof item.updatedAt === "string" ? Date.parse(item.updatedAt) : mergedAt;
			prs.push({
				repo,
				number: item.number,
				title: typeof item.title === "string" ? item.title : "",
				mergedAt,
				updatedAt: Number.isFinite(updatedAt) ? updatedAt : mergedAt,
				additions: typeof item.additions === "number" ? item.additions : 0,
				deletions: typeof item.deletions === "number" ? item.deletions : 0,
				author: item.author?.login ?? null,
				url: typeof item.url === "string" ? item.url : null,
			});
		}
		const hasNext = prConn.pageInfo?.hasNextPage === true;
		const endCursor = typeof prConn.pageInfo?.endCursor === "string" ? prConn.pageInfo.endCursor : null;
		return { prs, nextCursor: hasNext ? endCursor : null };
	} finally {
		clearTimeout(timer);
	}
}

async function syncSingleRepo(
	database: Database,
	repo: string,
	prior: RepoSyncRow | undefined,
	pageFetcher: FactoryPrPageFetcher,
): Promise<void> {
	const syncStart = Date.now();
	const isIncremental = prior?.backfilled === 1 && prior.last_synced_at !== null && prior.last_error === null;
	const stopBeforeMs = isIncremental ? (prior.last_synced_at as number) - INCREMENTAL_OVERLAP_MS : null;

	let cursor: string | null = null;
	let completedAllPages = false;
	for (let page = 0; page < MAX_GRAPHQL_PAGES; page++) {
		const res = await pageFetcher(repo, cursor);
		upsertFactoryPrs(database, res.prs, syncStart);

		if (stopBeforeMs !== null && res.prs.length > 0) {
			const oldestUpdated = Math.min(...res.prs.map(p => p.updatedAt ?? p.mergedAt));
			if (oldestUpdated < stopBeforeMs) {
				completedAllPages = true;
				break;
			}
		}

		if (!res.nextCursor || res.prs.length === 0) {
			completedAllPages = true;
			break;
		}
		cursor = res.nextCursor;
	}

	recordRepoSyncResult(database, repo, {
		ok: true,
		syncedAt: Date.now(),
		backfilled: completedAllPages || prior?.backfilled === 1,
	});
}

function beginFactoryPrSync(
	database: Database,
	options?: {
		repos?: string[];
		pageFetcher?: FactoryPrPageFetcher;
	},
): Promise<EfficiencySyncStatus> {
	if (syncState.inFlight) return syncState.inFlight;

	const repos = options?.repos ? parseFactoryRepoList(options.repos.join(",")) : resolveFactoryRepos(database);
	if (repos.length === 0) {
		const status = getEfficiencySyncStatus(database);
		return Promise.resolve({
			...status,
			errors: ["No repositories configured (set OMP_STATS_FACTORY_REPOS=owner/repo,...)"],
		});
	}

	writeMeta(database, META_REPOS_KEY, JSON.stringify(repos));
	const pageFetcher = options?.pageFetcher ?? fetchMergedPrPageGraphQl;
	const priorMap = readRepoSyncMap(database);

	let run: Promise<EfficiencySyncStatus> | null = null;
	run = (async (): Promise<EfficiencySyncStatus> => {
		try {
			let cursor = 0;

			const worker = async () => {
				while (cursor < repos.length) {
					const repo = repos[cursor++];
					if (!repo) break;
					try {
						await syncSingleRepo(database, repo, priorMap.get(repo), pageFetcher);
					} catch (err) {
						const msg = err instanceof Error ? err.message : String(err);
						recordRepoSyncResult(database, repo, { ok: false, error: msg });
						logger.warn("Factory PR sync failed for repo", { repo, error: msg });
					}
				}
			};

			const workerCount = Math.min(SYNC_CONCURRENCY, repos.length);
			await Promise.all(Array.from({ length: workerCount }, () => worker()));
		} finally {
			if (syncState.inFlight === run) syncState.inFlight = null;
		}
		syncState.onComplete?.();
		return getEfficiencySyncStatus(database);
	})();

	syncState.inFlight = run;
	return run;
}

/**
 * Run a single-flight sync of merged PRs for all configured factory repos and
 * await its completion. The returned status reports `syncing: false`.
 */
export async function syncFactoryPrs(options?: {
	repos?: string[];
	pageFetcher?: FactoryPrPageFetcher;
}): Promise<EfficiencySyncStatus> {
	const database = await initDb();
	return beginFactoryPrSync(database, options);
}

/**
 * Trigger a background PR sync for `POST /api/efficiency/sync`. Sets `inFlight`
 * synchronously before returning so callers immediately observe `syncing: true`.
 */
export async function startFactoryPrSync(options?: {
	repos?: string[];
	pageFetcher?: FactoryPrPageFetcher;
}): Promise<EfficiencySyncStatus> {
	const database = await initDb();
	const run = beginFactoryPrSync(database, options);
	if (!syncState.inFlight) {
		return run;
	}
	void run.catch(err => {
		logger.warn("Background factory PR sync failed", { error: String(err) });
	});
	return getEfficiencySyncStatus(database);
}

/**
 * Start independent periodic PR refresh on the dashboard server lifecycle
 * (never triggered by HTTP GET). Skips when `OMP_STATS_FACTORY_REPOS` is empty
 * or auto-sync is disabled.
 */
export function startFactoryPrAutoSync(onComplete?: () => void): void {
	syncState.onComplete = onComplete ?? null;
	if (process.env.OMP_STATS_DISABLE_AUTO_PR_SYNC === "1" || process.env.NODE_ENV === "test") return;
	if (syncState.autoTimer) return;

	const tick = async () => {
		try {
			const database = await initDb();
			const repos = resolveFactoryRepos(database);
			if (repos.length === 0 || syncState.inFlight) return;
			const status = getEfficiencySyncStatus(database);
			const needsRefresh =
				status.syncedRepoCount < repos.length ||
				status.lastSyncedAt === null ||
				Date.now() - status.lastSyncedAt >= AUTO_SYNC_INTERVAL_MS;
			if (needsRefresh) {
				await beginFactoryPrSync(database);
			}
		} catch (err) {
			logger.warn("Scheduled factory PR sync failed", { error: String(err) });
		}
	};

	void tick();
	syncState.autoTimer = setInterval(() => {
		void tick();
	}, AUTO_SYNC_INTERVAL_MS);
	syncState.autoTimer.unref?.();
}

export function stopFactoryPrAutoSync(): void {
	if (syncState.autoTimer) {
		clearInterval(syncState.autoTimer);
		syncState.autoTimer = null;
	}
	syncState.onComplete = null;
}

function isClaudeModel(provider: string, model: string): boolean {
	if (provider === "anthropic") return true;
	try {
		return classifyModel(provider, model, { lenient: true }).class === "anthropic";
	} catch {
		return false;
	}
}

interface GroupedMessageRow {
	utc_date: string;
	provider: string;
	model: string;
	agent_type: string;
	purpose: string | null;
	has_wait: number;
	requests: number;
	total_tokens: number;
	total_cost: number;
	ctx_sum: number;
}

interface GroupedPrDayRow {
	utc_date: string;
	merged_prs: number;
	loc: number;
}

interface GroupedPrRepoRow {
	repo: string;
	merged_prs: number;
	additions: number;
	deletions: number;
	last_merged_at: number;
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

/**
 * Pure read-only SQLite KPI aggregation executed inside a single atomic WAL
 * read snapshot (`BEGIN DEFERRED` ... `COMMIT`), grouping messages inside
 * SQLite with an indexed `EXISTS` lookup for `wait` calls.
 */
export function computeEfficiencyDashboardStats(
	database: Database,
	rangeParam: string | null | undefined,
): EfficiencyDashboardStats {
	const cfg = getTimeRangeConfig(rangeParam);
	const cutoff = cfg.cutoff;
	const range = rangeParam?.trim() || "24h";

	let groupedMessages: GroupedMessageRow[] = [];
	let groupedPrDays: GroupedPrDayRow[] = [];
	let groupedPrRepos: GroupedPrRepoRow[] = [];
	let activeRepos: string[] = [];
	let syncStatus: EfficiencySyncStatus;

	const runSnapshot = (): void => {
		const msgSql = `
			SELECT
				strftime('%Y-%m-%d', m.timestamp / 1000, 'unixepoch') AS utc_date,
				m.provider AS provider,
				m.model AS model,
				m.agent_type AS agent_type,
				m.purpose AS purpose,
				CASE WHEN EXISTS (
					SELECT 1 FROM tool_calls tc
					WHERE tc.session_file = m.session_file
					  AND tc.entry_id = m.entry_id
					  AND tc.tool_name = 'wait'
				) THEN 1 ELSE 0 END AS has_wait,
				COUNT(*) AS requests,
				COALESCE(SUM(m.total_tokens), 0) AS total_tokens,
				COALESCE(SUM(m.cost_total), 0.0) AS total_cost,
				COALESCE(SUM(m.input_tokens + m.cache_read_tokens + m.cache_write_tokens), 0) AS ctx_sum
			FROM messages m
			${cutoff !== null ? "WHERE m.timestamp >= ?" : ""}
			GROUP BY utc_date, m.provider, m.model, m.agent_type, m.purpose, has_wait
		`;
		const msgStmt = database.prepare(msgSql);
		groupedMessages = (cutoff !== null ? msgStmt.all(cutoff) : msgStmt.all()) as GroupedMessageRow[];

		activeRepos = resolveFactoryRepos(database);
		const prWhereParts: string[] = [];
		const prParams: Array<string | number> = [];
		if (cutoff !== null) {
			prWhereParts.push("merged_at >= ?");
			prParams.push(cutoff);
		}
		if (activeRepos.length > 0) {
			prWhereParts.push(`LOWER(repo) IN (${activeRepos.map(() => "?").join(", ")})`);
			prParams.push(...activeRepos);
		}
		const prWhere = prWhereParts.length > 0 ? `WHERE ${prWhereParts.join(" AND ")}` : "";

		// Deduplicate across any pre-existing mixed-case rows via canonical LOWER(repo), number.
		groupedPrDays = database
			.prepare(`
				WITH dedup AS (
					SELECT LOWER(repo) AS repo, number, MAX(merged_at) AS merged_at,
					       MAX(additions) AS additions, MAX(deletions) AS deletions
					FROM factory_prs
					${prWhere}
					GROUP BY LOWER(repo), number
				)
				SELECT
					strftime('%Y-%m-%d', merged_at / 1000, 'unixepoch') AS utc_date,
					COUNT(*) AS merged_prs,
					COALESCE(SUM(additions + deletions), 0) AS loc
				FROM dedup
				GROUP BY utc_date
			`)
			.all(...prParams) as GroupedPrDayRow[];

		groupedPrRepos = database
			.prepare(`
				WITH dedup AS (
					SELECT LOWER(repo) AS repo, number, MAX(merged_at) AS merged_at,
					       MAX(additions) AS additions, MAX(deletions) AS deletions
					FROM factory_prs
					${prWhere}
					GROUP BY LOWER(repo), number
				)
				SELECT
					repo,
					COUNT(*) AS merged_prs,
					COALESCE(SUM(additions), 0) AS additions,
					COALESCE(SUM(deletions), 0) AS deletions,
					MAX(merged_at) AS last_merged_at
				FROM dedup
				GROUP BY repo
				ORDER BY merged_prs DESC, repo ASC
			`)
			.all(...prParams) as GroupedPrRepoRow[];

		syncStatus = getEfficiencySyncStatus(database);
	};

	if (database.inTransaction) {
		runSnapshot();
	} else {
		database.exec("BEGIN DEFERRED");
		try {
			runSnapshot();
			database.exec("COMMIT");
		} catch (err) {
			try {
				database.exec("ROLLBACK");
			} catch {
				// Ignore rollback failure
			}
			throw err;
		}
	}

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

	const claudeCache = new Map<string, boolean>();
	const checkClaude = (provider: string, model: string): boolean => {
		const key = `${provider}\0${model}`;
		const cached = claudeCache.get(key);
		if (cached !== undefined) return cached;
		const res = isClaudeModel(provider, model);
		claudeCache.set(key, res);
		return res;
	};

	for (const row of groupedMessages) {
		const isClaude = checkClaude(row.provider, row.model);
		const isAgy = row.provider === AGY_CLI_PROVIDER;
		const tokens = row.total_tokens || 0;
		const cost = row.total_cost || 0;
		const cCost = isClaude ? cost : 0;

		totalTokens += tokens;
		if (isClaude) claudeTokens += tokens;
		if (isAgy) {
			agyTokens += tokens;
			agyCost += cost;
		}
		totalCost += cost;
		claudeCost += cCost;

		if (row.utc_date) {
			const day = getDay(row.utc_date);
			day.totalTokens += tokens;
			if (isClaude) day.claudeTokens += tokens;
			if (isAgy) day.agyTokens += tokens;
			day.totalCost += cost;
			day.claudeCost += cCost;
		}

		// Reuse shared turn vs side-channel classifier:
		// - NULL purpose and `discarded-turn` are conversation turns (`sideChannelCategory === null`)
		// - `compaction` / `compaction:*` stays in conversation rather than silent background noise
		const scCat = sideChannelCategory(row.purpose);
		let bucketId: EfficiencyBucketId;
		if (scCat !== null && scCat !== "compaction") {
			bucketId = "silent_bg";
		} else if (row.has_wait === 1) {
			bucketId = "wait_polling";
		} else if (row.agent_type === "subagent") {
			bucketId = "subagent";
		} else {
			bucketId = "main";
		}

		const b = bucketMap[bucketId];
		b.requests += row.requests || 0;
		b.tokens += tokens;
		b.totalCost += cost;
		b.claudeCost += cCost;
		b.ctxSum += row.ctx_sum || 0;
	}

	let mergedPrs = 0;
	let totalLoc = 0;
	for (const row of groupedPrDays) {
		mergedPrs += row.merged_prs || 0;
		totalLoc += row.loc || 0;
		if (row.utc_date) {
			const day = getDay(row.utc_date);
			day.mergedPrs += row.merged_prs || 0;
			day.loc += row.loc || 0;
		}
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

	const byRepo: EfficiencyRepoRow[] = groupedPrRepos.map(r => {
		const loc = (r.additions || 0) + (r.deletions || 0);
		return {
			repo: r.repo,
			mergedPrs: r.merged_prs,
			additions: r.additions,
			deletions: r.deletions,
			loc,
			avgLocPerPr: r.merged_prs > 0 ? loc / r.merged_prs : 0,
			lastMergedAt: r.last_merged_at,
		};
	});

	return {
		range,
		overall,
		timeSeries,
		buckets,
		byRepo,
		sync: syncStatus!,
	};
}

/** Strictly read-only server entrypoint for `GET /api/stats/efficiency`. */
export async function getEfficiencyDashboardStats(
	rangeParam: string | null | undefined,
): Promise<EfficiencyDashboardStats> {
	const database = await initDb();
	return computeEfficiencyDashboardStats(database, rangeParam);
}
