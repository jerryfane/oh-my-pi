/**
 * Wait out a provider usage-limit reset while watching for newly usable
 * credentials (same-process or cross-process logins, or early-lifted blocks).
 *
 * Keeps sleeping when unrelated providers change, when a new account is itself
 * blocked or disallowed by session affinity, when a blocked account merely
 * refreshes its OAuth token, or when a block simply expires naturally (which
 * ends via the wait deadline so retry budgets are never bypassed). Applies
 * bounded random jitter on a credential wake so a fleet of waiting sessions
 * does not stampede a newly signed-in account in the same millisecond.
 */
import { scheduler } from "node:timers/promises";
import type { AuthStorage, CredentialBlockStatus } from "@oh-my-pi/pi-ai";
import { logger, MAX_TIMER_DELAY_MS, sleepUntil } from "@oh-my-pi/pi-utils";

/** Default cross-process poll cadence while sleeping on a usage-limit reset. */
export const DEFAULT_USAGE_RESET_POLL_INTERVAL_MS = 10_000;
/** Default upper bound on random wake jitter so many waiting sessions stagger their retries. */
export const DEFAULT_USAGE_RESET_WAKE_JITTER_MAX_MS = 5_000;

export type UsageResetWaitResult = "deadline" | "credential";

export interface UsableCredentialSnapshot {
	/** Eligible pool entries for `(provider, sessionId, modelId)` keyed by durable credential row id. */
	readonly blocks: ReadonlyMap<number, CredentialBlockStatus>;
	/** Active higher-precedence non-pool override (`"runtime"` or `"config"`), if any. */
	readonly overrideKind: "runtime" | "config" | undefined;
}

export interface UsageResetWaitTiming {
	readonly pollIntervalMs: number;
	readonly jitterMaxMs: number;
	readonly random: () => number;
}

/** Default wait timing; exported as a function so integration tests can stub it cleanly. */
export function resolveUsageResetWaitTiming(): UsageResetWaitTiming {
	return {
		pollIntervalMs: DEFAULT_USAGE_RESET_POLL_INTERVAL_MS,
		jitterMaxMs: DEFAULT_USAGE_RESET_WAKE_JITTER_MAX_MS,
		random: Math.random,
	};
}

/** Capture the currently eligible pool credentials and active override for a provider request. */
export function snapshotUsableCredentials(
	authStorage: AuthStorage,
	provider: string,
	sessionId: string | undefined,
	modelId: string,
): UsableCredentialSnapshot {
	const blocks = new Map<number, CredentialBlockStatus>();
	for (const entry of authStorage.limits.credentialBlocks(provider, sessionId, modelId)) {
		blocks.set(entry.credentialId, entry);
	}
	const sourceKind = authStorage.keys.source(provider)?.kind;
	const overrideKind = sourceKind === "runtime" || sourceKind === "config" ? sourceKind : undefined;
	return { blocks, overrideKind };
}

export interface NewlyUsableCredentialOptions {
	/**
	 * When true, treat natural expiry of a provider-timed block (`blockedUntilMs <= nowMs`)
	 * as a wake (used by latched watchers with no active sleep deadline). Defaults to false
	 * so active retry waits never mistake natural expiry for a fresh login and refund attempts.
	 */
	allowProviderTimedExpiry?: boolean;
}

/**
 * True when `after` exposes an unblocked eligible credential (or a newly
 * installed runtime/config override) that was not usable in `before`.
 */
export function hasNewlyUsableCredential(
	before: UsableCredentialSnapshot,
	after: UsableCredentialSnapshot,
	nowMs = Date.now(),
	options?: NewlyUsableCredentialOptions,
): boolean {
	const allowProviderTimedExpiry = options?.allowProviderTimedExpiry === true;
	for (const [credentialId, entry] of after.blocks) {
		if (entry.blockedUntilMs !== undefined) continue;
		const prior = before.blocks.get(credentialId);
		if (prior === undefined) return true;
		// Wake when a block was cleared explicitly before its stated expiry
		// (e.g. re-auth or manual reset). Natural expiry of a provider-timed block
		// only wakes latched watchers that explicitly opt in; guessed backoffs never wake.
		if (prior.blockedUntilMs !== undefined) {
			if (prior.blockedUntilMs > nowMs) return true;
			if (allowProviderTimedExpiry && prior.providerTimed) return true;
		}
	}
	if (after.overrideKind !== undefined && after.overrideKind !== before.overrideKind) {
		return true;
	}
	return false;
}

export interface WatchUsableCredentialOptions extends NewlyUsableCredentialOptions {
	authStorage: AuthStorage;
	provider: string;
	sessionId: string | undefined;
	modelId: string;
	initialSnapshot?: UsableCredentialSnapshot;
	pollIntervalMs?: number;
	now?: () => number;
	/** Called once when a newly usable credential appears; watcher stops automatically. */
	onWake: () => void;
	/** Called after a non-waking check with the latest snapshot and a `recheck` trigger (e.g. for a deadline timer). */
	onUnchanged?: (snapshot: UsableCredentialSnapshot, nowMs: number, recheck: () => void) => void;
}

/**
 * Subscribe to same-process generation updates and poll for cross-process
 * store commits until {@link hasNewlyUsableCredential} trips or the returned
 * stop function is called.
 */
export function watchUsableCredentialChanges(options: WatchUsableCredentialOptions): () => void {
	const { authStorage, provider, sessionId, modelId, onWake, onUnchanged } = options;
	const nowFn = options.now ?? Date.now;
	const pollIntervalMs = Math.max(1, options.pollIntervalMs ?? resolveUsageResetWaitTiming().pollIntervalMs);
	const predicateOptions: NewlyUsableCredentialOptions | undefined = options.allowProviderTimedExpiry
		? { allowProviderTimedExpiry: true }
		: undefined;

	let baseline = options.initialSnapshot ?? snapshotUsableCredentials(authStorage, provider, sessionId, modelId);
	let stopped = false;
	let polling = false;
	let checkQueued = false;
	let pollTimer: ReturnType<typeof setInterval> | undefined;
	let unsubscribe: (() => void) | undefined;

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		unsubscribe?.();
		unsubscribe = undefined;
		if (pollTimer !== undefined) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
	};

	const check = (): boolean => {
		if (stopped) return false;
		const nowMs = nowFn();
		let current: UsableCredentialSnapshot;
		try {
			current = snapshotUsableCredentials(authStorage, provider, sessionId, modelId);
		} catch (error) {
			logger.debug("Usage-reset credential check failed", {
				provider,
				error: error instanceof Error ? error.message : String(error),
			});
			return false;
		}
		if (hasNewlyUsableCredential(baseline, current, nowMs, predicateOptions)) {
			stop();
			onWake();
			return true;
		}
		// Keep tracking latest state for latched watchers that re-arm on unchanged checks;
		// active sleep waits keep their initial baseline so multi-step changes stay visible.
		if (onUnchanged) {
			baseline = current;
			onUnchanged(current, nowMs, () => {
				check();
			});
		}
		return false;
	};

	const scheduleCheck = (): void => {
		// Pool notifications can precede local block/bookkeeping updates; defer
		// to the end of the microtask so both credentials and blocks are settled.
		if (checkQueued || stopped) return;
		checkQueued = true;
		queueMicrotask(() => {
			checkQueued = false;
			check();
		});
	};

	const pollOnce = async (): Promise<void> => {
		if (stopped || polling) return;
		polling = true;
		try {
			await authStorage.credentials.poll();
		} catch (error) {
			logger.debug("Usage-reset credential poll failed", {
				provider,
				error: error instanceof Error ? error.message : String(error),
			});
		} finally {
			polling = false;
		}
		check();
	};

	unsubscribe = authStorage.credentials.onGeneration(scheduleCheck);
	if (!check()) {
		pollTimer = setInterval(() => {
			void pollOnce();
		}, pollIntervalMs);
		pollTimer.unref?.();
		void pollOnce();
	}
	return stop;
}

export type UsageResetWaitSchedule =
	| {
			/** Wall-clock deadline (uses `sleepUntil` so waits advance across host suspend). */
			deadlineMs: number;
			delayMs?: undefined;
	  }
	| {
			/** Relative duration (uses `scheduler.wait`, falling back to `sleepUntil` past `MAX_TIMER_DELAY_MS`). */
			delayMs: number;
			deadlineMs?: undefined;
	  };

export type UsageResetWaitOptions = UsageResetWaitSchedule & {
	authStorage: AuthStorage;
	provider: string;
	sessionId: string | undefined;
	modelId: string;
	signal?: AbortSignal;
	/** Optional snapshot captured right after usage-limit marking to close pre-sleep gaps. */
	initialSnapshot?: UsableCredentialSnapshot;
	/** Optional jitter sleep override for deterministic testing. */
	jitterWait?: (ms: number, signal?: AbortSignal) => Promise<void>;
	pollIntervalMs?: number;
	jitterMaxMs?: number;
	random?: () => number;
	now?: () => number;
};

function defaultJitterWait(ms: number, signal?: AbortSignal): Promise<void> {
	return scheduler.wait(ms, { signal });
}

/**
 * Sleep until a usage-limit reset elapses or until a newly usable credential
 * appears for `(provider, sessionId, modelId)`. Returns `"credential"` when
 * woken early by a new/early-unblocked credential (after abortable jitter), or
 * `"deadline"` when the original wait elapsed normally.
 */
export async function waitForUsageResetOrCredential(options: UsageResetWaitOptions): Promise<UsageResetWaitResult> {
	const { authStorage, provider, sessionId, modelId, signal } = options;
	signal?.throwIfAborted();

	const nowFn = options.now ?? Date.now;
	const deadlineMs = options.deadlineMs ?? nowFn() + options.delayMs;
	const remainingAtStart = options.deadlineMs !== undefined ? options.deadlineMs - nowFn() : options.delayMs;
	if (!(remainingAtStart > 0)) {
		return "deadline";
	}

	const defaults = resolveUsageResetWaitTiming();
	const jitterMaxMs = Math.max(0, options.jitterMaxMs ?? defaults.jitterMaxMs);
	const randomFn = options.random ?? defaults.random;
	const jitterWait = options.jitterWait ?? defaultJitterWait;

	const wakeController = new AbortController();
	let wokenByCredential = false;

	const onCallerAbort = (): void => {
		wakeController.abort(signal?.reason);
	};
	signal?.addEventListener("abort", onCallerAbort, { once: true });

	const stopWatching = watchUsableCredentialChanges({
		authStorage,
		provider,
		sessionId,
		modelId,
		initialSnapshot: options.initialSnapshot,
		pollIntervalMs: options.pollIntervalMs ?? defaults.pollIntervalMs,
		now: nowFn,
		onWake: () => {
			if (signal?.aborted) return;
			wokenByCredential = true;
			wakeController.abort();
		},
	});

	try {
		if (!wokenByCredential) {
			const sleepPromise =
				options.delayMs !== undefined && options.delayMs <= MAX_TIMER_DELAY_MS
					? scheduler.wait(options.delayMs, { signal: wakeController.signal })
					: sleepUntil(deadlineMs, wakeController.signal);
			try {
				await sleepPromise;
			} catch (error) {
				if (signal?.aborted || !wokenByCredential) {
					throw error;
				}
			}
		}
	} finally {
		stopWatching();
		signal?.removeEventListener("abort", onCallerAbort);
	}

	signal?.throwIfAborted();
	if (!wokenByCredential) {
		return "deadline";
	}

	const remainingMs = Math.max(0, deadlineMs - nowFn());
	const jitterCapMs = Math.min(jitterMaxMs, remainingMs);
	if (jitterCapMs > 0) {
		const rawSample = randomFn();
		const sample = Number.isFinite(rawSample) ? Math.min(1, Math.max(0, rawSample)) : 0;
		const jitterMs = Math.floor(sample * jitterCapMs);
		if (jitterMs > 0) {
			await jitterWait(jitterMs, signal);
		}
	}

	signal?.throwIfAborted();
	return "credential";
}
