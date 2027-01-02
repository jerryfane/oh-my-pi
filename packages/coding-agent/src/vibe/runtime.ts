import {
	type VibeSessionState,
	type VibeScreenSnapshot,
	type VibeSpawnOutcome,
	type VibeSendOutcome,
	type VibeKillOutcome,
	type VibeWaitOutcome,
} from "../tools/details/vibe";
/**
 * Vibe mode worker-session runtime.
 *
 * Owns the persistent, addressable worker sessions ("CLIs") the vibe director
 * drives. Each worker is a real task-executor subagent with full tool access:
 * spawned once through {@link runSubprocess} (keep-alive), continued
 * turn-by-turn through {@link runSubagentFollowUpTurn}. Between turns the
 * worker lives in the AgentRegistry / AgentLifecycleManager as an adopted idle
 * agent (TTL park + JSONL revive), so its conversation context survives across
 * turns and even across parking.
 *
 * Every turn runs as an AsyncJobManager job, so a completed turn self-delivers
 * into the director's conversation exactly like an async `task` result, and
 * `vibe_wait` can block on the first settling turn with `hub`-wait semantics.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { logger, prompt, Snowflake, untilAborted } from "@oh-my-pi/pi-utils";
import type { AsyncJob, AsyncJobManagerApi, AsyncJobRunResult } from "../async/job-manager";
import { validateAgentAccountPools } from "../config/account-pools";
import { resolveAgentModelSelection } from "../config/model-resolver";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { registerArtifactsDir } from "../internal-urls/registry-helpers";
import { MCPManager } from "../mcp/manager";
import vibeTurnResultTemplate from "../prompts/tools/vibe-turn-result.md" with { type: "text" };
import { AgentLifecycleManager } from "../registry/agent-lifecycle";
import { type AgentRef, AgentRegistry, agentTranscriptStorage, MAIN_AGENT_ID } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { SessionManager, SessionPersistenceIndeterminateError } from "../session/session-manager";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { getBundledAgent } from "../task/agents";
import { isCompletionProbeEnabled } from "../task/completion-probe";
import { type ExecutorOptions, normalizeModelPatterns, runSubagentFollowUpTurn, runSubprocess } from "../task/executor";
import { AgentOutputManager } from "../task/output-manager";
import { spawnRootSessionId } from "../task/root-session";
import { type AgentDefinition, spawnDepthOf } from "../task/types";
import { type AgentProgress, oneLineLabel, type SingleResult } from "../task/task-details";
import type { ToolSession } from "../tools";
import { type FirstTurnOutcome, type TranscriptPreamble, throwIfStale } from "../session/inbox-epoch";
import { resolveSubagentStartModel } from "../task/subagent-start-model";
import type { Model } from "@oh-my-pi/pi-ai";
import { formatDuration } from "@oh-my-pi/pi-utils";
import { ToolError } from "../tools/tool-errors";
import { calculateTokensPerSecond } from "../utils/token-rate";

import {
	parseLifecycleEvent,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	VIBE_LIFECYCLE_VERSION,
	type VibeLifecycleBase,
	type VibeLifecycleEvent,
	type VibeSpawnLifecycleEvent,
	type VibeTombstoneReason,
} from "./lifecycle";
import { type VibeCli } from "../tools/details/vibe";
import type {
	QueuedMessage,
	WorkerChange,
	WorkerScopePolicy,
	WorkerSummary,
	WorkerTurnOrigin,
	WorkerView,
} from "./worker-scope";

/**
 * A first-turn seed: built inside the turn, from the transcript `signal` is bound to, and put ahead of the first
 * prompt only ({@link ExecutorOptions.launchPreamble}), never in the worker's metadata. The child's launch is bound
 * to it too ({@link ExecutorOptions.launchSignal}): aborted before the child admitted its first prompt, the launch
 * is cancelled and nothing of it is saved or sent. `firstTurn` is told, exactly once and on every exit, how the
 * first request went ({@link FirstTurnOutcome}): `started` once the provider answered it, `cancelled` when the job
 * or the launch was aborted first, else `start-failed` (a failed seed or setup, a refused or failed request).
 */
export interface VibeSeed {
	signal: AbortSignal;
	build(): Promise<TranscriptPreamble>;
	firstTurn(outcome: FirstTurnOutcome): void;
}

/** Types of the registry's own API ({@link VibeSessionRegistry.describe}, `onChange`). */
export type { WorkerChange, WorkerSummary } from "./worker-scope";

import { cfgTaskAgentAccountPools, cfgTaskAgentModelOverrides } from "../task/settings";
/**
 * CLI flavor → bundled agent type. This IS the model-tier mapping: `sonic`
 * carries `model: "@smol"` (the configured fast/low-latency role) and `task`
 * carries `model: "@task"` (inherits the session's strong model).
 * Resolution goes through {@link resolveAgentModelSelection} exactly like a
 * `task` spawn, so `task.agentModelOverrides` and model-role settings apply.
 */
export const VIBE_CLI_AGENT: Record<VibeCli, string> = {
	fast: "sonic",
	good: "task",
};

/** One completed tool call in the per-turn activity trace. */
interface VibeTraceEntry {
	tool: string;
	args: string;
	endMs: number;
}

/** Cap on trace entries retained per turn (the run monitor keeps 5; we widen the window). */
const TURN_TRACE_CAP = 40;
/** Cap on a single rendered trace line. */
const TRACE_LINE_MAX = 120;
/** Default `vibe_wait` window when no timeout was given (ms). */
const DEFAULT_WAIT_TIMEOUT_MS = 30_000;
/** Response text cap inside a delivered turn result; full output stays at agent://<id>. */
const RESPONSE_PREVIEW_MAX = 6000;
/** Grace period for Vibe cancellation/release cleanup before teardown detaches (ms). */
const VIBE_TEARDOWN_GRACE_MS = 5_000;

export interface VibeOwnerScope {
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
}

/** Exact process-local identity of one spawned worker instance in its owning scope. */
export interface VibeWorkerIdentity {
	scope: VibeOwnerScope;
	token: string;
}

/** Spawn outcome carrying the exact worker identity for scoped, instance-checked cleanup. */
export interface VibeSpawnResult extends VibeSpawnOutcome, VibeWorkerIdentity {}

export interface VibeParentSession {
	getAgentId?: () => string | null;
	getSessionId?: () => string | null;
	getSessionFile: () => string | null;
	sessionManager?: ToolSession["sessionManager"] &
		Partial<
			Pick<
				SessionManager,
				"appendModeChange" | "appendEntriesAtomically" | "recoverPersistenceFromCurrentState" | "getStorage"
			>
		>;
	asyncJobManager?: AsyncJobManagerApi;
	settings: ToolSession["settings"];
	getActiveModelString?: () => string | undefined;
	getModelString?: () => string | undefined;
}

/** The parent journal a lifecycle row was appended to, and is flushed through. */
type LifecycleWriter = NonNullable<VibeParentSession["sessionManager"]>;

interface VibeRestoreCandidate {
	spawn: VibeSpawnLifecycleEvent;
	turnCount: number;
	lastActivityAt: number;
	inFlight: boolean;
	tombstoneReason?: VibeTombstoneReason;
	title?: string;
}

interface ResolvedVibeWorker {
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
}

interface VibeTurn extends WorkerTurnOrigin {
	jobId: string;
	message: string;
	startedAt: number;
	/** Trace of tool calls completed during this turn, oldest first. */
	trace: VibeTraceEntry[];
	/** Total completed tool calls (trace may be narrower than this). */
	toolCount: number;
	/** The run returned but the worker still streams a continuation; `vibe_send` queues instead of steering. */
	settling?: boolean;
	/** Latest completion self-estimate (0–100) of this turn; see `AgentProgress.completionPercent`. */
	completionPercent?: number;
	/** Stage line from the same probe reply as {@link completionPercent}. */
	stage?: string;
}

interface VibeRecord {
	id: string;
	/** Unique process-local instance token distinguishing this spawned/restored record from any replacement. */
	readonly token: string;
	cli: VibeCli;
	ownerId: string;
	parentSessionId: string;
	parentSessionFile: string | null;
	childSessionFile?: string;
	sessionStorage?: SessionStorage;
	agent: AgentDefinition;
	modelOverride?: string | string[];
	/** Pre-expansion role alias behind {@link modelOverride}, when the worker agent named one. */
	modelRole?: string;
	state: VibeSessionState;
	/** Owner-facing title (topics). */
	title?: string;
	/** Closed by the owner (topics): sends are refused until reopened; the conversation is kept. */
	closed?: boolean;
	/** True while `close()` is persisting the closed tombstone; guards concurrent sends, enqueues, and closes. */
	closing?: boolean;
	createdAt: number;
	lastActivityAt: number;
	/** One-line gist of the latest activity (intent, tool, or result preview). */
	lastActivity?: string;
	/** First line of the owner's latest message (spawn or send); see {@link WorkerSummary.ownerLine}. */
	ownerLine?: string;
	/** Resolved model display string once known. */
	resolvedModel?: string;
	turn?: VibeTurn;
	/** Live view of the in-flight turn (current tool, intent, streamed text tail). */
	live?: {
		currentTool?: string;
		currentToolArgs?: string;
		lastIntent?: string;
		/** Latest streamed assistant text lines, oldest first. */
		outputTail: string[];
	};
	/** Job id of the most recently settled turn (wait snapshots after settle). */
	lastJobId?: string;
	/** Messages queued while a turn was in flight, and progress notes held while idle; drained into the next turn. */
	queue: QueuedMessage[];
	turnCount: number;
	killed: boolean;
	/** True while a parent switch is detaching this process-local record without terminating it. */
	suspended: boolean;
	/** True only after a terminal lifecycle event has durably flushed. */
	terminalPersisted: boolean;
}

type VibeTeardownStatus = "pending" | "settled" | "failed";

interface TrackedVibeTeardown {
	promise: Promise<void>;
	status: () => VibeTeardownStatus;
}

/** Observe cleanup without propagating a detached late rejection. */
function trackVibeTeardown(promise: Promise<unknown>, onError: (error: unknown) => void): TrackedVibeTeardown {
	let status: VibeTeardownStatus = "pending";
	return {
		promise: promise.then(
			() => {
				status = "settled";
			},
			error => {
				status = "failed";
				onError(error);
			},
		),
		status: () => status,
	};
}

/** Wait for cleanup only until the caller's shared absolute deadline. */
async function waitForVibeTeardown(tasks: readonly TrackedVibeTeardown[], deadline: number): Promise<boolean> {
	if (tasks.every(task => task.status() !== "pending")) return true;
	const remainingMs = deadline - Date.now();
	if (remainingMs <= 0) return false;
	const timeout = Promise.withResolvers<void>();
	const timer = setTimeout(timeout.resolve, remainingMs);
	timer.unref?.();
	try {
		return await Promise.race([
			Promise.allSettled(tasks.map(task => task.promise)).then(() => true),
			timeout.promise.then(() => false),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** Normalize a text fragment to one bounded roster/trace line. */
function firstLine(text: string, max = 100): string {
	return oneLineLabel(text, max);
}

function scopeKey(scope: VibeOwnerScope, id: string): string {
	return `${scope.parentSessionId}\0${scope.parentSessionFile ?? ""}\0${scope.ownerId}\0${id}`;
}

function matchesScope(record: VibeRecord, scope: VibeOwnerScope): boolean {
	return (
		record.ownerId === scope.ownerId &&
		record.parentSessionId === scope.parentSessionId &&
		record.parentSessionFile === scope.parentSessionFile
	);
}
/** Merge the monitor's rolling `recentTools` window (newest first) into the per-turn trace (oldest first). */
function mergeTrace(turn: VibeTurn, progress: AgentProgress): void {
	turn.toolCount = progress.toolCount;
	for (let i = progress.recentTools.length - 1; i >= 0; i--) {
		const entry = progress.recentTools[i];
		if (turn.trace.some(seen => seen.endMs === entry.endMs && seen.tool === entry.tool && seen.args === entry.args)) {
			continue;
		}
		turn.trace.push({ tool: entry.tool, args: entry.args, endMs: entry.endMs });
		if (turn.trace.length > TURN_TRACE_CAP) turn.trace.shift();
	}
}

/** Thrown from a turn job body so the job manager marks the job failed while carrying the formatted result. */
export class VibeTurnError extends Error {}

/**
 * Process-global registry of vibe worker sessions, scoped by both owner agent
 * id and stable parent session id. Persisted lifecycle events rebuild idle
 * records after a process restart; live turn jobs remain process-local.
 */
export class VibeSessionRegistry {
	static #global: VibeSessionRegistry | undefined;
	static readonly #scoped = new Map<string, VibeSessionRegistry>();

	static global(): VibeSessionRegistry {
		if (!VibeSessionRegistry.#global) {
			VibeSessionRegistry.#global = new VibeSessionRegistry();
		}
		return VibeSessionRegistry.#global;
	}

	/** Register a process-global scoped worker registry (e.g. topics) so shared telemetry sees its workers. */
	static registerScoped(scope: string, registry: VibeSessionRegistry): void {
		VibeSessionRegistry.#scoped.set(scope, registry);
	}

	/** Unregister a scoped worker registry (test resets). */
	static unregisterScoped(scope: string, registry?: VibeSessionRegistry): void {
		if (registry === undefined || VibeSessionRegistry.#scoped.get(scope) === registry) {
			VibeSessionRegistry.#scoped.delete(scope);
		}
	}

	/** Every currently instantiated process-global worker registry (default Vibe + registered scopes). */
	static activeRegistries(): VibeSessionRegistry[] {
		const registries: VibeSessionRegistry[] = [];
		if (VibeSessionRegistry.#global) registries.push(VibeSessionRegistry.#global);
		for (const registry of VibeSessionRegistry.#scoped.values()) registries.push(registry);
		return registries;
	}

	/**
	 * Whether a running `sub` child `ref` of `ownerId` belongs to a non-delivering
	 * worker scope (such as owner-facing topics) without a live, non-aborted ask
	 * from `ownerId`. Independent topic work must not hold an unrelated owner run open.
	 */
	static isIndependentWorkerFor(ownerId: string, ref: Pick<AgentRef, "id" | "sessionFile">): boolean {
		for (const workerRegistry of VibeSessionRegistry.activeRegistries()) {
			if (workerRegistry.policy.deliverResults) continue;
			const holds = workerRegistry.holdsOwnerRunFor(ownerId, ref);
			if (holds !== undefined) return !holds;
		}
		return false;
	}

	/** Reset the global registry. Test-only. */
	static resetGlobalForTests(): void {
		VibeSessionRegistry.#global = undefined;
	}

	readonly policy: WorkerScopePolicy;
	readonly #listeners = new Set<(change: WorkerChange) => void>();

	constructor(policy: WorkerScopePolicy = { deliverResults: true, ownerSpawnDepth: false }) {
		this.policy = policy;
	}

	/** Observe record state changes; returns an unsubscribe function. */
	onChange(listener: (change: WorkerChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#emit(record: VibeRecord, reason: WorkerChange["reason"]): void {
		const change: WorkerChange = {
			id: record.id,
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
			reason,
		};
		for (const listener of this.#listeners) {
			try {
				listener(change);
			} catch (error) {
				logger.warn("vibe: worker change listener failed", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** Whether a persisted event belongs to this registry's scope. */
	#ownsEvent(event: VibeLifecycleEvent): boolean {
		return event.scope === this.policy.scope;
	}

	/**
	 * Insert a bare worker record without the spawn machinery. Test-only —
	 * lets focused runtime tests attach an optional synthetic in-flight job.
	 * Keyed like a real spawn in the `test-parent-session` scope (null file), so
	 * id lookups (`vibe_wait` with named sessions, `vibe_kill`) resolve.
	 */
	registerRecordForTests(record: {
		id: string;
		cli?: VibeCli;
		ownerId: string;
		state?: VibeSessionState;
		killed?: boolean;
		jobId?: string;
	}): void {
		const now = Date.now();
		const scope: VibeOwnerScope = {
			ownerId: record.ownerId,
			parentSessionId: "test-parent-session",
			parentSessionFile: null,
		};
		this.#records.set(scopeKey(scope, record.id), {
			id: record.id,
			token: Snowflake.next(),
			cli: record.cli ?? "fast",
			ownerId: record.ownerId,
			parentSessionId: scope.parentSessionId,
			parentSessionFile: scope.parentSessionFile,
			agent: getBundledAgent("sonic")!,
			state: record.state ?? "running",
			createdAt: now,
			lastActivityAt: now,
			turn: record.jobId
				? {
						jobId: record.jobId,
						message: "test turn",
						startedAt: now,
						trace: [],
						toolCount: 0,
						startedBy: [],
						askers: [],
					}
				: undefined,
			queue: [],
			turnCount: 0,
			killed: record.killed ?? false,
			suspended: false,
			terminalPersisted: false,
		});
	}

	readonly #records = new Map<string, VibeRecord>();
	readonly #blockingWaits = new WeakMap<AgentSessionHandle, Map<string, () => boolean>>();
	readonly #terminationTails = new Map<string, Promise<void>>();
	readonly #terminatedScopes = new Set<string>();
	#teardownGraceMs = VIBE_TEARDOWN_GRACE_MS;

	/** Override the teardown grace period for deterministic lifecycle tests. */
	setTeardownGraceForTesting(timeoutMs: number): void {
		this.#teardownGraceMs = Math.max(1, timeoutMs);
	}

	ownerScope(session: VibeParentSession): VibeOwnerScope {
		const parentSessionId = session.getSessionId?.();
		if (!parentSessionId) {
			throw new ToolError("Vibe sessions require a stable parent session id.");
		}
		const parentSessionFile = session.getSessionFile();
		return {
			ownerId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			parentSessionId,
			parentSessionFile: parentSessionFile ? path.resolve(parentSessionFile) : null,
		};
	}

	/** Re-open spawn admission after an explicit Vibe-mode entry. */
	activateScope(scope: VibeOwnerScope): void {
		this.#terminatedScopes.delete(scopeKey(scope, ""));
	}

	async #withTerminationLock<T>(scope: VibeOwnerScope, operation: () => Promise<T>): Promise<T> {
		const key = scopeKey(scope, "");
		const predecessor = this.#terminationTails.get(key) ?? Promise.resolve();
		const released = Promise.withResolvers<void>();
		const tail = predecessor.then(() => released.promise);
		this.#terminationTails.set(key, tail);
		await predecessor;
		try {
			return await operation();
		} finally {
			released.resolve();
			if (this.#terminationTails.get(key) === tail) this.#terminationTails.delete(key);
		}
	}

	/**
	 * The model a new `cli` worker of `session` starts on, as its launch selects it ({@link resolveSubagentStartModel});
	 * undefined when none resolves.
	 */
	async workerStartModel(session: ToolSession, cli: VibeCli): Promise<Model | undefined> {
		const { agent, modelOverride } = this.#resolveWorker(session, cli);
		if (!session.modelRegistry) return undefined;
		const { resolution } = await resolveSubagentStartModel({
			modelPatterns: normalizeModelPatterns(modelOverride ?? agent.model),
			parentActiveModelPattern: session.getActiveModelString?.(),
			exactOnly: false,
			modelRegistry: session.modelRegistry,
			settings: session.settings,
		});
		return resolution.model;
	}

	#resolveWorker(session: VibeParentSession, cli: VibeCli): ResolvedVibeWorker {
		const agentName = VIBE_CLI_AGENT[cli];
		const agent = getBundledAgent(agentName);
		if (!agent) {
			throw new ToolError(`Bundled agent "${agentName}" for vibe cli "${cli}" is unavailable.`);
		}
		const agentModelOverrides = cfgTaskAgentModelOverrides.get(session.settings);
		// Same contract as the task spawn path: the expansion discards the role
		// alias (`@task`, `@smol`), so patterns and role identity come from one
		// call — the child's inherited retry-fallback chain is keyed off the role.
		const { patterns, role } = resolveAgentModelSelection({
			settingsOverride: agentModelOverrides[agentName],
			agentModel: agent.model,
			settings: session.settings,
			activeModelPattern: session.getActiveModelString?.(),
			fallbackModelPattern: session.getModelString?.(),
		});
		return { agent, modelOverride: patterns, modelRole: role };
	}

	/**
	 * Append `event` to the parent transcript, if it is still the one the worker belongs to, and flush it: false when
	 * it was not appended ({@link #appendLifecycleEntry}).
	 */
	async #appendLifecycleEvent(
		session: VibeParentSession,
		event: VibeLifecycleEvent,
		expectedParentSessionFile: string | null,
		transcriptSignal?: AbortSignal,
	): Promise<boolean> {
		const entry = await this.#appendLifecycleEntry(session, event, expectedParentSessionFile, transcriptSignal);
		if (!entry.appended) return false;
		await entry.writer.flush();
		return true;
	}

	/**
	 * Append `event` to the parent transcript, unflushed, if it is still the one the worker belongs to: the same
	 * session and file and, with `transcriptSignal` (a seed's), the same transcript (a `/tree` keeps the file and
	 * session but ends it). Checked again after every await, right before the append. Appended, the result carries
	 * the writer that holds the row, for the caller to flush.
	 */
	async #appendLifecycleEntry(
		session: VibeParentSession,
		event: VibeLifecycleEvent,
		expectedParentSessionFile: string | null,
		transcriptSignal?: AbortSignal,
	): Promise<{ appended: false } | { appended: true; writer: LifecycleWriter }> {
		const writer = session.sessionManager;
		if (!expectedParentSessionFile || !writer) return { appended: false };
		const matchesCurrentScope = (): boolean => {
			const currentSessionFile = session.getSessionFile();
			return (
				transcriptSignal?.aborted !== true &&
				session.getSessionId?.() === event.parentSessionId &&
				(session.getAgentId?.() ?? MAIN_AGENT_ID) === event.ownerId &&
				currentSessionFile !== null &&
				path.resolve(currentSessionFile) === expectedParentSessionFile
			);
		};
		if (!matchesCurrentScope()) return { appended: false };
		await writer.ensureOnDisk();
		if (!matchesCurrentScope()) return { appended: false };
		writer.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, event);
		return { appended: true, writer };
	}

	#eventBase(record: VibeRecord): VibeLifecycleBase {
		return {
			version: VIBE_LIFECYCLE_VERSION,
			...(this.policy.scope ? { scope: this.policy.scope } : {}),
			id: record.id,
			ownerId: record.ownerId,
			parentSessionId: record.parentSessionId,
		};
	}

	async #appendTombstone(
		session: VibeParentSession,
		record: VibeRecord,
		reason: VibeTombstoneReason,
		transcriptSignal?: AbortSignal,
	): Promise<boolean> {
		return this.#appendLifecycleEvent(
			session,
			{
				...this.#eventBase(record),
				action: "tombstone",
				reason,
			},
			record.parentSessionFile,
			transcriptSignal,
		);
	}

	#hasInMemoryTombstone(session: VibeParentSession, record: VibeRecord): boolean {
		let terminalReason: VibeTombstoneReason | undefined;
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (
				!event ||
				!this.#ownsEvent(event) ||
				event.id !== record.id ||
				event.ownerId !== record.ownerId ||
				event.parentSessionId !== record.parentSessionId
			) {
				continue;
			}
			if (event.action === "tombstone") terminalReason = event.reason;
			else if (event.action === "tombstone-revoked" && terminalReason === event.reason) terminalReason = undefined;
		}
		return terminalReason !== undefined;
	}

	async #persistModeExit(
		session: VibeParentSession,
		scope: VibeOwnerScope,
		records: readonly VibeRecord[],
	): Promise<void> {
		const pending = records.filter(record => !record.terminalPersisted);
		const sessionManager = session.sessionManager;
		if (!sessionManager) {
			if (pending.some(record => record.childSessionFile)) {
				throw new ToolError("Vibe mode exit cannot persist worker tombstones without the parent session manager.");
			}
			for (const record of pending) record.terminalPersisted = true;
			return;
		}
		const currentScope = this.ownerScope(session);
		if (
			currentScope.ownerId !== scope.ownerId ||
			currentScope.parentSessionId !== scope.parentSessionId ||
			currentScope.parentSessionFile !== scope.parentSessionFile
		) {
			throw new ToolError("Vibe parent session changed before mode exit could be persisted.");
		}
		const parentSessionFile = currentScope.parentSessionFile;
		const persistedPending = pending.filter(record => record.childSessionFile !== undefined);
		for (const record of persistedPending) {
			if (
				!parentSessionFile ||
				path.resolve(parentSessionFile.slice(0, -6), `${record.id}.jsonl`) !== record.childSessionFile
			) {
				throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
			}
		}
		const appendEntriesAtomically = sessionManager.appendEntriesAtomically;
		if (!appendEntriesAtomically) {
			throw new ToolError("Vibe mode exit requires atomic parent-session persistence.");
		}
		await appendEntriesAtomically.call(sessionManager, () => {
			for (const record of persistedPending) {
				sessionManager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
					...this.#eventBase(record),
					action: "tombstone",
					reason: "mode-exit",
				});
			}
			sessionManager.appendModeChange?.("none");
		});
		for (const record of pending) record.terminalPersisted = true;
	}

	#manager(session: ToolSession): AsyncJobManagerApi {
		const manager = session.asyncJobManager;
		if (!manager) {
			throw new ToolError("Vibe sessions require async execution (no background job manager is available).");
		}
		return manager;
	}

	#record(scope: VibeOwnerScope, id: string): VibeRecord {
		const record = this.#records.get(scopeKey(scope, id.trim()));
		if (!record || !matchesScope(record, scope)) {
			const roster = this.#listIds(scope);
			throw new ToolError(
				`Unknown vibe session "${id}".${roster.length > 0 ? ` Active sessions: ${roster.join(", ")}` : " No sessions — spawn one with vibe_spawn."}`,
			);
		}
		return record;
	}

	#registeredAgent(record: VibeRecord): AgentRef | undefined {
		const ref = AgentRegistry.global().get(record.id);
		if (ref?.kind !== "sub" || ref.parentId !== record.ownerId) return undefined;
		if (record.childSessionFile && ref.sessionFile !== record.childSessionFile) return undefined;
		return ref;
	}

	#listIds(scope: VibeOwnerScope): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope) && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/** Ids of every live worker owned by `ownerId`, across all parent scopes (status-line tok/s aggregation). */
	listIdsByOwner(ownerId: string): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (record.ownerId === ownerId && record.state !== "dead") ids.push(record.id);
		}
		return ids;
	}

	/**
	 * Whether a live worker matching `ref` in this registry should hold `ownerId`'s
	 * run open, or `undefined` when `ref` does not belong to this registry.
	 * Non-delivering scopes (`deliverResults === false`) hold `ownerId`'s run only
	 * while an active turn or queued message carries a live, non-aborted ask from `ownerId`.
	 */
	holdsOwnerRunFor(ownerId: string, ref: Pick<AgentRef, "id" | "sessionFile">): boolean | undefined {
		for (const record of this.#records.values()) {
			if (record.state === "dead" || record.ownerId !== ownerId || record.id !== ref.id) continue;
			if (record.childSessionFile && ref.sessionFile !== record.childSessionFile) continue;
			if (this.policy.deliverResults) return true;
			const hasLiveTurnAsk =
				record.turn?.askers.some(asker => asker.from === ownerId && !asker.replySignal?.aborted) === true;
			const hasLiveQueuedAsk = record.queue.some(
				entry => !entry.note && entry.from === ownerId && entry.askId !== undefined && !entry.replySignal?.aborted,
			);
			return hasLiveTurnAsk || hasLiveQueuedAsk;
		}
		return undefined;
	}

	/** Async job ids of active or latest-settled turns belonging to `scope`. */
	jobIds(scope: VibeOwnerScope): string[] {
		const ids: string[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope)) continue;
			if (record.turn?.jobId) ids.push(record.turn.jobId);
			if (record.lastJobId) ids.push(record.lastJobId);
		}
		return ids;
	}

	/**
	 * Live screen snapshots for rich rendering (the "TV wall"): one entry per
	 * session in creation order, carrying the in-flight turn's trace, current
	 * tool, and streamed text tail. All strings are one-line sanitized here so
	 * renderers can print them verbatim.
	 */
	screens(session: ToolSession, ids?: string[]): VibeScreenSnapshot[] {
		const scope = this.ownerScope(session);
		const wanted = ids?.length ? new Set(ids.map(id => id.trim())) : undefined;
		const records: VibeRecord[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope)) continue;
			if (wanted && !wanted.has(record.id)) continue;
			records.push(record);
		}
		// Stable TV-wall ordering: spawn order, not activity order.
		records.sort((a, b) => a.createdAt - b.createdAt);
		return records.map(record => ({
			id: record.id,
			cli: record.cli,
			state: record.state,
			killed: record.killed,
			model: record.resolvedModel,
			turns: record.turnCount,
			queued: record.queue.length,
			turnStartedAt: record.turn?.startedAt,
			turnMessage: record.turn ? firstLine(record.turn.message, 80) : undefined,
			completionPercent: record.turn?.completionPercent,
			stage: record.turn?.stage ? firstLine(record.turn.stage, 80) : undefined,
			currentTool: record.live?.currentTool,
			currentToolArgs: record.live?.currentToolArgs ? firstLine(record.live.currentToolArgs, 60) : undefined,
			lastIntent: record.live?.lastIntent ? firstLine(record.live.lastIntent, 80) : undefined,
			trace: record.turn
				? record.turn.trace
						.slice(-6)
						.map(entry => firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX))
				: [],
			outputTail: (record.live?.outputTail ?? []).map(line => firstLine(line, 100)),
			lastActivity: record.lastActivity,
			lastActivityAt: record.lastActivityAt,
		}));
	}

	#persistedIds(session: VibeParentSession, scope: VibeOwnerScope): Set<string> {
		const ids = new Set<string>();
		for (const entry of session.sessionManager?.getEntries() ?? []) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (event?.ownerId === scope.ownerId && event.parentSessionId === scope.parentSessionId) ids.add(event.id);
		}
		for (const record of this.#records.values()) {
			if (matchesScope(record, scope)) ids.add(record.id);
		}
		return ids;
	}

	async #resolvePersistedChild(
		parentSessionFile: string,
		spawn: VibeSpawnLifecycleEvent,
		sessionStorage: SessionStorage | undefined,
		options?: { requireAgentMatch?: boolean },
	): Promise<string | undefined> {
		if (options?.requireAgentMatch !== false && spawn.agent !== VIBE_CLI_AGENT[spawn.cli]) return undefined;
		if (!/^[A-Za-z0-9_-]+$/.test(spawn.id) || spawn.childSessionFile !== `${spawn.id}.jsonl`) return undefined;
		const artifactsDir = path.resolve(parentSessionFile.slice(0, -6));
		const childSessionFile = path.resolve(artifactsDir, spawn.childSessionFile);
		const relative = path.relative(artifactsDir, childSessionFile);
		if (!relative || path.isAbsolute(relative) || relative.startsWith(`..${path.sep}`) || relative === "..") {
			return undefined;
		}
		try {
			const persisted = await SessionManager.peekSessionInit(childSessionFile, sessionStorage);
			return persisted?.init ? childSessionFile : undefined;
		} catch {
			return undefined;
		}
	}

	#trackAgentRelease(id: string, ref: AgentRef, action: "detach" | "release"): TrackedVibeTeardown {
		return trackVibeTeardown(AgentLifecycleManager.global().release(id, ref), error => {
			logger.warn(`vibe: failed to ${action} worker session`, {
				id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	#finishAgentRelease(id: string, ref: AgentRef, task: TrackedVibeTeardown, action: "detach" | "release"): void {
		if (task.status() === "settled") return;
		if (task.status() === "pending") {
			logger.warn(`vibe: timed out waiting to ${action} worker session; detaching registry ref`, { id });
		}
		AgentRegistry.global().unregister(id, ref);
	}

	async #releaseRefWithinDeadline(
		id: string,
		ref: AgentRef,
		deadline: number,
		action: "detach" | "release",
	): Promise<void> {
		const task = this.#trackAgentRelease(id, ref, action);
		await waitForVibeTeardown([task], deadline);
		this.#finishAgentRelease(id, ref, task, action);
	}

	#trackJobSettlement(record: VibeRecord, job: AsyncJob): TrackedVibeTeardown {
		return trackVibeTeardown(job.promise, error => {
			logger.warn("vibe: cancelled worker turn cleanup failed", {
				id: record.id,
				jobId: job.id,
				error: error instanceof Error ? error.message : String(error),
			});
		});
	}

	async #markTerminalRef(
		id: string,
		ownerId: string,
		childSessionFile: string,
		sessionStorage: SessionStorage | undefined,
		expected?: AgentRef | null,
		teardownDeadline?: number,
		isStale?: () => boolean,
	): Promise<void> {
		if (isStale?.()) return;
		const registry = AgentRegistry.global();
		const existing = registry.get(id);
		if (expected !== undefined && existing !== undefined && existing !== expected) return;
		if (
			existing &&
			(existing.kind !== "sub" ||
				existing.parentId !== ownerId ||
				existing.sessionFile !== childSessionFile ||
				agentTranscriptStorage(existing) !== sessionStorage)
		) {
			return;
		}
		if (existing?.status === "aborted" && !existing.session) return;
		if (existing && !registry.setStatus(id, "aborted", existing)) return;
		if (existing && teardownDeadline !== undefined) {
			await this.#releaseRefWithinDeadline(id, existing, teardownDeadline, "release");
		} else if (existing && AgentLifecycleManager.global().has(id, existing)) {
			await AgentLifecycleManager.global().release(id, existing);
		} else if (existing?.session) {
			await existing.session.dispose();
		}
		if (isStale?.()) return;
		const current = registry.get(id);
		if (current && current !== existing) return;
		if (current) registry.unregister(id, current);
		registry.register({
			id,
			displayName: id,
			kind: "sub",
			parentId: ownerId,
			session: null,
			sessionFile: childSessionFile,
			sessionStorage,
			status: "aborted",
		});
	}

	/** Reconcile resumable and terminal workers from the persisted parent journal. */
	async rehydrate(session: VibeParentSession, options?: { isStale?: () => boolean }): Promise<number> {
		if (options?.isStale?.()) return 0;
		const sessionFile = session.getSessionFile();
		const sessionManager = session.sessionManager;
		if (!sessionFile || !sessionManager) return 0;
		const sessionStorage = customSessionStorage(sessionManager.getStorage?.());
		const scope = this.ownerScope(session);
		const isStale = (): boolean =>
			options?.isStale?.() === true ||
			session.getSessionFile() !== sessionFile ||
			(session.getSessionId?.() ?? scope.parentSessionId) !== scope.parentSessionId;
		const allSpawns = new Map<string, VibeSpawnLifecycleEvent>();
		const terminalIntents = new Map<string, VibeTombstoneReason>();
		for (const entry of sessionManager.getEntries()) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			if (!this.#ownsEvent(event)) continue;
			if (event.action === "spawn") allSpawns.set(event.id, event);
			// A closed topic keeps its conversation: it is restored as closed, never terminal.
			else if (event.action === "tombstone" && event.reason !== "closed")
				terminalIntents.set(event.id, event.reason);
			else if (event.action === "tombstone-revoked" && terminalIntents.get(event.id) === event.reason) {
				terminalIntents.delete(event.id);
			}
		}

		const candidates = new Map<string, VibeRestoreCandidate>();
		for (const entry of sessionManager.getBranch()) {
			if (entry.type !== "custom" || entry.customType !== VIBE_LIFECYCLE_CUSTOM_TYPE) continue;
			const event = parseLifecycleEvent(entry.data);
			if (!event || event.ownerId !== scope.ownerId || event.parentSessionId !== scope.parentSessionId) continue;
			if (!this.#ownsEvent(event)) continue;
			const eventTime = Date.parse(entry.timestamp);
			if (event.action === "spawn") {
				candidates.set(event.id, {
					spawn: event,
					turnCount: 0,
					lastActivityAt: Number.isFinite(eventTime) ? eventTime : event.createdAt,
					inFlight: false,
				});
				continue;
			}
			const candidate = candidates.get(event.id);
			if (!candidate) continue;
			candidate.lastActivityAt = Number.isFinite(eventTime) ? eventTime : candidate.lastActivityAt;
			if (event.action === "turn-started" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = true;
			} else if (event.action === "turn-settled" && event.turn >= candidate.turnCount) {
				candidate.turnCount = event.turn;
				candidate.inFlight = false;
			} else if (event.action === "tombstone") {
				candidate.tombstoneReason = event.reason;
			} else if (event.action === "tombstone-revoked" && candidate.tombstoneReason === event.reason) {
				candidate.tombstoneReason = undefined;
			} else if (event.action === "retitled") {
				candidate.title = event.title;
			}
		}

		for (const id of terminalIntents.keys()) {
			if (isStale()) return 0;
			const spawn = allSpawns.get(id);
			if (!spawn) continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage, {
				requireAgentMatch: false,
			});
			if (isStale()) return 0;
			if (!childSessionFile) continue;
			await this.#markTerminalRef(
				id,
				scope.ownerId,
				childSessionFile,
				sessionStorage,
				undefined,
				undefined,
				isStale,
			);
			if (isStale()) return 0;
			this.#records.delete(scopeKey(scope, id));
		}

		let restored = 0;
		for (const candidate of candidates.values()) {
			if (isStale()) return restored;
			const { spawn } = candidate;
			const closed = candidate.tombstoneReason === "closed";
			if ((candidate.tombstoneReason && !closed) || terminalIntents.has(spawn.id) || candidate.turnCount < 1)
				continue;
			const childSessionFile = await this.#resolvePersistedChild(sessionFile, spawn, sessionStorage);
			if (isStale()) return restored;
			if (!childSessionFile) continue;
			const key = scopeKey(scope, spawn.id);
			if (this.#records.has(key)) continue;
			const existing = AgentRegistry.global().get(spawn.id);
			const existingIsResumable =
				existing?.kind === "sub" &&
				existing.parentId === scope.ownerId &&
				existing.sessionFile === childSessionFile &&
				agentTranscriptStorage(existing) === sessionStorage &&
				(existing.status === "idle" || existing.status === "parked");
			const blockedByCollision = Boolean(existing && !existingIsResumable);
			const { agent, modelOverride, modelRole } = this.#resolveWorker(session, spawn.cli);
			if (isStale()) return restored;
			if (!existing) {
				AgentRegistry.global().register({
					id: spawn.id,
					displayName: spawn.id,
					kind: "sub",
					parentId: scope.ownerId,
					session: null,
					sessionFile: childSessionFile,
					sessionStorage,
					status: "parked",
				});
			}
			const record: VibeRecord = {
				id: spawn.id,
				token: Snowflake.next(),
				cli: spawn.cli,
				ownerId: scope.ownerId,
				parentSessionId: scope.parentSessionId,
				parentSessionFile: scope.parentSessionFile,
				childSessionFile,
				sessionStorage,
				agent,
				modelOverride,
				modelRole,
				state: "idle",
				title: candidate.title ?? spawn.title,
				closed,
				createdAt: spawn.createdAt,
				lastActivityAt: candidate.lastActivityAt,
				lastActivity: blockedByCollision
					? "blocked by an agent id collision"
					: candidate.inFlight
						? `turn ${candidate.turnCount} interrupted by process restart`
						: undefined,
				queue: [],
				turnCount: candidate.turnCount,
				killed: false,
				suspended: false,
				terminalPersisted: false,
			};
			this.#records.set(key, record);
			restored++;
			this.#emit(record, "restored");
		}
		return restored;
	}

	/**
	 * Spawn a persistent worker session and start its first turn in the background.
	 * `seed` is built inside that turn, before it runs, and put ahead of `prompt`; a failed seed fails that turn,
	 * and so does a seed whose transcript is replaced before the child admits the turn. The worker stays pending,
	 * out of every lookup ({@link describe}, {@link worker}, close, kill), until its spawn record is written and its
	 * seed's transcript (if any) still holds after that. A seed whose transcript is replaced before then (a `/new`, a
	 * `/tree`) spawns nothing ({@link throwIfStale}, even over a failed write): the pending worker is dropped,
	 * with no `spawned` change and no tombstone, and a spawn record already appended stays where it was written.
	 */
	async spawn(
		session: ToolSession,
		args: { cli: VibeCli; name?: string; prompt: string; title?: string; seed?: VibeSeed },
	): Promise<VibeSpawnResult> {
		throwIfStale(args.seed?.signal);
		const scope = this.ownerScope(session);
		return this.#withTerminationLock(scope, () => this.#spawnLocked(session, scope, args));
	}

	async #spawnLocked(
		session: ToolSession,
		scope: VibeOwnerScope,
		args: { cli: VibeCli; name?: string; prompt: string; title?: string; seed?: VibeSeed },
	): Promise<VibeSpawnResult> {
		if (this.#terminatedScopes.has(scopeKey(scope, ""))) {
			throw new ToolError("Vibe mode has exited; enter Vibe mode again before spawning a worker.");
		}
		const manager = this.#manager(session);
		const { agent, modelOverride, modelRole } = this.#resolveWorker(session, args.cli);
		if (!session.agentOutputManager) {
			session.agentOutputManager = new AgentOutputManager(session.getArtifactsDir ?? (() => null), {
				sessionStorage: session.sessionManager?.getStorage?.(),
				settings: session.settings,
			});
		}
		const reservedIds = this.#persistedIds(session, scope);
		for (const ref of AgentRegistry.global().list()) reservedIds.add(ref.id);
		await session.agentOutputManager.reserve(reservedIds);
		const id = await session.agentOutputManager.allocate(args.name);
		const parentSessionFile = scope.parentSessionFile;
		throwIfStale(args.seed?.signal);
		const childSessionName = `${id}.jsonl`;
		const childSessionFile = parentSessionFile
			? path.resolve(parentSessionFile.slice(0, -6), childSessionName)
			: undefined;
		const createdAt = Date.now();
		const token = Snowflake.next();
		const record: VibeRecord = {
			id,
			token,
			cli: args.cli,
			ownerId: scope.ownerId,
			parentSessionId: scope.parentSessionId,
			parentSessionFile,
			childSessionFile,
			sessionStorage: childSessionFile ? customSessionStorage(session.sessionManager?.getStorage?.()) : undefined,
			agent,
			modelOverride,
			modelRole,
			state: "starting",
			title: args.title,
			ownerLine: firstLine(args.prompt),
			createdAt,
			lastActivityAt: createdAt,
			queue: [],
			turnCount: 0,
			killed: false,
			suspended: false,
			terminalPersisted: false,
		};
		const key = scopeKey(scope, id);
		const signal = args.seed?.signal;
		let appended = false;
		try {
			if (childSessionFile) {
				const entry = await this.#appendLifecycleEntry(
					session,
					{
						...this.#eventBase(record),
						action: "spawn",
						cli: args.cli,
						agent: agent.name,
						childSessionFile: childSessionName,
						createdAt,
						...(args.title ? { title: args.title } : {}),
					},
					record.parentSessionFile,
					signal,
				);
				if (!entry.appended) throw new ToolError("Vibe parent session changed before the worker could start.");
				appended = true;
				await entry.writer.flush();
			}
			// The last await is behind us: a seed's transcript still holding now holds until the worker is published.
			throwIfStale(signal);
			this.#records.set(key, record);
			const jobId = this.#registerTurnJob(session, manager, record, args.prompt, { first: true, seed: args.seed });
			this.#emit(record, "spawned");
			return { id, jobId, scope: { ...scope }, token };
		} catch (error) {
			// Stale wins over a failed write. Unwritten, nothing of the worker exists; written, its record stays on the
			// branch it was appended to, and nothing (no cleanup, no tombstone) goes into the one that replaced it.
			throwIfStale(signal);
			this.#records.delete(key);
			// No spawn record was written: there is nothing to end.
			if (!appended) throw error;
			record.killed = true;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "spawn failed";
			// The cleanup is bound to the same transcript: a replacement meanwhile gets no tombstone, and still wins
			// over the cleanup's own failure.
			try {
				record.terminalPersisted = await this.#appendTombstone(session, record, "spawn-failed", signal);
			} catch (cleanupError) {
				throwIfStale(signal);
				throw cleanupError;
			}
			throwIfStale(signal);
			if (!record.terminalPersisted) {
				// A rejected terminal write leaves this dead record in the map so mode exit can retry it.
				this.#records.set(key, record);
				throw new ToolError("Vibe parent session changed before spawn failure could be persisted.");
			}
			throw error;
		}
	}

	/**
	 * Send a message to a worker. Mid-turn and streaming → steering; mid-turn
	 * otherwise → queued for the next turn; idle/parked → starts a new
	 * background turn immediately. A turn another agent's message started is
	 * never steered: the owner's message waits for a turn of its own, which
	 * keeps the owner's rights (it may ask other topics).
	 */
	async send(session: ToolSession, args: { session: string; message: string }): Promise<VibeSendOutcome> {
		const scope = this.ownerScope(session);
		const record = this.#record(scope, args.session);
		if (record.state === "dead") {
			throw new ToolError(`Vibe session "${record.id}" is dead. Spawn a new one with vibe_spawn.`);
		}
		const message = args.message.trim();
		if (record.closed) {
			throw new ToolError(`Topic "${record.id}" is closed. Reopen it before sending.`);
		}
		if (record.closing) {
			throw new ToolError(`Topic "${record.id}" is closing.`);
		}
		if (!message) throw new ToolError("Message must not be empty.");
		const registered = this.#registeredAgent(record);
		if (AgentRegistry.global().get(record.id) && !registered) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}

		if (!record.turn && (!registered || (registered.status !== "idle" && registered.status !== "parked"))) {
			throw new ToolError(`Vibe session "${record.id}" no longer resolves to this parent session.`);
		}
		// The board's gist for the topic: what its owner last asked, not what an agent wrote.
		record.ownerLine = firstLine(message);
		if (record.turn) {
			const live = registered?.session;
			// Steer only into the run this turn drives; a settling turn is waiting out a continuation.
			if (live?.isStreaming && !record.turn.settling && record.turn.startedBy.length === 0) {
				await live.steer(message, undefined, { attribution: "agent" });
				record.lastActivityAt = Date.now();
				return { id: record.id, mode: "steered" };
			}
			record.queue.push({ text: message });
			record.lastActivityAt = Date.now();
			return { id: record.id, mode: "queued" };
		}
		return { id: record.id, mode: "turn", jobId: this.enqueue(session, record.id, { text: message })! };
	}

	/** The live worker `id` of `session`'s scope (agents' asks to topics; see `topics/workers`). */
	worker(session: ToolSession, id: string): WorkerView | undefined {
		const record = this.#records.get(scopeKey(this.ownerScope(session), id));
		return record && record.state !== "dead" ? this.#view(record) : undefined;
	}

	#view(record: VibeRecord): WorkerView {
		const turn = record.turn;
		const streaming =
			turn !== undefined && !turn.settling && this.#registeredAgent(record)?.session?.isStreaming === true;
		return {
			id: record.id,
			ownerId: record.ownerId,
			closed: record.closed === true || record.closing === true,
			turn: turn && { startedBy: turn.startedBy, askers: turn.askers, streaming },
		};
	}

	/**
	 * Hold `entry` for worker `id`'s next turn, and start that turn now when the
	 * worker is idle and `entry` is not a note. Returns the started turn's job id.
	 */
	enqueue(session: ToolSession, id: string, entry: QueuedMessage): string | undefined {
		const record = this.#record(this.ownerScope(session), id);
		if (record.state === "dead") {
			throw new ToolError(`Topic "${record.id}" no longer exists.`);
		}
		if (record.closed) {
			throw new ToolError(`Topic "${record.id}" is closed; its owner has to reopen it first.`);
		}
		if (record.closing) {
			throw new ToolError(`Topic "${record.id}" is closing.`);
		}
		if (!record.turn && !entry.note) {
			const registered = this.#registeredAgent(record);
			if (!registered || (registered.status !== "idle" && registered.status !== "parked")) {
				throw new ToolError(`Topic "${record.id}" no longer resolves to this session.`);
			}
		}
		record.queue.push(entry);
		if (record.turn || entry.note) return undefined;
		try {
			return this.#startQueued(session, this.#manager(session), record);
		} catch (error) {
			record.queue.splice(record.queue.indexOf(entry), 1);
			throw error;
		}
	}

	/**
	 * Start a turn with the next batch of queued messages: those of one origin
	 * (the owner, or agents), so an agent's message never takes asking rights
	 * from an owner's turn; progress notes ride along. Returns the turn's job
	 * id, or `undefined` when only notes are queued. A failed start leaves the
	 * batch queued.
	 */
	#startQueued(session: ToolSession, manager: AsyncJobManagerApi, record: VibeRecord): string | undefined {
		if (record.turn || record.closed || record.closing || record.killed || record.suspended) return undefined;
		if (!record.queue.some(entry => !entry.note)) return undefined;
		let fromAgent: boolean | undefined;
		let end = 0;
		for (; end < record.queue.length; end++) {
			const entry = record.queue[end]!;
			if (entry.note) continue;
			if (fromAgent === undefined) fromAgent = entry.from !== undefined;
			else if (fromAgent !== (entry.from !== undefined)) break;
		}
		const batch = record.queue.splice(0, end);
		try {
			return this.#registerTurnJob(session, manager, record, batch.map(entry => entry.text).join("\n\n"), {
				first: false,
				batch,
			});
		} catch (error) {
			record.queue.unshift(...batch);
			throw error;
		}
	}

	/** Owner-facing summary of every worker in the caller's scope, newest activity first (topics list). */
	describe(session: VibeParentSession): WorkerSummary[] {
		const scope = this.ownerScope(session);
		const summaries: WorkerSummary[] = [];
		for (const record of this.#records.values()) {
			if (!matchesScope(record, scope) || record.state === "dead") continue;
			summaries.push({
				id: record.id,
				title: record.title ?? record.id,
				state: record.closed ? "closed" : record.state,
				turns: record.turnCount,
				queued: record.queue.length,
				createdAt: record.createdAt,
				lastActivityAt: record.lastActivityAt,
				lastActivity: record.lastActivity,
				ownerLine: record.ownerLine,
				sessionFile: record.childSessionFile,
				turnStartedAt: record.turn?.startedAt,
			});
		}
		return summaries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
	}

	/**
	 * Close a worker without losing it: sends are refused until {@link reopen},
	 * the conversation file is kept, and a restart restores it as closed.
	 * Refused while a turn is in flight so a closing note is never cut off.
	 */
	async close(session: VibeParentSession, id: string): Promise<void> {
		const record = this.#record(this.ownerScope(session), id);
		if (record.state === "dead") throw new ToolError(`Topic "${record.id}" no longer exists.`);
		if (record.closed) return;
		if (record.closing) throw new ToolError(`Topic "${record.id}" is already closing.`);
		if (record.turn) throw new ToolError(`Topic "${record.id}" is working; close it once its turn settles.`);
		record.closing = true;
		try {
			await this.#appendRequired(session, record, {
				...this.#eventBase(record),
				action: "tombstone",
				reason: "closed",
			});
			if (record.killed || record.suspended) return;
			record.closed = true;
			record.queue.length = 0;
			record.lastActivityAt = Date.now();
			this.#emit(record, "closed");
		} finally {
			record.closing = false;
		}
	}

	/** Reopen a closed worker; its next send continues the full conversation. */
	async reopen(session: VibeParentSession, id: string): Promise<void> {
		const record = this.#record(this.ownerScope(session), id);
		if (record.closing) throw new ToolError(`Topic "${record.id}" is closing.`);
		if (!record.closed) return;
		await this.#appendRequired(session, record, {
			...this.#eventBase(record),
			action: "tombstone-revoked",
			reason: "closed",
		});
		record.closed = false;
		record.lastActivityAt = Date.now();
		this.#emit(record, "reopened");
	}

	/** Change a worker's owner-facing title. */
	async rename(session: VibeParentSession, id: string, title: string): Promise<void> {
		const record = this.#record(this.ownerScope(session), id);
		const trimmed = title.trim();
		if (!trimmed) throw new ToolError("Title must not be empty.");
		if (record.title === trimmed) return;
		await this.#appendRequired(session, record, { ...this.#eventBase(record), action: "retitled", title: trimmed });
		record.title = trimmed;
		this.#emit(record, "retitled");
	}

	/** Persist an owner action; an in-memory-only change would be lost or contradicted on resume. */
	async #appendRequired(session: VibeParentSession, record: VibeRecord, event: VibeLifecycleEvent): Promise<void> {
		if (!record.childSessionFile) return;
		if (!(await this.#appendLifecycleEvent(session, event, record.parentSessionFile))) {
			throw new ToolError(`Topic "${record.id}" changed parent session; the change was not saved.`);
		}
	}

	/** Whether the session's only executing tools are waits blocked on pause-gated workers. */
	isBlockedOnPausedWorkers(session: AgentSessionHandle): boolean {
		const waits = this.#blockingWaits.get(session);
		if (!waits?.size) return false;
		const pending = session.agent.state.pendingToolCalls;
		if (pending.size === 0) return false;
		for (const id of pending) {
			if (!waits.get(id)?.()) return false;
		}
		return true;
	}

	/**
	 * Block until one watched session's in-flight turn settles, the timeout
	 * elapses, or `signal` aborts — `hub` wait semantics. Settled turns are
	 * acknowledged against the job manager so their results are not delivered
	 * a second time as async follow-ups.
	 */
	async wait(
		session: ToolSession,
		args: {
			sessions?: string[];
			timeoutMs?: number;
			signal?: AbortSignal;
			toolCallId?: string;
		},
	): Promise<VibeWaitOutcome> {
		const scope = this.ownerScope(session);
		const manager = this.#manager(session);
		// Named sessions are watched regardless of state (a just-settled turn is
		// reported from its retained job); the no-args form watches every
		// session with a turn actually in flight.
		const watched = args.sessions?.length
			? args.sessions.map(id => this.#record(scope, id))
			: [...this.#records.values()].filter(record => matchesScope(record, scope) && record.turn !== undefined);

		// Snapshot each watched turn's job at entry: #finishTurn installs a
		// queued follow-up turn inside the settling job's callback (before that
		// job's promise resolves), so re-reading record.turn after the race
		// would inspect the *next* running job and silently drop the settled
		// result — whose async delivery watchJobs is suppressing on our behalf.
		const snapshots: Array<{ record: VibeRecord; jobId: string }> = [];
		for (const record of watched) {
			const jobId = record.turn?.jobId ?? record.lastJobId;
			if (jobId) snapshots.push({ record, jobId });
		}

		const collectSettled = (): VibeWaitOutcome["settled"] => {
			const settled: VibeWaitOutcome["settled"] = [];
			for (const { record, jobId } of snapshots) {
				const job = manager.getJob(jobId);
				if (!job || job.status === "running") continue;
				settled.push({
					id: record.id,
					jobId,
					status: job.status,
					resultText: job.resultText ?? job.errorText ?? "(no output)",
				});
			}
			return settled;
		};

		const runningTurns: Array<{ record: VibeRecord; job: AsyncJob }> = [];
		for (const { record, jobId } of snapshots) {
			const job = manager.getJob(jobId);
			if (job?.status === "running") runningTurns.push({ record, job });
		}

		let waitEndedByTimeout = false;
		if (runningTurns.length > 0 && collectSettled().length === 0) {
			const timeoutMs = Math.max(1, Math.trunc(args.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS));
			const watchedJobIds = runningTurns.map(({ job }) => job.id);
			manager.watchJobs(watchedJobIds);
			const { promise: timeoutPromise, resolve: timeoutResolve } = Promise.withResolvers<"timeout">();
			const timeoutHandle = setTimeout(() => timeoutResolve("timeout"), timeoutMs);
			const racePromises: Array<Promise<"settled" | "timeout" | "aborted">> = [
				...runningTurns.map(({ job }) => job.promise.then(() => "settled" as const)),
				timeoutPromise,
			];
			let abortCleanup: (() => void) | undefined;
			if (args.signal) {
				const { promise: abortPromise, resolve: abortResolve } = Promise.withResolvers<"aborted">();
				const onAbort = () => abortResolve("aborted");
				if (args.signal.aborted) {
					onAbort();
				} else {
					args.signal.addEventListener("abort", onAbort, { once: true });
					abortCleanup = () => args.signal?.removeEventListener("abort", onAbort);
				}
				racePromises.push(abortPromise);
			}
			const { toolCallId } = args;
			let waits: Map<string, () => boolean> | undefined;
			try {
				const owner = toolCallId === undefined ? undefined : session.getAgentSession?.();
				if (owner && toolCallId !== undefined) {
					waits = this.#blockingWaits.get(owner);
					if (!waits) this.#blockingWaits.set(owner, (waits = new Map()));
					waits.set(
						toolCallId,
						() =>
							!args.signal?.aborted &&
							runningTurns.every(
								({ record, job }) =>
									record.turn?.jobId === job.id &&
									manager.getJob(job.id)?.status === "running" &&
									this.#registeredAgent(record)?.session?.agent.isPaused === true,
							),
					);
				}
				waitEndedByTimeout = (await Promise.race(racePromises)) === "timeout";
			} finally {
				if (toolCallId !== undefined) waits?.delete(toolCallId);
				manager.unwatchJobs(watchedJobIds);
				clearTimeout(timeoutHandle);
				abortCleanup?.();
			}
		}

		const settled = collectSettled();
		manager.consumeJobResults(settled.map(entry => entry.jobId));
		// Current in-flight state, independent of the snapshot: a session whose
		// watched turn settled may already be mid queued follow-up.
		const stillRunning = watched.filter(record => record.turn !== undefined).map(record => record.id);
		return { settled, stillRunning, timedOut: waitEndedByTimeout && settled.length === 0 };
	}

	/** Detach one parent's process-local workers without tombstoning their persisted conversations. */
	async suspendScope(scope: VibeOwnerScope, manager?: AsyncJobManagerApi): Promise<number> {
		const records = [...this.#records.values()].filter(record => matchesScope(record, scope));
		const teardown = records.map(record => ({
			record,
			ref: this.#registeredAgent(record),
			job: record.turn && manager ? manager.getJob(record.turn.jobId) : undefined,
		}));
		for (const { record } of teardown) {
			record.suspended = true;
			record.queue.length = 0;
			record.state = "dead";
			record.lastActivityAt = Date.now();
			record.lastActivity = "suspended for parent-session switch";
			this.#records.delete(scopeKey(scope, record.id));
			if (record.turn && manager) manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
		}
		const deadline = Date.now() + this.#teardownGraceMs;
		const cleanup = teardown.map(entry => ({
			...entry,
			releaseTask: entry.ref ? this.#trackAgentRelease(entry.record.id, entry.ref, "detach") : undefined,
			jobTask: entry.job ? this.#trackJobSettlement(entry.record, entry.job) : undefined,
		}));
		await waitForVibeTeardown(
			cleanup.flatMap(entry => [entry.releaseTask, entry.jobTask].filter(task => task !== undefined)),
			deadline,
		);
		for (const { record, ref, releaseTask, job, jobTask } of cleanup) {
			if (ref && releaseTask) this.#finishAgentRelease(record.id, ref, releaseTask, "detach");
			if (job && jobTask?.status() === "pending") {
				logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
					id: record.id,
					jobId: job.id,
				});
				this.#continueSuspendedCleanup(scope, record, jobTask);
			}
			if (this.#records.has(scopeKey(scope, record.id))) continue;
			const lateRef = this.#registeredAgent(record);
			if (lateRef && lateRef !== ref) {
				await this.#releaseRefWithinDeadline(record.id, lateRef, deadline, "detach");
			}
		}
		return records.length;
	}

	#continueSuspendedCleanup(scope: VibeOwnerScope, record: VibeRecord, jobTask: TrackedVibeTeardown): void {
		void jobTask.promise
			.then(async () => {
				if (this.#records.has(scopeKey(scope, record.id))) return;
				const lateRef = this.#registeredAgent(record);
				if (!lateRef) return;
				await this.#releaseRefWithinDeadline(record.id, lateRef, Date.now() + this.#teardownGraceMs, "detach");
			})
			.catch(error => {
				logger.warn("vibe: failed to finish suspended worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/**
	 * Terminate one worker; a tombstone failure still tears it down before reconciliation and error delivery.
	 * When `identity` is provided, only that exact spawned worker instance in its original scope is killed:
	 * if it was already suspended, removed, or replaced (for example after a parent session switch), this is a
	 * no-op and never touches another session's worker sharing the same id.
	 */
	async kill(session: ToolSession, id: string, identity?: VibeWorkerIdentity): Promise<VibeKillOutcome> {
		if (identity) {
			const key = scopeKey(identity.scope, id.trim());
			const target = this.#records.get(key);
			if (!target || !matchesScope(target, identity.scope) || target.token !== identity.token || target.suspended) {
				return { id, cancelledTurn: false };
			}
			return this.#withTerminationLock(identity.scope, () => {
				const record = this.#records.get(key);
				if (
					!record ||
					record !== target ||
					!matchesScope(record, identity.scope) ||
					record.token !== identity.token ||
					record.suspended
				) {
					return Promise.resolve({ id, cancelledTurn: false });
				}
				return this.#killRecord(record, session.asyncJobManager, session, "explicit-kill");
			});
		}
		const scope = this.ownerScope(session);
		// As close: a worker that does not exist yet (its spawn still pending) is not found, now or once its spawn,
		// which holds the lock, publishes it.
		const target = this.#record(scope, id);
		return this.#withTerminationLock(scope, () => {
			const record = this.#record(scope, id);
			if (record !== target) throw new ToolError(`Unknown vibe session "${id}".`);
			return this.#killRecord(record, session.asyncJobManager, session, "explicit-kill");
		});
	}

	/** Kill every live session in one parent scope after durably recording the complete mode-exit intent. */
	async killAll(session: VibeParentSession, ownerScope?: VibeOwnerScope): Promise<number> {
		const scope = ownerScope ?? this.ownerScope(session);
		return this.#withTerminationLock(scope, async () => {
			try {
				const killed = await this.#killAllLocked(session, scope);
				this.#terminatedScopes.add(scopeKey(scope, ""));
				return killed;
			} catch (error) {
				if (error instanceof SessionPersistenceIndeterminateError) {
					this.#terminatedScopes.add(scopeKey(scope, ""));
				}
				throw error;
			}
		});
	}

	async #killAllLocked(session: VibeParentSession, scope: VibeOwnerScope): Promise<number> {
		const records = [...this.#records.values()].filter(
			record => matchesScope(record, scope) && !(record.state === "dead" && record.terminalPersisted),
		);
		if (records.length === 0) {
			const entries = session.sessionManager?.getBranch() ?? [];
			for (let index = entries.length - 1; index >= 0; index--) {
				const entry = entries[index];
				if (entry.type !== "mode_change") continue;
				if (entry.mode === "none") return 0;
				break;
			}
		}
		try {
			await this.#persistModeExit(session, scope, records);
		} catch (error) {
			if (error instanceof SessionPersistenceIndeterminateError) {
				const teardownDeadline = Date.now() + this.#teardownGraceMs;
				await Promise.all(
					records.map(record =>
						this.#killRecord(record, session.asyncJobManager, session, "mode-exit", false, teardownDeadline),
					),
				);
			}
			throw error;
		}
		const teardownDeadline = Date.now() + this.#teardownGraceMs;
		await Promise.all(
			records.map(record =>
				this.#killRecord(record, session.asyncJobManager, session, "mode-exit", true, teardownDeadline),
			),
		);
		return records.length;
	}

	async #killRecord(
		record: VibeRecord,
		manager: AsyncJobManagerApi | undefined,
		session: VibeParentSession,
		reason: VibeTombstoneReason,
		persistTerminal = true,
		teardownDeadline?: number,
	): Promise<VibeKillOutcome> {
		const registered = this.#registeredAgent(record);
		const settlingJobs = new Set<AsyncJob>();
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
		}
		let persistenceError: unknown;
		if (persistTerminal && !record.terminalPersisted) {
			try {
				if (record.killed) {
					const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
					if (!recover) throw new ToolError("Vibe tombstone recovery requires parent-session persistence.");
					await recover.call(session.sessionManager);
				}
				if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
					if (!(await this.#appendTombstone(session, record, reason))) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
					}
				}
				record.terminalPersisted = true;
			} catch (error) {
				persistenceError = error;
			}
		}
		record.killed = true;
		record.queue.length = 0;
		let cancelledTurn = false;
		if (record.turn && manager) {
			const job = manager.getJob(record.turn.jobId);
			if (job) settlingJobs.add(job);
			cancelledTurn = manager.cancel(record.turn.jobId, { ownerId: record.ownerId });
		}
		record.state = "dead";
		record.lastActivityAt = Date.now();
		record.lastActivity = "killed";
		const deadline = teardownDeadline ?? Date.now() + this.#teardownGraceMs;
		const releaseTask = registered ? this.#trackAgentRelease(record.id, registered, "release") : undefined;
		const jobCleanup = [...settlingJobs].map(job => ({ job, task: this.#trackJobSettlement(record, job) }));
		await waitForVibeTeardown(
			[releaseTask, ...jobCleanup.map(entry => entry.task)].filter(task => task !== undefined),
			deadline,
		);
		if (registered && releaseTask) this.#finishAgentRelease(record.id, registered, releaseTask, "release");
		const pendingJobs = jobCleanup.filter(entry => entry.task.status() === "pending");
		for (const { job } of pendingJobs) {
			logger.warn("vibe: timed out waiting for cancelled worker turn; cleanup continues in the background", {
				id: record.id,
				jobId: job.id,
			});
		}
		const terminalRef = registered ?? this.#registeredAgent(record) ?? null;
		await this.#markTerminalRecord(record, terminalRef, deadline);
		if (pendingJobs.length > 0) {
			this.#continueKilledCleanup(
				record,
				pendingJobs.map(entry => entry.task),
				registered,
			);
		}
		if (persistenceError) {
			let finalPersistenceError = persistenceError;
			const recover = session.sessionManager?.recoverPersistenceFromCurrentState;
			if (recover) {
				try {
					await recover.call(session.sessionManager);
					if (!this.#hasInMemoryTombstone(session, record) && record.childSessionFile) {
						if (!(await this.#appendTombstone(session, record, reason))) {
							throw new ToolError(`Vibe session "${record.id}" changed parent scope before termination.`);
						}
					}
					record.terminalPersisted = true;
				} catch (recoveryError) {
					if (recoveryError instanceof SessionPersistenceIndeterminateError) {
						finalPersistenceError = recoveryError;
					}
					logger.warn("vibe: failed to reconcile explicit tombstone persistence", {
						id: record.id,
						error: recoveryError instanceof Error ? recoveryError.message : String(recoveryError),
					});
				}
			}
			throw finalPersistenceError;
		}
		return { id: record.id, cancelledTurn };
	}

	async #markTerminalRecord(
		record: VibeRecord,
		expected: AgentRef | null | undefined,
		teardownDeadline: number,
	): Promise<void> {
		if (!record.childSessionFile) return;
		try {
			const persisted = await SessionManager.peekSessionInit(record.childSessionFile, record.sessionStorage);
			if (persisted?.init) {
				await this.#markTerminalRef(
					record.id,
					record.ownerId,
					record.childSessionFile,
					record.sessionStorage,
					expected,
					teardownDeadline,
				);
			}
		} catch (error) {
			logger.warn("vibe: failed to retain terminal worker transcript", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	#continueKilledCleanup(
		record: VibeRecord,
		jobTasks: readonly TrackedVibeTeardown[],
		expected: AgentRef | undefined,
	): void {
		void Promise.allSettled(jobTasks.map(task => task.promise))
			.then(() => this.#markTerminalRecord(record, expected, Date.now() + this.#teardownGraceMs))
			.catch(error => {
				logger.warn("vibe: failed to finish killed worker cleanup", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			});
	}

	/** Build the ExecutorOptions for a first spawn, mirroring the `task`/eval-bridge plumbing. */
	async #buildSpawnOptions(
		session: ToolSession,
		record: VibeRecord,
		message: string,
		signal: AbortSignal,
		onProgress: (progress: AgentProgress) => void,
	): Promise<ExecutorOptions> {
		const sessionFile = session.getSessionFile();
		const sessionArtifactsDir = sessionFile ? sessionFile.slice(0, -6) : null;
		const artifactsDir = sessionArtifactsDir ?? path.join(os.tmpdir(), `omp-vibe-${Snowflake.next()}`);
		await fs.mkdir(artifactsDir, { recursive: true });
		if (!sessionArtifactsDir) registerArtifactsDir(artifactsDir);
		const localProtocolOptions = sessionLocalProtocolOptions(session);
		// Same exact-name pool task dispatch and persisted revival apply, so a
		// worker is restricted from its first turn, not only after a revive.
		const agentAccountPools = validateAgentAccountPools(cfgTaskAgentAccountPools.get(session.settings));
		return {
			cwd: session.cwd,
			costGate: session.costGate,
			agent: record.agent,
			task: message,
			assignment: message,
			description: `vibe ${record.cli} session`,
			index: 0,
			id: record.id,
			taskDepth: session.taskDepth ?? 0,
			...(this.policy.ownerSpawnDepth ? { spawnDepth: spawnDepthOf(session) } : {}),
			detached: true,
			modelOverride: record.modelOverride,
			modelRole: record.modelRole,
			parentActiveModelPattern: session.getActiveModelString?.(),
			thinkingLevel: record.agent.thinkingLevel,
			sessionFile,
			sessionStorage: record.sessionStorage,
			persistArtifacts: Boolean(sessionFile),
			artifactsDir,
			enableLsp: session.enableLsp ?? true,
			signal,
			eventBus: session.eventBus,
			subagentEventBus: session.subagentEventBus,
			onProgress,
			authStorage: session.authStorage,
			modelRegistry: session.modelRegistry,
			settings: session.settings,
			asyncJobManager: session.asyncJobManager,
			backgroundLifecycle: session.backgroundLifecycle,
			timedPromotion: session.timedPromotion,
			inheritedSessionAgents: session.getSessionAgents?.(),
			mcpManager: session.mcpManager ?? MCPManager.instance(),
			mcpToolScope: session.mcpToolScope,
			mcpServers: session.mcpServers,
			contextFiles: session.contextFiles,
			noContextFiles: session.noContextFiles,
			skills: [...(session.skills ?? [])],
			workspaceTree: session.workspaceTree,
			promptTemplates: session.promptTemplates,
			rules: session.rules,
			preloadedExtensionPaths: session.extensionPaths,
			preloadedPreparedExtensions: session.preparedExtensions,
			preloadedCustomToolPaths: session.customToolPaths,
			localProtocolOptions,
			parentArtifactManager: session.getArtifactManager?.() ?? undefined,
			parentHindsightSessionState: session.getHindsightSessionState?.(),
			parentMnemopiSessionState: session.getMnemopiSessionState?.(),
			parentTelemetry: session.getTelemetry?.(),
			parentAgentId: session.getAgentId?.() ?? MAIN_AGENT_ID,
			rootSessionId: spawnRootSessionId(session),
			ownerKey: session.getOwnerKey?.(),
			parentPromptCacheKey: session.getPromptCacheKey?.(),
			parentServiceTier: session.getServiceTierByFamily ? (session.getServiceTierByFamily() ?? null) : undefined,
			oauthAccountPools: Object.hasOwn(agentAccountPools, record.agent.name)
				? agentAccountPools[record.agent.name]
				: undefined,
			keepAlive: true,
			disableAgySubagent: true,
		};
	}

	/** Register one background job that runs a single worker turn and self-delivers its result. */
	#registerTurnJob(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		message: string,
		options: { first: boolean; batch?: readonly QueuedMessage[]; seed?: VibeSeed },
	): string {
		const turnIndex = record.turnCount + 1;
		const starters = (options.batch ?? []).filter(entry => entry.from !== undefined && !entry.note);
		const askers = new Map<string, { messageId: string; replySignal?: AbortSignal }>();
		for (const entry of starters) {
			if (!entry.askId) continue;
			const existing = askers.get(entry.from!);
			if (!existing || existing.replySignal?.aborted) {
				askers.set(entry.from!, {
					messageId: entry.askId,
					...(entry.replySignal ? { replySignal: entry.replySignal } : {}),
				});
			}
		}
		const turn: VibeTurn = {
			jobId: "",
			message,
			startedAt: Date.now(),
			trace: [],
			toolCount: 0,
			startedBy: [...new Set(starters.map(entry => entry.from!))],
			askers: [...askers].map(([from, asker]) => ({ from, ...asker })),
		};

		let firstTurnReported = !options.seed;
		const reportFirstTurn = (outcome: FirstTurnOutcome) => {
			if (firstTurnReported) return;
			firstTurnReported = true;
			options.seed?.firstTurn(outcome);
		};
		/** A first turn the child did not report on ended: cancelled when it was aborted, else failed with `error`. */
		const endFirstTurn = (aborted: boolean, error: string | undefined) =>
			reportFirstTurn(
				aborted || options.seed?.signal.aborted
					? { kind: "cancelled" }
					: {
							kind: "start-failed",
							code: "start_failed",
							error: error ?? "The first turn ended before it started.",
						},
			);
		let firstTurnError: string | undefined;
		const jobId = manager.register(
			"task",
			`vibe ${record.cli} ${record.id}: ${firstLine(message, 60)}`,
			async ({ jobId: ownJobId, signal, reportProgress }) => {
				const onProgress = (progress: AgentProgress): void => {
					mergeTrace(turn, progress);
					turn.completionPercent = progress.completionPercent;
					turn.stage = progress.stage;
					record.resolvedModel = progress.resolvedModel ?? record.resolvedModel;
					// recentOutput is newest-first; keep the latest lines oldest-first for display.
					record.live = {
						currentTool: progress.currentTool,
						currentToolArgs: progress.currentToolArgs,
						lastIntent: progress.lastIntent,
						outputTail: progress.recentOutput.slice(0, 3).reverse(),
					};
					const gist =
						progress.lastIntent ??
						(progress.currentTool ? `${progress.currentTool} ${progress.currentToolArgs ?? ""}` : undefined);
					if (gist) record.lastActivity = firstLine(gist);
					record.lastActivityAt = Date.now();
					// Job snapshots (`wait`, the jobs dock, extensions) read the estimate from the job's progress record.
					void reportProgress(gist ? firstLine(gist) : firstLine(message), { progress: [progress] });
				};
				try {
					// Started here, inside the failure boundary: a seed that fails settles the worker like a failed turn.
					const seed = await options.seed?.build();
					record.state = "running";
					record.turnCount = turnIndex;
					record.lastActivityAt = Date.now();
					this.#emit(record, "turn-started");
					const turnStartedPersisted = await this.#appendLifecycleEvent(
						session,
						{
							...this.#eventBase(record),
							action: "turn-started",
							turn: turnIndex,
						},
						record.parentSessionFile,
					);
					if (record.childSessionFile && !turnStartedPersisted) {
						throw new ToolError(`Vibe session "${record.id}" changed parent scope before its turn started.`);
					}
					const topicBoard = this.policy.boardFor?.(
						this.describe(session).filter(topic => topic.id !== record.id),
					);
					const spawnOptions = options.first
						? await this.#buildSpawnOptions(session, record, message, signal, onProgress)
						: undefined;
					const result = spawnOptions
						? await runSubprocess({
								...spawnOptions,
								topicBoard,
								onFirstTurn: options.seed ? reportFirstTurn : undefined,
								launchSignal: options.seed?.signal,
								launchPreamble: seed,
							})
						: await runSubagentFollowUpTurn({
								id: record.id,
								agent: record.agent,
								message,
								description: `vibe ${record.cli} session`,
								signal,
								onProgress,
								eventBus: session.eventBus,
								subagentEventBus: session.subagentEventBus,
								artifactsDir: session.getSessionFile()?.slice(0, -6),
								topicBoard,
								completionProbe: isCompletionProbeEnabled(session.settings, session.taskDepth ?? 0),
							});
					firstTurnError = result.error;
					return await this.#settleTurn(session, manager, record, turn, ownJobId, turnIndex, result, signal);
				} catch (error) {
					if (error instanceof VibeTurnError) throw error;
					const reason = error instanceof Error ? error.message : String(error);
					firstTurnError ??= reason;
					record.lastActivity = firstLine(`turn failed: ${reason}`);
					await this.#finishTurn(session, manager, record, ownJobId, signal);
					if (!record.suspended) {
						await this.policy.onTurnSettled?.({ id: record.id, askers: turn.askers, error: reason });
					}
					throw new VibeTurnError(
						`[vibe:${record.id} cli=${record.cli} turn=${turnIndex}] turn failed: ${reason}`,
					);
				} finally {
					endFirstTurn(signal.aborted, firstTurnError);
				}
			},
			{
				id: `${record.id}-t${turnIndex}`,
				agentId: record.id,
				ownerId: record.ownerId,
				...(!this.policy.deliverResults ? { holdsRun: false } : {}),
			},
		);
		// A job the manager never ran, or whose failure it recorded on the job, still ends the first turn.
		const settled = manager.getJob(jobId)?.promise;
		if (settled) {
			void settled.then(
				() => endFirstTurn(false, undefined),
				error => endFirstTurn(false, error instanceof Error ? error.message : String(error)),
			);
		} else endFirstTurn(false, undefined);
		// Topic results are read by the owner from the topic itself; they must not land in the parent conversation.
		if (!this.policy.deliverResults) manager.acknowledgeDeliveries([jobId]);
		turn.jobId = jobId;
		record.turn = turn;
		return jobId;
	}

	/** Post-turn bookkeeping shared by success and failure paths: clear the in-flight turn, flush the queue. */
	async #finishTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		settledJobId: string,
		signal: AbortSignal,
	): Promise<void> {
		// Keep `record.turn` occupied (with `settling = true`) across all awaits so concurrent
		// `send()`/`enqueue()` safely queue onto `record.queue` and `close()` is rejected while settling.
		if (record.turn) record.turn.settling = true;
		// A message injected as the run ended (a peer message, an advisor note) can leave the worker
		// streaming a continuation; judged mid-stream, its `running` ref reads as unrecoverable (#16490).
		const continuing = record.killed || record.suspended ? undefined : this.#registeredAgent(record);
		const live = continuing?.status === "running" ? continuing.session : undefined;
		if (live) {
			const idle = Promise.withResolvers<void>();
			const unsubscribe = live.subscribeRunState(state => {
				if (state === "idle") idle.resolve();
			});
			// A disposed session can drop its listeners without reporting idle; its ref detaching ends the wait too.
			const unwatch = AgentRegistry.global().onChange(() => {
				if (this.#registeredAgent(record)?.session !== live) idle.resolve();
			});
			try {
				if (live.isStreaming) {
					// Cancelled (kill, shutdown): judge the worker as it stands.
					await untilAborted(signal, () => idle.promise).catch(() => undefined);
				}
			} finally {
				unsubscribe();
				unwatch();
			}
		}
		record.lastJobId = settledJobId;
		record.lastActivityAt = Date.now();
		if (record.killed || record.suspended) {
			record.turn = undefined;
			record.live = undefined;
			record.state = "dead";
			return;
		}
		// Only an idle/parked ref with this parent's exact child file is resumable.
		const registered = this.#registeredAgent(record);
		const resumable = Boolean(registered && (registered.status === "idle" || registered.status === "parked"));
		if (!resumable) {
			record.state = "dead";
			try {
				const persisted = await this.#appendTombstone(session, record, "unrecoverable");
				if (persisted) record.terminalPersisted = true;
			} finally {
				record.turn = undefined;
				record.live = undefined;
			}
			return;
		}
		let settledPersisted: boolean;
		try {
			settledPersisted = await this.#appendLifecycleEvent(
				session,
				{
					...this.#eventBase(record),
					action: "turn-settled",
					turn: record.turnCount,
				},
				record.parentSessionFile,
			);
		} catch (error) {
			record.turn = undefined;
			record.live = undefined;
			record.state = record.killed || record.suspended ? "dead" : "idle";
			throw error;
		}
		record.turn = undefined;
		record.live = undefined;
		if (record.killed || record.suspended) {
			record.state = "dead";
			return;
		}
		if (record.childSessionFile && !settledPersisted) {
			record.state = "dead";
			return;
		}
		record.state = "idle";
		this.#emit(record, "turn-settled");
		if (!record.turn && !record.closed && !record.closing) {
			try {
				this.#startQueued(session, manager, record);
			} catch (error) {
				// Leave the messages recoverable: a later vibe_send flushes again.
				logger.warn("vibe: failed to start queued follow-up turn", {
					id: record.id,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	/** Format a settled turn into the self-delivering result text (activity trace + response). */
	async #settleTurn(
		session: ToolSession,
		manager: AsyncJobManagerApi,
		record: VibeRecord,
		turn: VibeTurn,
		settledJobId: string,
		turnIndex: number,
		result: SingleResult,
		signal: AbortSignal,
	): Promise<AsyncJobRunResult> {
		const failed = result.exitCode !== 0 || result.aborted === true;
		const status = result.aborted ? "aborted" : failed ? "failed" : "completed";
		// Set before the record goes idle, so an idle topic never shows its in-turn gist.
		record.lastActivity = firstLine(
			failed
				? `turn ${turnIndex} ${status}: ${result.abortReason ?? result.error ?? ""}`
				: (result.lastIntent ?? result.output),
		);
		await this.#finishTurn(session, manager, record, settledJobId, signal);
		if (!record.suspended) {
			await this.policy.onTurnSettled?.({ id: record.id, askers: turn.askers, result });
		}

		const traceLines = turn.trace.map(entry =>
			firstLine(`${entry.tool}${entry.args ? `(${entry.args})` : ""}`, TRACE_LINE_MAX),
		);
		const traceOverflow = Math.max(0, turn.toolCount - turn.trace.length);
		let response = result.output.trim() || "(no output)";
		let responseTruncated = false;
		if (response.length > RESPONSE_PREVIEW_MAX) {
			const slice = response.slice(0, RESPONSE_PREVIEW_MAX);
			const lastNewline = slice.lastIndexOf("\n");
			response = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
			responseTruncated = true;
		}
		let text: string;
		try {
			text = prompt
				.render(vibeTurnResultTemplate, {
					id: record.id,
					cli: record.cli,
					turn: turnIndex,
					status,
					duration: formatDuration(result.durationMs),
					requests: result.requests,
					toolCount: turn.toolCount,
					model: result.resolvedModel ?? record.resolvedModel ?? "",
					trace: traceLines,
					traceOverflow: traceOverflow > 0 ? traceOverflow : undefined,
					response,
					responseTruncated,
					error: failed ? (result.abortReason ?? result.error ?? result.stderr ?? "") : "",
					alive: record.state !== "dead",
				})
				.trim();
		} catch (error) {
			// A formatting bug must never turn a finished worker turn into a false
			// failure — the work is done; degrade to a plain-text assembly.
			logger.warn("vibe: turn-result template render failed; using plain fallback", {
				id: record.id,
				error: error instanceof Error ? error.message : String(error),
			});
			text = [
				`[vibe:${record.id} cli=${record.cli} turn=${turnIndex} status=${status}]`,
				`Activity (${turn.toolCount} tool calls, ${result.requests} requests):`,
				...traceLines.map(line => `- ${line}`),
				"",
				"Response:",
				response,
			].join("\n");
		}
		if (failed) throw new VibeTurnError(text);
		// A vibe turn job's id is never the agent id, so the delivery names the
		// agent's handles. A follow-up turn that ends in prose writes no
		// `<id>.md`, leaving an earlier turn's output under `agent://<id>`.
		return { text, agentOutputPublished: result.outputPath !== undefined };
	}
}

/**
 * Aggregate tok/s across every live vibe worker session owned by `ownerId`.
 * Returns null when no workers are streaming (so callers can fall back to
 * their own rate unchanged). The director is often idle while workers stream,
 * so without this aggregation the status-line tok/s badge would show a stale
 * value while parallel work is actively generating tokens.
 *
 * Reads each worker's last assistant message via {@link calculateTokensPerSecond}
 * — the same leaf calculator the main status line uses — so worker rates are
 * computed identically to the main session's rate.
 */
export function aggregateVibeWorkerTokensPerSecond(ownerId: string): number | null {
	const ids = new Set<string>();
	for (const workerRegistry of VibeSessionRegistry.activeRegistries()) {
		for (const id of workerRegistry.listIdsByOwner(ownerId)) {
			ids.add(id);
		}
	}
	if (ids.size === 0) return null;
	let total = 0;
	let any = false;
	const registry = AgentRegistry.global();
	for (const id of ids) {
		const workerSession = registry.get(id)?.session;
		if (!workerSession?.isStreaming) continue;
		const rate = calculateTokensPerSecond(workerSession.messages, true);
		if (rate !== null) {
			total += rate;
			any = true;
		}
	}
	return any ? total : null;
}
