/** Usage-limit waits that end early on a new login or recovered cached usage. */
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { logger, sleepUntil } from "@oh-my-pi/pi-utils";

/** How often a wait checks for logins. Sessions poll out of phase, so a login does not wake them all at once. */
const LOGIN_POLL_MS = 5_000;

/**
 * Base interval between cached usage re-checks during long usage-limit waits.
 * Jittered by ±20% (8–12 minutes) so waiting seats sharing one broker-cached
 * account do not stampede at once when quota recovers before the stated reset.
 */
const USAGE_POLL_MS = 10 * 60_000;
const USAGE_POLL_JITTER_RATIO = 0.2;

/** The request blocked by a usage limit. */
interface UsageLimitedRequest {
	provider: string;
	modelId: string;
	sessionId: string;
	baseUrl?: string;
}

/**
 * Waits out a usage limit, or until either an account signed in after
 * construction can serve the request or a periodic cached usage check heals an
 * initially-blocked credential before its stated reset. Used by turn retries
 * and auto-compaction, whose waits can last days with `retry.waitForUsageReset`.
 *
 * Accounts that were already unblocked at construction never end the wait
 * early, and a short block expiring on its own clock without early healing
 * does not cut the caller's deadline short.
 */
export class UsageResetWait {
	readonly #auth: AuthStorage;
	readonly #request: UsageLimitedRequest;
	readonly #knownCredentialIds: ReadonlySet<number>;
	readonly #blockedUntilAtStart: ReadonlyMap<number, number>;

	constructor(auth: AuthStorage, request: UsageLimitedRequest) {
		this.#auth = auth;
		this.#request = request;
		const initialBlocks = this.#credentialBlocks();
		this.#knownCredentialIds = new Set(initialBlocks.map(block => block.credentialId));
		this.#blockedUntilAtStart = new Map(
			initialBlocks
				.filter((block): block is typeof block & { blockedUntilMs: number } => block.blockedUntilMs !== undefined)
				.map(block => [block.credentialId, block.blockedUntilMs]),
		);
	}

	/**
	 * Resolves at the wall-clock `deadlineMs`, on a usable new login, or when a
	 * periodic cached usage re-check confirms an initially-blocked account's
	 * quota is available again; rejects when `signal` aborts.
	 */
	async until(deadlineMs: number, signal: AbortSignal): Promise<void> {
		let nextUsagePollAtMs =
			this.#blockedUntilAtStart.size > 0 ? Date.now() + this.#nextUsagePollDelayMs() : Number.POSITIVE_INFINITY;
		while (true) {
			const nowMs = Date.now();
			if (nowMs >= deadlineMs) return;
			const pollAtMs = Math.min(nowMs + LOGIN_POLL_MS, nextUsagePollAtMs);
			if (pollAtMs >= deadlineMs) return sleepUntil(deadlineMs, signal);
			await sleepUntil(pollAtMs, signal);
			const signedIn = await this.#hasUsableNewLogin();
			signal.throwIfAborted();
			if (signedIn) return;
			if (Date.now() >= nextUsagePollAtMs) {
				nextUsagePollAtMs = Date.now() + this.#nextUsagePollDelayMs();
				const recovered = await this.#hasRecoveredUsage(signal);
				signal.throwIfAborted();
				if (recovered) return;
			}
		}
	}

	#nextUsagePollDelayMs(): number {
		const spread = (Math.random() * 2 - 1) * USAGE_POLL_JITTER_RATIO;
		return Math.round(USAGE_POLL_MS * (1 + spread));
	}

	#credentialBlocks() {
		const { provider, sessionId, modelId } = this.#request;
		return this.#auth.limits.credentialBlocks(provider, sessionId, modelId);
	}

	async #hasUsableNewLogin(): Promise<boolean> {
		try {
			await this.#auth.credentials.poll();
			return this.#credentialBlocks().some(
				block => block.blockedUntilMs === undefined && !this.#knownCredentialIds.has(block.credentialId),
			);
		} catch (error) {
			// The reset deadline still ends the wait.
			logger.debug("Login check during a usage-limit wait failed", { error: String(error) });
			return false;
		}
	}

	async #hasRecoveredUsage(signal: AbortSignal): Promise<boolean> {
		try {
			const baseUrl = this.#request.baseUrl;
			await this.#auth.usage?.reports?.({
				provider: this.#request.provider,
				baseUrlResolver: baseUrl ? () => baseUrl : undefined,
				background: true,
				signal,
			});
			signal.throwIfAborted();
			const nowMs = Date.now();
			return this.#credentialBlocks().some(block => {
				if (block.blockedUntilMs !== undefined) return false;
				const initialBlockedUntilMs = this.#blockedUntilAtStart.get(block.credentialId);
				return initialBlockedUntilMs !== undefined && nowMs < initialBlockedUntilMs;
			});
		} catch (error) {
			if (signal.aborted) throw error;
			// The reset deadline still ends the wait.
			logger.debug("Usage check during a usage-limit wait failed", { error: String(error) });
			return false;
		}
	}
}
