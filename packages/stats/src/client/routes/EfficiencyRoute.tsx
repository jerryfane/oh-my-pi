import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getEfficiencyDashboardStats, triggerEfficiencySync } from "../api";
import { Chart, type ChartSeries, Legend } from "../charts";
import { formatCompact, formatCost, formatInteger, formatPercent, formatRelativeTime } from "../data/formatters";
import { useQuery } from "../data/query";
import { rangeMeta } from "../data/range";
import type { EfficiencyBucketRow, EfficiencyDailyPoint, EfficiencyRepoRow, TimeRange } from "../types";
import {
	Card,
	ChartSkeleton,
	type Column,
	EmptyState,
	MeterCell,
	PageHeader,
	QueryView,
	Stat,
	StatGrid,
	Table,
} from "../ui";

export interface EfficiencyRouteProps {
	active: boolean;
	range: TimeRange;
}

const DAY_MS = 86_400_000;
const MAX_UTC_DAYS = 1500;
const SYNC_POLL_MS = 1500;
const DAY_LABEL = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

export interface UtcEfficiencySeries {
	days: Array<{ date: string; timestamp: number }>;
	prsPer100M: number[];
	claudeCostPerPr: number[];
}

/**
 * Build a contiguous UTC calendar-day chart axis keyed strictly by `YYYY-MM-DD`
 * UTC strings so chart slots and hover dates match the UTC ledger regardless of
 * the browser's local timezone or DST transitions.
 */
export function buildUtcEfficiencySeries(
	range: TimeRange,
	points: readonly EfficiencyDailyPoint[],
	now = Date.now(),
): UtcEfficiencySeries {
	const alignUtcDay = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
	const byDate = new Map<string, EfficiencyDailyPoint>();
	let earliestData = Number.POSITIVE_INFINITY;
	let latestData = Number.NEGATIVE_INFINITY;
	for (const p of points) {
		byDate.set(p.date, p);
		const ts = Date.parse(`${p.date}T00:00:00Z`);
		if (Number.isFinite(ts)) {
			if (ts < earliestData) earliestData = ts;
			if (ts > latestData) latestData = ts;
		}
	}

	const span = rangeMeta(range).spanMs;
	let last = alignUtcDay(now);
	if (Number.isFinite(latestData) && latestData > last) {
		last = alignUtcDay(latestData);
	}
	let first: number;
	if (span !== null) {
		first = alignUtcDay(now - span);
	} else if (Number.isFinite(earliestData)) {
		first = alignUtcDay(earliestData);
	} else {
		first = last;
	}
	first = Math.max(first, last - (MAX_UTC_DAYS - 1) * DAY_MS);

	const days: Array<{ date: string; timestamp: number }> = [];
	const prsPer100M: number[] = [];
	const claudeCostPerPr: number[] = [];
	for (let t = first; t <= last; t += DAY_MS) {
		const date = new Date(t).toISOString().slice(0, 10);
		const point = byDate.get(date);
		days.push({ date, timestamp: t });
		prsPer100M.push(point?.prsPer100MTokens ?? 0);
		claudeCostPerPr.push(point?.claudeCostPerPr ?? 0);
	}
	return { days, prsPer100M, claudeCostPerPr };
}

function formatRate(value: number | null, digits = 2): string {
	if (value === null || !Number.isFinite(value)) return "–";
	return value.toFixed(digits);
}

function formatKloc(loc: number): string {
	return `${(loc / 1000).toFixed(1)}k`;
}

export function EfficiencyRoute({ active, range }: EfficiencyRouteProps) {
	const [syncingClick, setSyncingClick] = useState(false);
	const [minSyncSeq, setMinSyncSeq] = useState<number | null>(null);
	const [syncNotice, setSyncNotice] = useState<string | null>(null);
	const requestSeqRef = useRef(0);

	// Keep the query key constant across refreshes so single-flight polling via
	// `eff.refetch()` never aborts an in-flight slow response. Stamp each GET
	// with a monotonic sequence number at request start so a pre-POST GET that
	// finishes after POST acknowledgement cannot settle manual sync polling early.
	const eff = useQuery(
		["efficiency", range],
		async ({ signal }) => {
			const seq = ++requestSeqRef.current;
			const stats = await getEfficiencyDashboardStats(range, signal);
			return { stats, seq };
		},
		{ enabled: active },
	);
	const { refetch } = eff;

	const meta = rangeMeta(range);
	const data = eff.data?.stats ?? null;
	const dataSeq = eff.data?.seq ?? 0;
	const waitingForSync = minSyncSeq !== null;
	const isSyncing = syncingClick || waitingForSync || Boolean(data?.sync.syncing);

	const handleSync = useCallback(async () => {
		setSyncingClick(true);
		setSyncNotice(null);
		try {
			const status = await triggerEfficiencySync();
			if (status.syncing) {
				// Require a GET initiated strictly AFTER this POST acknowledgement to settle the wait.
				setMinSyncSeq(requestSeqRef.current + 1);
				setSyncNotice(`Syncing merged PRs for ${status.repos.length} repo(s)…`);
			} else {
				setMinSyncSeq(null);
				setSyncNotice(status.errors.length > 0 ? status.errors.join(" · ") : null);
			}
			refetch();
		} catch (err) {
			setMinSyncSeq(null);
			setSyncNotice(err instanceof Error ? err.message : String(err));
		} finally {
			setSyncingClick(false);
		}
	}, [refetch]);

	// Poll the same query key while a sync is in flight. `refetch()` is a no-op
	// while a request for the same key is already in flight, so slow responses finish cleanly.
	useEffect(() => {
		if (!active || !(waitingForSync || data?.sync.syncing)) return;
		const id = setInterval(() => refetch(), SYNC_POLL_MS);
		return () => clearInterval(id);
	}, [active, waitingForSync, data?.sync.syncing, refetch]);

	// If a pre-POST GET finished while waiting for a post-POST snapshot, immediately launch
	// the post-POST GET instead of waiting for the next poll tick; only settle once a
	// post-POST GET (`dataSeq >= minSyncSeq`) observes `syncing === false`.
	useEffect(() => {
		if (minSyncSeq === null || eff.refreshing) return;
		if (dataSeq < minSyncSeq) {
			if (active && !eff.error) refetch();
			return;
		}
		if (!data || data.sync.syncing) return;
		setMinSyncSeq(null);
		setSyncNotice(null);
	}, [active, minSyncSeq, dataSeq, data, eff.refreshing, refetch]);

	const series = useMemo(() => buildUtcEfficiencySeries(range, data?.timeSeries ?? []), [data, range]);

	const chartSeries: ChartSeries[] = [
		{ key: "prsPer100M", label: "PRs / 100M tok", color: "var(--chart-primary)", values: series.prsPer100M },
		{
			key: "claudeCostPerPr",
			label: "Claude $ / PR",
			color: "var(--chart-secondary)",
			values: series.claudeCostPerPr,
			kind: "line",
			axis: "right",
		},
	];

	const dailyRows = useMemo(() => [...(data?.timeSeries ?? [])].reverse(), [data]);
	const syncErrors = data?.sync.errors ?? [];

	return (
		<div className="page">
			<PageHeader
				title="Factory Efficiency"
				description={`Merged PR output against total software-factory tokens and API-equivalent cost in ${meta.windowLabel}.`}
				actions={
					<div style={{ display: "flex", alignItems: "center", gap: 10 }}>
						{data?.sync.lastSyncedAt ? (
							<span className="muted" style={{ fontSize: 12 }}>
								PRs synced {formatRelativeTime(data.sync.lastSyncedAt)} ({data.sync.syncedRepoCount}/
								{data.sync.repos.length} repos)
							</span>
						) : data && data.sync.repos.length > 0 ? (
							<span className="muted" style={{ fontSize: 12 }}>
								Synced {data.sync.syncedRepoCount}/{data.sync.repos.length} repos (partial coverage)
							</span>
						) : null}
						<button type="button" className="btn" disabled={isSyncing} onClick={handleSync}>
							{isSyncing ? "Syncing PRs…" : "Sync PRs"}
						</button>
					</div>
				}
			/>

			{(syncNotice || syncErrors.length > 0) && (
				<Card>
					{syncNotice && (
						<p className="muted" style={{ margin: 0, fontSize: 13 }}>
							{syncNotice}
						</p>
					)}
					{syncErrors.length > 0 && (
						<p className="muted" style={{ margin: syncNotice ? "6px 0 0" : 0, fontSize: 13 }}>
							PR sync warnings ({syncErrors.length}): {syncErrors.slice(0, 3).join(" · ")}
							{syncErrors.length > 3 ? ` (+${syncErrors.length - 3} more)` : ""}
						</p>
					)}
				</Card>
			)}

			<QueryView
				query={eff}
				skeleton={<ChartSkeleton height={96} />}
				isEmpty={({ stats }) => stats.overall.totalTokens === 0 && stats.overall.mergedPrs === 0}
				empty={
					<Card>
						<EmptyState
							title={`No factory activity in ${meta.windowLabel}`}
							hint="Configure OMP_STATS_FACTORY_REPOS=owner/repo,... and click Sync PRs to join merged PRs with token usage."
						/>
					</Card>
				}
			>
				{({ stats: { overall, buckets, byRepo, sync } }) => (
					<>
						<div data-stale={eff.stale}>
							<StatGrid min={175}>
								<Stat
									label="PRs / 100M tokens"
									value={formatRate(overall.prsPer100MTokens, 2)}
									hint={`${formatInteger(overall.mergedPrs)} merged PRs`}
									spark={series.prsPer100M}
								/>
								<Stat
									label="Tokens / PR"
									value={overall.tokensPerPr !== null ? formatCompact(overall.tokensPerPr) : "–"}
									hint={`${formatCompact(overall.totalTokens)} total`}
								/>
								<Stat
									label="Claude $ / PR"
									value={overall.claudeCostPerPr !== null ? formatCost(overall.claudeCostPerPr) : "–"}
									hint={`${formatCost(overall.claudeCost)} total Claude`}
								/>
								<Stat
									label="Total API-eq $ / PR"
									value={overall.totalCostPerPr !== null ? formatCost(overall.totalCostPerPr) : "–"}
									hint={`${formatCost(overall.totalCost)} all providers`}
								/>
								<Stat
									label="kLOC / 100M tok"
									value={formatRate(overall.klocPer100MTokens, 2)}
									hint={
										overall.avgLocPerPr !== null
											? `avg ${formatInteger(Math.round(overall.avgLocPerPr))} LOC/PR`
											: "no merged PRs"
									}
								/>
								<Stat
									label="Neon / agy-cli share"
									value={formatPercent(overall.agyTokenShare)}
									hint={`${formatCompact(overall.agyTokens)} tok · ${formatCost(overall.agyCost)}`}
								/>
							</StatGrid>
						</div>

						{sync.repos.length === 0 && (
							<Card>
								<p className="muted" style={{ margin: 0, fontSize: 13 }}>
									No GitHub repositories are configured for PR syncing yet. Set{" "}
									<code>OMP_STATS_FACTORY_REPOS=owner/repo,...</code> on the stats service to track merged PRs
									per 100M tokens.
								</p>
							</Card>
						)}

						<Card
							index={1}
							title="Daily throughput vs. Claude cost per PR"
							description="UTC calendar days: merged PRs per 100M tokens (bars) and Claude API-equivalent $/PR (line)"
							actions={<Legend items={chartSeries.map(s => ({ key: s.key, label: s.label, color: s.color }))} />}
							stale={eff.stale}
						>
							<Chart
								slots={series.days.length}
								tickLabel={i => DAY_LABEL.format(series.days[i].timestamp)}
								tooltipTitle={i => `${series.days[i].date} UTC`}
								series={chartSeries}
								height={260}
								formatTooltip={v => v.toFixed(2)}
								formatRight={v => formatCost(v)}
							/>
						</Card>

						<Card
							index={2}
							title="Where every token and dollar went (100% additive)"
							description="Mutually-exclusive partition of all requests in the window — rows sum to 100% with zero double-counting"
							flush
							stale={eff.stale}
						>
							<Table rows={buckets} rowKey={row => row.id} columns={BUCKET_COLUMNS} />
						</Card>

						<Card
							index={3}
							title="Daily ledger (UTC)"
							description="Per-day merged PRs, merged code volume, tokens, and API-equivalent cost"
							flush
							stale={eff.stale}
						>
							<Table rows={dailyRows} rowKey={row => row.date} columns={DAILY_COLUMNS} />
						</Card>

						{byRepo.length > 0 && (
							<Card
								index={4}
								title="Merged PRs by repository"
								description="Output guardrail: verify PR size (avg LOC/PR) is not shrinking into micro-PRs"
								flush
								stale={eff.stale}
							>
								<Table rows={byRepo} rowKey={row => row.repo} columns={REPO_COLUMNS} />
							</Card>
						)}
					</>
				)}
			</QueryView>
		</div>
	);
}

const BUCKET_COLUMNS: Column<EfficiencyBucketRow>[] = [
	{
		key: "label",
		header: "Bucket",
		sort: row => row.label,
		render: row => <span className="cell-primary">{row.label}</span>,
	},
	{
		key: "tokens",
		header: "Tokens",
		align: "right",
		sort: row => row.tokens,
		render: row => <MeterCell value={row.tokenShare} max={1} display={formatCompact(row.tokens)} />,
	},
	{
		key: "tokensPerPr",
		header: "Tok / PR",
		align: "right",
		sort: row => row.tokensPerPr ?? -1,
		render: row => <span className="num">{row.tokensPerPr !== null ? formatCompact(row.tokensPerPr) : "–"}</span>,
	},
	{
		key: "cost",
		header: "API-eq $",
		align: "right",
		sort: row => row.totalCost,
		render: row => <MeterCell value={row.costShare} max={1} display={formatCost(row.totalCost)} />,
	},
	{
		key: "costPerPr",
		header: "$ / PR",
		align: "right",
		sort: row => row.costPerPr ?? -1,
		render: row => <span className="num">{row.costPerPr !== null ? formatCost(row.costPerPr) : "–"}</span>,
	},
	{
		key: "claudeCostPerPr",
		header: "Claude $ / PR",
		align: "right",
		sort: row => row.claudeCostPerPr ?? -1,
		render: row => (
			<span className="num">{row.claudeCostPerPr !== null ? formatCost(row.claudeCostPerPr) : "–"}</span>
		),
	},
	{
		key: "avgCtx",
		header: "Avg ctx",
		align: "right",
		sort: row => row.avgContextTokens,
		render: row => <span className="num muted">{formatCompact(Math.round(row.avgContextTokens))}</span>,
	},
];

const DAILY_COLUMNS: Column<EfficiencyDailyPoint>[] = [
	{
		key: "date",
		header: "Date (UTC)",
		sort: row => row.date,
		render: row => <span className="cell-primary num">{row.date}</span>,
	},
	{
		key: "prs",
		header: "PRs",
		align: "right",
		sort: row => row.mergedPrs,
		render: row => <span className="num">{formatInteger(row.mergedPrs)}</span>,
	},
	{
		key: "loc",
		header: "LOC",
		align: "right",
		sort: row => row.loc,
		render: row => <span className="num muted">{formatKloc(row.loc)}</span>,
	},
	{
		key: "tokens",
		header: "Tokens",
		align: "right",
		sort: row => row.totalTokens,
		render: row => <span className="num">{formatCompact(row.totalTokens)}</span>,
	},
	{
		key: "prsPer100M",
		header: "PRs / 100M",
		align: "right",
		sort: row => row.prsPer100MTokens ?? -1,
		render: row => <span className="num">{formatRate(row.prsPer100MTokens, 2)}</span>,
	},
	{
		key: "totalCostPerPr",
		header: "Total $ / PR",
		align: "right",
		sort: row => row.totalCostPerPr ?? -1,
		render: row => <span className="num">{row.totalCostPerPr !== null ? formatCost(row.totalCostPerPr) : "–"}</span>,
	},
	{
		key: "claudeCostPerPr",
		header: "Claude $ / PR",
		align: "right",
		sort: row => row.claudeCostPerPr ?? -1,
		render: row => (
			<span className="num">{row.claudeCostPerPr !== null ? formatCost(row.claudeCostPerPr) : "–"}</span>
		),
	},
];

const REPO_COLUMNS: Column<EfficiencyRepoRow>[] = [
	{
		key: "repo",
		header: "Repository",
		sort: row => row.repo,
		render: row => <span className="cell-primary">{row.repo}</span>,
	},
	{
		key: "mergedPrs",
		header: "Merged PRs",
		align: "right",
		sort: row => row.mergedPrs,
		render: row => <span className="num">{formatInteger(row.mergedPrs)}</span>,
	},
	{
		key: "loc",
		header: "Total LOC",
		align: "right",
		sort: row => row.loc,
		render: row => <span className="num">{formatKloc(row.loc)}</span>,
	},
	{
		key: "avgLocPerPr",
		header: "Avg LOC / PR",
		align: "right",
		sort: row => row.avgLocPerPr,
		render: row => <span className="num muted">{formatInteger(Math.round(row.avgLocPerPr))}</span>,
	},
];
