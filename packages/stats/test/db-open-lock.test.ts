import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import * as db from "@oh-my-pi/omp-stats/db";
import { refreshRollups } from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { getStatsDbPath } from "@oh-my-pi/pi-utils";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-open-lock-");

function request(entryId: string, timestamp: number): MessageStats {
	return {
		sessionFile: "/tmp/open-lock.jsonl",
		entryId,
		folder: "/work/a",
		model: "model-x",
		provider: "prov",
		api: "openai-responses",
		timestamp,
		duration: 2000,
		ttft: 300,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 100,
			output: 40,
			cacheRead: 60,
			cacheWrite: 0,
			totalTokens: 200,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
		},
		agentType: "main",
	};
}

/** Hold the write lock from another connection while `fn` runs. */
async function whileLocked<T>(fn: () => Promise<T> | T): Promise<T> {
	const writer = new Database(getStatsDbPath());
	writer.run("BEGIN IMMEDIATE");
	writer.run("INSERT OR REPLACE INTO meta (key, value) VALUES ('open-lock-test', 'held')");
	try {
		return await fn();
	} finally {
		writer.run("ROLLBACK");
		writer.close();
	}
}

/** Run `fn` in a whole-hour timezone, where daily activity reads the hourly rollup. */
async function inUtc(fn: () => Promise<void>): Promise<void> {
	const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
	const previousTz = process.env.TZ;
	process.env.TZ = "UTC";
	try {
		await fn();
	} finally {
		// Put back the zone seen before: UTC under bun test's pin, or the host's zone
		// when an earlier file in this process deleted TZ. Deleting TZ here would drop
		// the pin and run later files in the host's zone.
		process.env.TZ = previousTz ?? zone;
	}
	expect(Intl.DateTimeFormat().resolvedOptions().timeZone).toBe(zone);
}

describe("opening the stats database", () => {
	it("reopens an initialized database without taking the write lock", async () => {
		await db.initDb();
		db.insertMessageStats([request("a", Date.now() - 60 * 60_000)]);
		db.closeDb();
		// Another process mid-write: a write here would wait out the busy timeout
		// and reject with "database is locked".
		const started = performance.now();
		const outcome = await whileLocked(() => db.initDb()).then(
			() => "opened",
			(error: unknown) => String(error),
		);
		expect(outcome).toBe("opened");
		expect(performance.now() - started).toBeLessThan(2_000);
	}, 20_000);

	it("reads the daily activity while another connection holds the write lock", async () => {
		await db.initDb();
		const timestamp = Date.now() - 60 * 60_000;
		db.insertMessageStats([request("a", timestamp), request("b", timestamp + 1)]);
		await refreshRollups();
		db.closeDb();
		const points = await whileLocked(() => db.readDailyActivity());
		expect(points?.reduce((sum, point) => sum + point.requests, 0)).toBe(2);
	}, 20_000);

	it("reads the raw rows when the stored rollup was built under another version", async () => {
		await inUtc(async () => {
			await db.initDb();
			const timestamp = Date.now() - 60 * 60_000;
			db.insertMessageStats([request("a", timestamp), request("b", timestamp + 1)]);
			await refreshRollups();
			db.closeDb();
			// Another build's rollup: same columns, other fact definitions. Only a
			// writable open rebuilds it, which the read-only paint never does.
			const other = new Database(getStatsDbPath());
			other.run("UPDATE message_rollup SET requests = requests * 10");
			other.run("UPDATE meta SET value = 'other' WHERE key = 'rollup_version'");
			other.close();
			const points = db.readDailyActivity();
			expect(points?.reduce((sum, point) => sum + point.requests, 0)).toBe(2);
		});
	}, 20_000);

	it("reads the raw rows of a database written before the hourly rollup", async () => {
		await inUtc(async () => {
			await db.initDb();
			db.insertMessageStats([request("a", Date.now() - 60 * 60_000)]);
			db.closeDb();
			const legacy = new Database(getStatsDbPath());
			legacy.run("DROP TABLE message_rollup");
			legacy.run("DROP TABLE rollup_dirty");
			legacy.run("DELETE FROM meta WHERE key = 'rollup_version'");
			legacy.close();
			const points = db.readDailyActivity();
			expect(points?.reduce((sum, point) => sum + point.requests, 0)).toBe(1);
		});
	}, 20_000);

	it("reads no activity before any database exists", () => {
		expect(db.readDailyActivity()).toBeNull();
	});

	it("does not publish an unmigrated db singleton when initDb fails on a transient write lock and completes backfills on retry", async () => {
		await db.initDb();
		const ts = Date.now() - 60_000;
		db.insertMessageStats([
			{
				...request("agy-lock-retry", ts),
				provider: "agy-cli",
				api: "agy-cli",
				model: "gemini-4-neon-high",
				usage: {
					input: 1_000_000,
					output: 100_000,
					cacheRead: 1_000_000,
					cacheWrite: 0,
					totalTokens: 2_100_000,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		]);
		db.closeDb();

		// Put the database in a pending-backfill state so initDb must write during migrations.
		const raw = new Database(getStatsDbPath());
		raw.run(
			"UPDATE messages SET cost_input = 0, cost_output = 0, cost_cache_read = 0, cost_cache_write = 0, cost_total = 0, cost_no_cache_input = 0, cost_unpriced = 1 WHERE entry_id = 'agy-lock-retry'",
		);
		raw.run("DELETE FROM meta WHERE key = 'agy_cli_catalog_cost_v1'");
		raw.close();

		const prevTimeout = process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
		process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = "25";
		try {
			await expect(whileLocked(() => db.initDb())).rejects.toThrow(/locked|busy/i);
			// Failed init must close its handle and leave the singleton unset so retry re-runs migrations.
			expect(db.currentDb()).toBeNull();

			// Retry after the transient lock clears: migrations must run and backfill the agy-cli row.
			await db.initDb();
			expect(db.currentDb()).not.toBeNull();
			const row = db
				.currentDb()!
				.query<{ cost_total: number; cost_no_cache_input: number; cost_unpriced: number }, []>(
					"SELECT cost_total, cost_no_cache_input, cost_unpriced FROM messages WHERE entry_id = 'agy-lock-retry'",
				)
				.get();
			expect(row?.cost_total).toBeCloseTo(4.65, 6);
			expect(row?.cost_no_cache_input).toBeCloseTo(6.0, 6);
			expect(row?.cost_unpriced).toBe(0);
			const sentinel = db
				.currentDb()!
				.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'agy_cli_catalog_cost_v1'")
				.get();
			expect(sentinel?.value).toBe("complete");
		} finally {
			if (prevTimeout === undefined) delete process.env[db.STATS_BUSY_TIMEOUT_MS_ENV];
			else process.env[db.STATS_BUSY_TIMEOUT_MS_ENV] = prevTimeout;
		}
	}, 20_000);
});
