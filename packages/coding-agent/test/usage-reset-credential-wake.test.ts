import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AssistantMessage, Context, CredentialBlockStatus, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { withAuth } from "@oh-my-pi/pi-ai/auth-retry";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as usageResetWait from "@oh-my-pi/pi-coding-agent/session/usage-reset-wait";
import {
	DEFAULT_USAGE_RESET_POLL_INTERVAL_MS,
	DEFAULT_USAGE_RESET_WAKE_JITTER_MAX_MS,
	hasNewlyUsableCredential,
	type UsableCredentialSnapshot,
	waitForUsageResetOrCredential,
} from "@oh-my-pi/pi-coding-agent/session/usage-reset-wait";
import type { MainThreadLink } from "@oh-my-pi/pi-coding-agent/thread/protocol";
import type { WorkerPeer } from "@oh-my-pi/pi-coding-agent/thread/services";
import { authService } from "@oh-my-pi/pi-coding-agent/thread/services/auth";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AuthProbe, AuthTestGlobals } from "./fixtures/auth-service-worker";
import { bundled, emptyUsage, lastAssistant } from "./helpers/retry-fallback-harness";
import { spawnLinkedWorker } from "./helpers/t-coding-agen-34";

const CODEX_MODEL = "openai-codex/gpt-5.6-sol";
const DEVIN_MODEL = "devin/swe-1-6";
const THREE_DAYS_23H_MS = 342_000_000;
const THREE_DAYS_23H_ERROR = `Openai-codex account usage limit reached; resets in 3d23h (retry-after-ms=${THREE_DAYS_23H_MS})`;
const DEVIN_MODEL_CAP =
	"Devin stream error resource_exhausted: You have reached the rate limit for this model. Please try again later or switch to a different model. Your limit will reset in 20 hours 2 minutes (at Nov 30 18:01 UTC).";
const BUN_BIN = process.execPath;
const AI_PACKAGE_INDEX = path.resolve(import.meta.dir, "../../ai/src/index.ts");

async function resolveBearer(options: SimpleStreamOptions | undefined): Promise<string> {
	const apiKey = options?.apiKey as ApiKey | undefined;
	const resolved = typeof apiKey === "function" ? await apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected bearer token to be resolved");
	return bearer;
}

function makeFakeOAuth(label: string) {
	return {
		type: "oauth" as const,
		access: `fake-access-${label}`,
		refresh: `fake-refresh-${label}`,
		expires: Date.now() + 24 * 3_600_000,
		accountId: `fake-acct-${label}`,
		email: `${label}@example.invalid`,
	};
}

function makeErrorStream(model: Model, errorMessage: string, errorStatus = 429): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "error",
			errorMessage,
			errorStatus,
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "error", reason: "error", error: message });
		stream.end();
	});
	return stream;
}

function makeSuccessStream(model: Model, text: string): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	queueMicrotask(() => {
		const message: AssistantMessage = {
			role: "assistant",
			content: [{ type: "text", text }],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: emptyUsage(),
			stopReason: "stop",
			timestamp: Date.now(),
		};
		stream.push({ type: "start", partial: message });
		stream.push({ type: "text_start", contentIndex: 0, partial: message });
		stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
		stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
		stream.push({ type: "done", reason: "stop", message });
		stream.end();
	});
	return stream;
}

async function runChildScript(script: string): Promise<void> {
	const proc = Bun.spawn([BUN_BIN, "-e", script], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (exitCode !== 0) {
		throw new Error(`Child process failed (${exitCode}): ${stderr}`);
	}
}

async function addCredentialInChildProcess(
	dbPath: string,
	provider: string,
	label: string,
	options?: { blockedMs?: number },
): Promise<void> {
	const script = `
		import { AuthStorage, SqliteAuthCredentialStore } from ${JSON.stringify(AI_PACKAGE_INDEX)};
		const store = await SqliteAuthCredentialStore.open(${JSON.stringify(dbPath)});
		const auth = new AuthStorage(store);
		await auth.credentials.upsert(${JSON.stringify(provider)}, {
			type: "oauth",
			access: ${JSON.stringify(`fake-access-${label}`)},
			refresh: ${JSON.stringify(`fake-refresh-${label}`)},
			expires: Date.now() + 24 * 3_600_000,
			accountId: ${JSON.stringify(`fake-acct-${label}`)},
			email: ${JSON.stringify(`${label}@example.invalid`)},
		});
		${
			options?.blockedMs
				? `
		const rows = store.listAuthCredentials(${JSON.stringify(provider)});
		const added = rows.find(r => r.credential.type === "oauth" && r.credential.accountId === ${JSON.stringify(`fake-acct-${label}`)});
		if (added) {
			store.upsertCredentialBlock({
				credentialId: added.id,
				providerKey: ${JSON.stringify(`${provider}:oauth`)},
				blockScope: "",
				blockedUntilMs: Date.now() + ${options.blockedMs},
			});
		}
		`
				: ""
		}
		auth.close();
	`;
	await runChildScript(script);
}

async function clearBlocksInChildProcess(dbPath: string): Promise<void> {
	await runChildScript(`
		import { Database } from "bun:sqlite";
		const db = new Database(${JSON.stringify(dbPath)});
		db.run("DELETE FROM auth_credential_blocks");
		db.close();
	`);
}

async function refreshTokenInChildProcess(
	dbPath: string,
	provider: string,
	label: string,
	newAccess: string,
): Promise<void> {
	await runChildScript(`
		import { AuthStorage, SqliteAuthCredentialStore } from ${JSON.stringify(AI_PACKAGE_INDEX)};
		const store = await SqliteAuthCredentialStore.open(${JSON.stringify(dbPath)});
		const auth = new AuthStorage(store);
		await auth.credentials.upsert(${JSON.stringify(provider)}, {
			type: "oauth",
			access: ${JSON.stringify(newAccess)},
			refresh: ${JSON.stringify(`fake-refresh-${label}`)},
			expires: Date.now() + 48 * 3_600_000,
			accountId: ${JSON.stringify(`fake-acct-${label}`)},
			email: ${JSON.stringify(`${label}@example.invalid`)},
		});
		auth.close();
	`);
}

/** Deterministic PRNG (mulberry32) for seeded property tests. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = Math.imul(a ^ (a >>> 15), 1 | a);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Trigger threshold auto-compaction via a synthetic assistant turn over the context threshold. */
function triggerThresholdCompaction(session: AgentSession, model: Model): void {
	const contextWindow = model.contextWindow ?? 200_000;
	const tokens = Math.floor(contextWindow * 0.9);
	const assistantTurn: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "Done." }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage: {
			input: tokens,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: tokens,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
	session.agent.replaceMessages([
		{ role: "user", content: "first prompt", timestamp: Date.now() - 10 },
		assistantTurn,
	]);
	session.agent.emitExternalEvent({ type: "message_end", message: assistantTurn });
	session.agent.emitExternalEvent({ type: "agent_end", messages: [assistantTurn] });
}

/**
 * Wrap a per-bearer handler through the real `withApiKeyRetry` path so the
 * session's `ModelRegistry.resolver` runs rotation and block marking identically
 * to real provider streams.
 */
function makeResolvingSideStreamFn(
	onRequest: (model: Model, bearer: string) => { text: string } | { error: Error },
): NonNullable<AgentSessionConfig["sideStreamFn"]> {
	return (reqModel, _context, options) => {
		const stream = new AssistantMessageEventStream();
		void (async () => {
			try {
				const text = await withAuth(
					options?.apiKey,
					async bearer => {
						const outcome = onRequest(reqModel, bearer);
						if ("error" in outcome) throw outcome.error;
						return outcome.text;
					},
					{ signal: options?.signal },
				);
				const message: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text }],
					api: reqModel.api,
					provider: reqModel.provider,
					model: reqModel.id,
					usage: emptyUsage(),
					stopReason: "stop",
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
				stream.end();
			} catch (error) {
				const err = error instanceof Error ? error : new Error(String(error));
				const message: AssistantMessage = {
					role: "assistant",
					content: [],
					api: reqModel.api,
					provider: reqModel.provider,
					model: reqModel.id,
					usage: emptyUsage(),
					stopReason: "error",
					errorMessage: err.message,
					errorStatus: AIError.status(err),
					errorId: AIError.classify(err, reqModel.api),
					timestamp: Date.now(),
				};
				stream.push({ type: "start", partial: message });
				stream.push({ type: "error", reason: "error", error: message });
				stream.end();
			}
		})();
		return stream;
	};
}

describe("usage-reset wait wakes on new credentials", () => {
	const tempDirs: TempDir[] = [];
	const authStorages: AuthStorage[] = [];
	const sessions: AgentSession[] = [];
	let activeWorker: Worker | undefined;
	let activeLink: MainThreadLink | undefined;

	afterEach(async () => {
		activeLink?.close("test done");
		activeLink = undefined;
		await activeWorker?.terminate();
		activeWorker = undefined;
		while (sessions.length > 0) await sessions.pop()?.dispose();
		while (authStorages.length > 0) authStorages.pop()?.close();
		while (tempDirs.length > 0) tempDirs.pop()?.removeSync();
		vi.restoreAllMocks();
	});

	async function createSession(options: {
		modelId?: string;
		provider?: string;
		streamFn: (
			model: Model,
			context: Context,
			streamOptions?: SimpleStreamOptions,
		) => AssistantMessageEventStream | Promise<AssistantMessageEventStream>;
		sideStreamFn?: AgentSessionConfig["sideStreamFn"];
		settings?: Readonly<Record<string, unknown>>;
		initialAccounts?: readonly string[];
	}) {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		const model = bundled(options.modelId ?? CODEX_MODEL);
		const provider = options.provider ?? model.provider;
		const dir = TempDir.createSync("@omp-usage-wake-");
		tempDirs.push(dir);
		const dbPath = path.join(dir.path(), "fake-agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const authStorage = new AuthStorage(store);
		authStorages.push(authStorage);
		const accounts = options.initialAccounts ?? ["exhausted-1"];
		await authStorage.credentials.set(
			provider,
			accounts.map(label => makeFakeOAuth(label)),
		);

		const settings = Settings.isolated({
			"retry.enabled": true,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.modelFallback": false,
			"retry.waitForUsageReset": true,
			...options.settings,
		});
		const modelRegistry = new ModelRegistry(authStorage, path.join(dir.path(), "models.yml"));
		const sessionManager = SessionManager.inMemory(dir.path());
		const agent: Agent = new Agent({
			initialState: { systemPrompt: ["Test"], model, tools: [], messages: [] },
			streamFn: options.streamFn,
			getApiKey: target => modelRegistry.resolver(target, agent.sessionId),
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			...(options.sideStreamFn ? { sideStreamFn: options.sideStreamFn } : {}),
		});
		sessions.push(session);
		return { dir, dbPath, store, authStorage, modelRegistry, sessionManager, agent, session, model };
	}

	it("wakes on cross-process login, switches to the new account, and does not burn a retry attempt", async () => {
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 30,
			jitterMaxMs: 0,
			random: () => 0,
		});

		const seenBearers: string[] = [];
		let freshTransientFailures = 0;
		const retryStarted = Promise.withResolvers<void>();

		const { dbPath, session } = await createSession({
			settings: { "retry.maxRetries": 1 },
			streamFn: async (reqModel, _context, options) => {
				const bearer = await resolveBearer(options);
				seenBearers.push(bearer);
				if (bearer === "fake-access-exhausted-1") {
					return makeErrorStream(reqModel, THREE_DAYS_23H_ERROR, 429);
				}
				// Prove the credential-wake retry did not consume the single retry attempt.
				if (bearer === "fake-access-fresh-2" && freshTransientFailures === 0) {
					freshTransientFailures++;
					return makeErrorStream(reqModel, "500 temporary upstream error", 500);
				}
				return makeSuccessStream(reqModel, `continued-with:${bearer}`);
			},
		});

		const events: AgentSessionEvent[] = [];
		session.subscribe(event => {
			events.push(event);
			if (event.type === "auto_retry_start") retryStarted.resolve();
		});

		const promptPromise = session.prompt("resume when another process logs in");
		await retryStarted.promise;
		await addCredentialInChildProcess(dbPath, "openai-codex", "fresh-2");

		const outcome = await Promise.race([
			promptPromise.then(() => "completed" as const),
			Bun.sleep(5_000).then(() => "timed_out" as const),
		]);
		expect(outcome).toBe("completed");
		expect(seenBearers).toEqual(["fake-access-exhausted-1", "fake-access-fresh-2", "fake-access-fresh-2"]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "continued-with:fake-access-fresh-2" }]);
		expect(events.filter(e => e.type === "auto_retry_start").map(e => e.attempt)).toEqual([1, 1]);
		expect(events.filter(e => e.type === "auto_retry_end")).toEqual([
			expect.objectContaining({ type: "auto_retry_end", success: true, attempt: 1 }),
		]);
		expect(session.isRetrying).toBe(false);
	}, 15_000);

	it("wakes immediately on same-process login without waiting for the poll interval", async () => {
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 60_000,
			jitterMaxMs: 0,
			random: () => 0,
		});

		const seenBearers: string[] = [];
		const retryStarted = Promise.withResolvers<void>();
		const { authStorage, session } = await createSession({
			streamFn: async (reqModel, _context, options) => {
				const bearer = await resolveBearer(options);
				seenBearers.push(bearer);
				if (bearer === "fake-access-exhausted-1") {
					return makeErrorStream(reqModel, THREE_DAYS_23H_ERROR, 429);
				}
				return makeSuccessStream(reqModel, `same-process:${bearer}`);
			},
		});

		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarted.resolve();
		});

		const promptPromise = session.prompt("resume on same-process login");
		await retryStarted.promise;
		await authStorage.credentials.upsert("openai-codex", makeFakeOAuth("same-proc-2"));

		const outcome = await Promise.race([
			promptPromise.then(() => "completed" as const),
			Bun.sleep(2_000).then(() => "timed_out" as const),
		]);
		expect(outcome).toBe("completed");
		expect(seenBearers).toEqual(["fake-access-exhausted-1", "fake-access-same-proc-2"]);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "same-process:fake-access-same-proc-2" }]);
	}, 15_000);

	it("wakes when the blocked account's block is cleared early in another process", async () => {
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 30,
			jitterMaxMs: 0,
			random: () => 0,
		});

		let attempts = 0;
		const retryStarted = Promise.withResolvers<void>();
		const { dbPath, session } = await createSession({
			streamFn: async (reqModel, _context, options) => {
				const bearer = await resolveBearer(options);
				attempts++;
				if (attempts === 1) return makeErrorStream(reqModel, THREE_DAYS_23H_ERROR, 429);
				return makeSuccessStream(reqModel, `unblocked:${bearer}`);
			},
		});

		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarted.resolve();
		});

		const promptPromise = session.prompt("resume when current account is unblocked");
		await retryStarted.promise;
		await clearBlocksInChildProcess(dbPath);

		const outcome = await Promise.race([
			promptPromise.then(() => "completed" as const),
			Bun.sleep(5_000).then(() => "timed_out" as const),
		]);
		expect(outcome).toBe("completed");
		expect(attempts).toBe(2);
		expect(lastAssistant(session).content).toEqual([{ type: "text", text: "unblocked:fake-access-exhausted-1" }]);
	}, 15_000);

	it("stays asleep on unrelated provider login, blocked new account, restricted account, token refresh, and unrelated DB writes", async () => {
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 25,
			jitterMaxMs: 0,
			random: () => 0,
		});

		let calls = 0;
		const retryStarted = Promise.withResolvers<void>();
		const { dbPath, authStorage, session } = await createSession({
			streamFn: reqModel => {
				calls++;
				return makeErrorStream(reqModel, THREE_DAYS_23H_ERROR, 429);
			},
		});

		const lease = authStorage.sessions.restrict("openai-codex", session.sessionId, [
			"email:exhausted-1@example.invalid",
		]);
		session.subscribe(event => {
			if (event.type === "auto_retry_start") retryStarted.resolve();
		});

		const promptPromise = session.prompt("do not wake on unrelated changes");
		await retryStarted.promise;

		await addCredentialInChildProcess(dbPath, "anthropic", "unrelated-anthropic");
		await addCredentialInChildProcess(dbPath, "openai-codex", "also-blocked", { blockedMs: THREE_DAYS_23H_MS });
		await addCredentialInChildProcess(dbPath, "openai-codex", "not-in-pool");
		await refreshTokenInChildProcess(dbPath, "openai-codex", "exhausted-1", "fake-access-exhausted-1-refreshed");
		const rawDb = new Database(dbPath);
		rawDb.run("CREATE TABLE IF NOT EXISTS unrelated_noise (id INTEGER PRIMARY KEY, val TEXT)");
		rawDb.run("INSERT INTO unrelated_noise (val) VALUES ('noise')");
		rawDb.close();

		await Bun.sleep(200);
		expect(calls).toBe(1);
		expect(session.isRetrying).toBe(true);

		authStorage.sessions.unrestrict("openai-codex", session.sessionId, lease);
		session.abortRetry();
		await session.abort();
		await promptPromise.catch(() => {});
		expect(calls).toBe(1);
		expect(session.isRetrying).toBe(false);
	}, 15_000);

	it("wakes real auto-compaction through compact() and resolver without burning retry budget", async () => {
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 30,
			jitterMaxMs: 0,
			random: () => 0,
		});

		const seenBearers: string[] = [];
		let transientCount = 0;
		const waiting = Promise.withResolvers<void>();
		const sideStreamFn = makeResolvingSideStreamFn((_model, bearer) => {
			seenBearers.push(bearer);
			if (bearer === "fake-access-exhausted-1") {
				queueMicrotask(() => waiting.resolve());
				return { error: new AIError.ProviderHttpError(THREE_DAYS_23H_ERROR, 429) };
			}
			if (bearer === "fake-access-compaction-2" && transientCount === 0) {
				transientCount++;
				return { error: new AIError.ProviderHttpError("500 transient compaction error", 500) };
			}
			return { text: "<summary>compacted with new account</summary>" };
		});

		const { dbPath, session, sessionManager, model } = await createSession({
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"retry.maxRetries": 1,
				"retry.waitForUsageReset": true,
			},
			streamFn: reqModel => makeSuccessStream(reqModel, "unused"),
			sideStreamFn,
		});
		sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() - 10 });

		const done = Promise.withResolvers<{ errorMessage?: string }>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && !event.aborted) {
				done.resolve({ errorMessage: event.errorMessage });
			}
		});

		triggerThresholdCompaction(session, model);
		await waiting.promise;
		await Bun.sleep(40);
		await addCredentialInChildProcess(dbPath, "openai-codex", "compaction-2");

		const result = await Promise.race([done.promise, Bun.sleep(5_000).then(() => ({ errorMessage: "TIMED_OUT" }))]);
		await session.waitForIdle();

		expect(result.errorMessage).toBeUndefined();
		expect(seenBearers[0]).toBe("fake-access-exhausted-1");
		expect(seenBearers.slice(-2)).toEqual(["fake-access-compaction-2", "fake-access-compaction-2"]);
	}, 15_000);

	it("preserves model-scoped blocks during real auto-compaction instead of writing an account-wide block", async () => {
		const sideStreamFn = makeResolvingSideStreamFn(() => ({
			error: AIError.markModelScopedLimit(new AIError.ValidationError(DEVIN_MODEL_CAP)),
		}));

		const { store, authStorage, session, sessionManager, model } = await createSession({
			modelId: DEVIN_MODEL,
			provider: "devin",
			initialAccounts: ["devin-1"],
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"retry.maxRetries": 1,
				"retry.maxDelayMs": 100,
				"retry.waitForUsageReset": false,
			},
			streamFn: reqModel => makeSuccessStream(reqModel, "unused"),
			sideStreamFn,
		});
		sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() - 10 });

		const done = Promise.withResolvers<{ errorMessage?: string }>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && !event.aborted) {
				done.resolve({ errorMessage: event.errorMessage });
			}
		});

		triggerThresholdCompaction(session, model);
		await done.promise;
		await session.waitForIdle();

		const [account] = store.listAuthCredentials("devin");
		expect(account).toBeDefined();
		// Only the model-scoped block must be persisted; the account remains usable for other models.
		expect(store.getCredentialBlock(account!.id, "devin:oauth", "model-limit:swe-1-6")).toBeGreaterThan(Date.now());
		expect(store.getCredentialBlock(account!.id, "devin:oauth", "")).toBeUndefined();
		expect(authStorage.limits.credentialBlocks("devin", session.sessionId, "swe-2")).toEqual([
			expect.objectContaining({ credentialId: account!.id, blockedUntilMs: undefined }),
		]);
	}, 15_000);

	it("does not treat natural block expiry as a credential wake or bypass retry.maxRetries", async () => {
		const dir = TempDir.createSync("@omp-usage-wake-expiry-");
		tempDirs.push(dir);
		const store = await SqliteAuthCredentialStore.open(path.join(dir.path(), "expiry.db"));
		const authStorage = new AuthStorage(store);
		authStorages.push(authStorage);
		await authStorage.credentials.set("openai-codex", [makeFakeOAuth("expiry-only")]);
		const [initial] = store.listAuthCredentials("openai-codex");
		expect(initial).toBeDefined();
		// Mark a short provider-timed block that expires before the wait deadline, with no login.
		await authStorage.limits.markReached("openai-codex", "expiry-sess", {
			credentialId: initial!.id,
			retryAfterMs: 40,
			providerTimed: true,
			modelId: "gpt-5.6-sol",
		});

		const outcome = await waitForUsageResetOrCredential({
			authStorage,
			provider: "openai-codex",
			sessionId: "expiry-sess",
			modelId: "gpt-5.6-sol",
			delayMs: 120,
			pollIntervalMs: 15,
			jitterMaxMs: 0,
		});
		expect(outcome).toBe("deadline");

		// Verify auto-compaction with retry.maxRetries=1 respects the budget when nobody logs in.
		vi.spyOn(usageResetWait, "resolveUsageResetWaitTiming").mockReturnValue({
			pollIntervalMs: 15,
			jitterMaxMs: 0,
			random: () => 0,
		});
		let attempts = 0;
		const sideStreamFn = makeResolvingSideStreamFn(() => {
			attempts++;
			return {
				error: new AIError.ProviderHttpError("Openai-codex account usage limit reached (retry-after-ms=40)", 429),
			};
		});
		const { session, sessionManager, model } = await createSession({
			settings: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["soft"],
				"retry.baseDelayMs": 5,
				"retry.maxDelayMs": 1_000,
				"retry.maxRetries": 1,
				"retry.waitForUsageReset": true,
			},
			streamFn: reqModel => makeSuccessStream(reqModel, "unused"),
			sideStreamFn,
		});
		sessionManager.appendMessage({ role: "user", content: "first prompt", timestamp: Date.now() - 10 });
		const done = Promise.withResolvers<{ errorMessage?: string }>();
		session.subscribe(event => {
			if (event.type === "auto_compaction_end" && !event.aborted) {
				done.resolve({ errorMessage: event.errorMessage });
			}
		});
		triggerThresholdCompaction(session, model);
		const result = await Promise.race([done.promise, Bun.sleep(3_000).then(() => ({ errorMessage: "TIMED_OUT" }))]);
		await session.waitForIdle();
		expect(result.errorMessage).not.toBe("TIMED_OUT");
		expect(result.errorMessage).toBeDefined();
		expect(attempts).toBeGreaterThanOrEqual(2);
		expect(attempts).toBeLessThanOrEqual(6);
	}, 15_000);

	it("wakes a worker-thread subagent auth storage when another process logs in", async () => {
		const dir = TempDir.createSync("@omp-usage-wake-worker-");
		tempDirs.push(dir);
		const dbPath = path.join(dir.path(), "worker-agent.db");
		const store = await SqliteAuthCredentialStore.open(dbPath);
		const storage = new AuthStorage(store);
		authStorages.push(storage);
		await storage.credentials.set("openai-codex", [makeFakeOAuth("worker-exhausted")]);
		const [initial] = store.listAuthCredentials("openai-codex");
		store.upsertCredentialBlock({
			credentialId: initial!.id,
			providerKey: "openai-codex:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + THREE_DAYS_23H_MS,
		});

		const spawned = await spawnLinkedWorker(
			new URL("./fixtures/auth-service-worker.ts", import.meta.url),
			"main↔usage-wake-worker",
		);
		activeWorker = spawned.worker;
		activeLink = spawned.link;
		const peer: WorkerPeer = { threadId: "w1", link: spawned.link };
		authService.installMain?.(peer);
		const probed = Promise.withResolvers<AuthProbe>();
		const test: AuthTestGlobals = { storage, ready: received => probed.resolve(received) };
		await spawned.link.call("boot", { [authService.name]: authService.globals?.(peer), test });
		const probe = await probed.promise;

		const waitPromise = probe.waitUsageReset("openai-codex", "subagent-sess-1", "gpt-5.6-sol", THREE_DAYS_23H_MS, 30);
		await Bun.sleep(60);
		await addCredentialInChildProcess(dbPath, "openai-codex", "worker-fresh");

		const result = await Promise.race([waitPromise, Bun.sleep(5_000).then(() => "timed_out" as const)]);
		expect(result).toBe("credential");
	}, 15_000);

	it("applies bounded anti-thundering-herd jitter and cancels cleanly on abort during jitter", async () => {
		const dir = TempDir.createSync("@omp-usage-wake-jitter-");
		tempDirs.push(dir);
		const store = await SqliteAuthCredentialStore.open(path.join(dir.path(), "jitter.db"));
		const authStorage = new AuthStorage(store);
		authStorages.push(authStorage);
		await authStorage.credentials.set("openai-codex", [makeFakeOAuth("jitter-exhausted")]);
		const [initial] = store.listAuthCredentials("openai-codex");
		store.upsertCredentialBlock({
			credentialId: initial!.id,
			providerKey: "openai-codex:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + THREE_DAYS_23H_MS,
		});

		expect(DEFAULT_USAGE_RESET_POLL_INTERVAL_MS).toBe(10_000);
		expect(DEFAULT_USAGE_RESET_WAKE_JITTER_MAX_MS).toBe(5_000);

		const recordedJitters: number[] = [];
		const waits = [0.1, 0.5, 0.9].map(sample =>
			waitForUsageResetOrCredential({
				authStorage,
				provider: "openai-codex",
				sessionId: `sess-${sample}`,
				modelId: "gpt-5.6-sol",
				deadlineMs: Date.now() + THREE_DAYS_23H_MS,
				pollIntervalMs: 60_000,
				jitterMaxMs: 5_000,
				random: () => sample,
				jitterWait: async ms => {
					recordedJitters.push(ms);
				},
			}),
		);
		await authStorage.credentials.upsert("openai-codex", makeFakeOAuth("jitter-fresh"));
		expect(await Promise.all(waits)).toEqual(["credential", "credential", "credential"]);
		expect(recordedJitters.sort((a, b) => a - b)).toEqual([500, 2500, 4500]);

		// Abort (Esc) during the jitter wait rejects immediately.
		const dir2 = TempDir.createSync("@omp-usage-wake-jitter-abort-");
		tempDirs.push(dir2);
		const store2 = await SqliteAuthCredentialStore.open(path.join(dir2.path(), "jitter-abort.db"));
		const authStorage2 = new AuthStorage(store2);
		authStorages.push(authStorage2);
		await authStorage2.credentials.set("openai-codex", [makeFakeOAuth("abort-exhausted")]);
		const [initial2] = store2.listAuthCredentials("openai-codex");
		store2.upsertCredentialBlock({
			credentialId: initial2!.id,
			providerKey: "openai-codex:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + THREE_DAYS_23H_MS,
		});

		const abortController = new AbortController();
		const enteredJitter = Promise.withResolvers<number>();
		const abortableWait = waitForUsageResetOrCredential({
			authStorage: authStorage2,
			provider: "openai-codex",
			sessionId: "sess-abort",
			modelId: "gpt-5.6-sol",
			deadlineMs: Date.now() + THREE_DAYS_23H_MS,
			signal: abortController.signal,
			pollIntervalMs: 60_000,
			jitterMaxMs: 5_000,
			random: () => 0.8,
			jitterWait: async (ms, sig) => {
				enteredJitter.resolve(ms);
				await new Promise<void>((resolve, reject) => {
					const timer = setTimeout(resolve, ms);
					sig?.addEventListener(
						"abort",
						() => {
							clearTimeout(timer);
							reject(new Error("jitter cancelled"));
						},
						{ once: true },
					);
				});
			},
		});

		await authStorage2.credentials.upsert("openai-codex", makeFakeOAuth("abort-fresh"));
		expect(await enteredJitter.promise).toBe(4_000);
		abortController.abort(new Error("user pressed esc"));
		await expect(abortableWait).rejects.toThrow("jitter cancelled");
	}, 15_000);

	it("catches a login that happened between markReached and entering sleep via initialSnapshot", async () => {
		const dir = TempDir.createSync("@omp-usage-wake-gap-");
		tempDirs.push(dir);
		const store = await SqliteAuthCredentialStore.open(path.join(dir.path(), "gap.db"));
		const authStorage = new AuthStorage(store);
		authStorages.push(authStorage);
		await authStorage.credentials.set("openai-codex", [makeFakeOAuth("gap-exhausted")]);
		const [initial] = store.listAuthCredentials("openai-codex");
		store.upsertCredentialBlock({
			credentialId: initial!.id,
			providerKey: "openai-codex:oauth",
			blockScope: "",
			blockedUntilMs: Date.now() + THREE_DAYS_23H_MS,
		});

		const initialSnapshot = usageResetWait.snapshotUsableCredentials(
			authStorage,
			"openai-codex",
			"gap-session",
			"gpt-5.6-sol",
		);
		await authStorage.credentials.upsert("openai-codex", makeFakeOAuth("gap-fresh"));

		const result = await waitForUsageResetOrCredential({
			authStorage,
			provider: "openai-codex",
			sessionId: "gap-session",
			modelId: "gpt-5.6-sol",
			deadlineMs: Date.now() + THREE_DAYS_23H_MS,
			initialSnapshot,
			pollIntervalMs: 60_000,
			jitterMaxMs: 0,
		});
		expect(result).toBe("credential");
	});

	it("satisfies wake-decision invariants across 300 seeded randomized credential snapshots", () => {
		const rng = mulberry32(20261223);
		const nowMs = 1_700_000_000_000;
		const overrides: Array<"runtime" | "config" | undefined> = [undefined, "runtime", "config"];

		const randomSnapshot = (): UsableCredentialSnapshot => {
			const blocks = new Map<number, CredentialBlockStatus>();
			const count = Math.floor(rng() * 6);
			for (let i = 0; i < count; i++) {
				const id = 1 + Math.floor(rng() * 8);
				const blocked = rng() < 0.65;
				const offset = Math.floor((rng() - 0.5) * 100_000);
				blocks.set(id, {
					credentialId: id,
					blockedUntilMs: blocked ? nowMs + offset : undefined,
					providerTimed: blocked ? rng() < 0.5 : false,
				});
			}
			const overrideKind = overrides[Math.floor(rng() * overrides.length)];
			return { blocks, overrideKind };
		};

		for (let i = 0; i < 300; i++) {
			const before = randomSnapshot();
			expect(hasNewlyUsableCredential(before, before, nowMs)).toBe(false);

			const withExtraBlocked: UsableCredentialSnapshot = {
				blocks: new Map(before.blocks).set(999, {
					credentialId: 999,
					blockedUntilMs: nowMs + 60_000,
					providerTimed: true,
				}),
				overrideKind: before.overrideKind,
			};
			expect(hasNewlyUsableCredential(before, withExtraBlocked, nowMs)).toBe(false);

			const withExtraUnblocked: UsableCredentialSnapshot = {
				blocks: new Map(before.blocks).set(1000, {
					credentialId: 1000,
					blockedUntilMs: undefined,
					providerTimed: false,
				}),
				overrideKind: before.overrideKind,
			};
			expect(hasNewlyUsableCredential(before, withExtraUnblocked, nowMs)).toBe(true);

			// Natural expiry of even a provider-timed block does not wake active retry waits
			// (preventing attempt refund), but does wake latched watchers that opt in.
			const expiredTimedBefore: UsableCredentialSnapshot = {
				blocks: new Map([[500, { credentialId: 500, blockedUntilMs: nowMs - 1_000, providerTimed: true }]]),
				overrideKind: before.overrideKind,
			};
			const expiredTimedAfter: UsableCredentialSnapshot = {
				blocks: new Map([[500, { credentialId: 500, blockedUntilMs: undefined, providerTimed: false }]]),
				overrideKind: before.overrideKind,
			};
			expect(hasNewlyUsableCredential(expiredTimedBefore, expiredTimedAfter, nowMs)).toBe(false);
			expect(
				hasNewlyUsableCredential(expiredTimedBefore, expiredTimedAfter, nowMs, { allowProviderTimedExpiry: true }),
			).toBe(true);

			// Natural expiry of a guessed block never wakes either mode.
			const expiredHeuristicBefore: UsableCredentialSnapshot = {
				blocks: new Map([[502, { credentialId: 502, blockedUntilMs: nowMs - 1_000, providerTimed: false }]]),
				overrideKind: before.overrideKind,
			};
			const expiredHeuristicAfter: UsableCredentialSnapshot = {
				blocks: new Map([[502, { credentialId: 502, blockedUntilMs: undefined, providerTimed: false }]]),
				overrideKind: before.overrideKind,
			};
			expect(
				hasNewlyUsableCredential(expiredHeuristicBefore, expiredHeuristicAfter, nowMs, {
					allowProviderTimedExpiry: true,
				}),
			).toBe(false);

			// Explicitly clearing any block before its stated expiry always wakes.
			const clearedEarlyBefore: UsableCredentialSnapshot = {
				blocks: new Map([[501, { credentialId: 501, blockedUntilMs: nowMs + 60_000, providerTimed: false }]]),
				overrideKind: before.overrideKind,
			};
			const clearedEarlyAfter: UsableCredentialSnapshot = {
				blocks: new Map([[501, { credentialId: 501, blockedUntilMs: undefined, providerTimed: false }]]),
				overrideKind: before.overrideKind,
			};
			expect(hasNewlyUsableCredential(clearedEarlyBefore, clearedEarlyAfter, nowMs)).toBe(true);

			const after = randomSnapshot();
			for (const allowProviderTimedExpiry of [false, true]) {
				let expected = after.overrideKind !== undefined && after.overrideKind !== before.overrideKind;
				if (!expected) {
					for (const [id, entry] of after.blocks) {
						if (entry.blockedUntilMs !== undefined) continue;
						const prior = before.blocks.get(id);
						if (
							prior === undefined ||
							(prior.blockedUntilMs !== undefined &&
								(prior.blockedUntilMs > nowMs || (allowProviderTimedExpiry && prior.providerTimed)))
						) {
							expected = true;
							break;
						}
					}
				}
				expect(hasNewlyUsableCredential(before, after, nowMs, { allowProviderTimedExpiry })).toBe(expected);
			}
		}
	});
});
