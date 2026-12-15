/**
 * Host-facing topics surface: what a host (RPC client, Herdr control socket)
 * may do with the owner's topics. A topic is a persistent worker in the
 * {@link topicsRegistry} scope of the top-level session; the host talks to it
 * directly, without a turn of the main conversation. While a host lives,
 * agents' `agent://<id>` messages to its topics run as topic turns
 * ({@link routeTopicMessage}).
 *
 * The Inbox (the top-level session) also holds topic suggestions
 * (`topics/suggestions`): the Inbox model suggests, the owner accepts (a topic
 * seeded with the chosen Inbox messages) or dismisses, and Organise asks the
 * Inbox model for several suggestions in one turn.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { setIrcRoute } from "../irc/routes";
import { readRpcSubagentTranscript } from "../modes/rpc/rpc-subagents";
import type { RpcSubagentMessagesResult } from "../modes/rpc/rpc-types";
import topicAcceptedTemplate from "../prompts/system/topic-accepted.md" with { type: "text" };
import topicOrganiseTemplate from "../prompts/system/topic-organise.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import type { SessionEntry } from "../session/session-entries";
import type { ToolSession } from "../tools";
import type { VibeWorkerIdentity } from "../vibe/runtime";
import type { WorkerChange, WorkerSummary } from "../vibe/worker-scope";
import { type FirstTurnOutcome, type InboxEpoch, StaleTranscriptError, throwIfStale } from "../session/inbox-epoch";
import { sessionInbox, type TopicsInbox } from "./inbox";
import { buildTopicSeed, type SeedSummarizer, smolSeedSummarizer, topicSeedFloor } from "./seed";
import { requireSeedRoom } from "./seed-room";
import { cfgTopicsEnabled } from "./settings";
import {
	eligibleMessageIds,
	type FoldedSuggestion,
	foldSuggestions,
	formatMessageIndex,
	newSuggestionId,
	requireEligibleMessageIds,
	type SuggestionBoard,
	suggestionSummary,
	TOPIC_CONTINUED_TYPE,
	TOPIC_ORGANISE_TYPE,
	TOPIC_SUGGESTION_STATE_TYPE,
	TOPIC_START_FAILED_TYPE,
	TOPIC_SUGGESTION_TYPE,
	type TopicContinuedDetails,
	TopicsError,
	type TopicSuggestion,
	type TopicSuggestionStateData,
	type TopicStartFailedDetails,
} from "./suggestions";
import { routeTopicMessage, topicsRegistry } from "./workers";

/** One topic as a host sees it. */
export type TopicSummary = WorkerSummary;

/** Outcome of sending to a topic: steered into a running turn, queued behind one, or a new turn. */
export interface TopicSendOutcome {
	id: string;
	mode: "steered" | "queued" | "turn";
}

/** A suggestion was made (saved in the Inbox), accepted or dismissed; `id` is the suggestion's. */
export interface SuggestionChange {
	id: string;
	ownerId: string;
	parentSessionId: string;
	reason: "suggested" | "suggestion-accepted" | "suggestion-dismissed";
}

/** A launch's first request that did not start ({@link FirstTurnOutcome}). */
type StartFailure = Extract<FirstTurnOutcome, { kind: "start-failed" }>;

/**
 * A seeded topic whose first request did not start: too large for its models (`seed_too_large`, with the
 * request's `tokens` and the `limit` it exceeded where known) or failed otherwise (`start_failed`). Sent once,
 * after the topic ended and the Inbox note was attempted (`noteWritten`: whether it was saved); `id` is the
 * topic's, `suggestionId` the accepted suggestion's (open again; absent for `create`).
 */
export interface StartFailedChange {
	id: string;
	ownerId: string;
	parentSessionId: string;
	reason: "start-failed";
	suggestionId?: string;
	code: StartFailure["code"];
	tokens?: number;
	limit?: number;
	noteWritten: boolean;
}

/** What `subscribe` streams to a host: a topic's change, a suggestion's, or a seeded topic that could not start. */
export type TopicChange = WorkerChange | SuggestionChange | StartFailedChange;

/** Dismissed suggestion titles the Inbox board lists. */
export const BOARD_DISMISSED_TITLES = 10;
/** Inbox messages listed (with their ids) in the Organise instruction. */
const ORGANISE_INDEX_MESSAGES = 150;
/** Inbox messages listed when `topic_suggest` names none or wrong ones. */
const SUGGEST_INDEX_MESSAGES = 40;

export interface TopicsHost {
	list(): TopicSummary[];
	/** Start a topic with an owner-facing title and its first message, seeded with Inbox messages when given. */
	create(args: { title: string; message: string; name?: string; seedMessageIds?: string[] }): Promise<{ id: string }>;
	send(id: string, message: string): Promise<TopicSendOutcome>;
	/** Read the topic's own conversation from `fromByte` (incremental). */
	read(id: string, fromByte?: number): Promise<RpcSubagentMessagesResult>;
	close(id: string): Promise<void>;
	reopen(id: string): Promise<void>;
	rename(id: string, title: string): Promise<void>;
	/** Open suggestions, oldest first. */
	suggestions(): TopicSuggestion[];
	/** Open suggestions and the latest dismissed titles, for the Inbox's topic board. */
	suggestionBoard(): SuggestionBoard;
	/** Record the Inbox model's suggestion (`topic_suggest`); creates nothing. */
	suggest(args: { title: string; reason: string; messageIds: string[] }): TopicSuggestion;
	/** Start the suggested topic, seeded with all of the suggestion's messages; returns before the seed is ready. */
	acceptSuggestion(args: { suggestionId: string; by: string }): Promise<{ topicId: string; alreadyAccepted: boolean }>;
	dismissSuggestion(args: { suggestionId: string; by: string }): Promise<{ alreadyDismissed: boolean }>;
	/** Queue one Inbox turn that reviews the history and suggests topics. */
	organise(args: { by: string }): Promise<{ queued: boolean }>;
	/** Restore persisted topics of the current session (startup, session switch). */
	restore(options?: { isStale?: () => boolean }): Promise<number>;
	onChange(listener: (change: TopicChange) => void): () => void;
	/** Stop taking agents' messages to the topics; the topics themselves are kept. */
	dispose(): void;
}

export interface TopicsHostOptions {
	/** The Inbox's session; suggestions, seeds and Organise need it. */
	inbox?: TopicsInbox;
	/** Condenses older seed messages; default one call to the `smol` role model. */
	summarize?: SeedSummarizer;
}

/** A topics operation admitted in one Inbox transcript: the Inbox, that transcript's epoch, and its topics' owner scope. */
interface Admission {
	box: TopicsInbox;
	epoch: InboxEpoch;
	scope: { ownerId: string; parentSessionId: string };
}

/** An operation on a suggestion while it runs, and the epoch (transcript) it runs in. */
interface InFlight<T> {
	epochId: number;
	promise: Promise<T>;
}

/** A spawned topic, its exact worker identity, and how its first request went (the runtime reports it on every exit). */
interface StartedTopic {
	id: string;
	identity: VibeWorkerIdentity;
	firstTurn: Promise<FirstTurnOutcome>;
}

/** The vibe cli a topic's child runs as. */
const TOPIC_CLI = "good";

function requireInbox(inbox: TopicsInbox | undefined): TopicsInbox {
	if (!inbox) throw new Error("Topic suggestions need the Inbox session.");
	return inbox;
}

/**
 * The visible note that `topic` could not start: a short first line (what a card shows), then the cause, and for
 * an accepted suggestion that it is open again.
 */
function startFailedNote(topic: { title: string; suggestionId: string | null }, failure: StartFailure): string {
	const { tokens, limit } = failure;
	const size =
		tokens !== undefined && limit !== undefined
			? `: ${tokens} tokens, limit ${limit}`
			: limit !== undefined
				? `: limit ${limit} tokens`
				: "";
	const cause =
		failure.code === "seed_too_large"
			? `The copied history is too large for the available models${size}.`
			: `Its first request failed: ${failure.error}`;
	const lines = [`Topic "${topic.title}" could not start`, cause];
	if (topic.suggestionId) lines.push("The suggestion is open again.");
	return lines.join("\n");
}

/**
 * Bind the topics registry to the top-level session's tool session. A second
 * host for the same session replaces the first one's message route.
 */
export function createTopicsHost(session: ToolSession, options: TopicsHostOptions = {}): TopicsHost {
	const { inbox } = options;
	const summarize = options.summarize ?? smolSeedSummarizer(session);
	const registry = topicsRegistry();
	const ownedBySession = (change: WorkerChange): boolean => {
		const scope = registry.ownerScope(session);
		return change.ownerId === scope.ownerId && change.parentSessionId === scope.parentSessionId;
	};
	const captureInboxSignal = inbox
		? (): AbortSignal => {
				try {
					return inbox.capture().signal;
				} catch {
					return AbortSignal.abort();
				}
			}
		: undefined;
	const unroute = setIrcRoute(session, (message, bus) =>
		routeTopicMessage(registry, session, message, bus, { captureInboxSignal }),
	);
	const suggestionListeners = new Set<(change: TopicChange) => void>();
	/** Announce a suggestion change to the owner scope of the Inbox transcript it happened in. */
	const emitSuggestion = (id: string, reason: SuggestionChange["reason"], { scope }: Admission): void => {
		for (const listener of suggestionListeners) listener({ id, reason, ...scope });
	};
	/** Suggestions made but not recorded yet (the Inbox turn that made them is still running), by epoch. */
	const unsaved: Array<{ epochId: number; suggestion: TopicSuggestion }> = [];
	/**
	 * Accepts in progress, by suggestion id: the topic is spawned, the accepted state and the note wait for its
	 * first turn to be admitted. Until then the suggestion is pending in memory only.
	 */
	const accepting = new Map<string, InFlight<string>>();
	/** Dismissals being saved, by suggestion id. */
	const dismissing = new Map<string, InFlight<void>>();

	/** Bind a mutation to the open Inbox transcript; throws {@link StaleTranscriptError} while it is being replaced. */
	const admit = (): Admission => {
		const box = requireInbox(inbox);
		return { box, epoch: box.capture(), scope: registry.ownerScope(session) };
	};
	/** The open transcript's epoch id for a read, or undefined while it is being replaced. */
	const openEpochId = (box: TopicsInbox): number | undefined => {
		try {
			return box.capture().id;
		} catch {
			return undefined;
		}
	};
	const notInThisInbox = (suggestionId: string): TopicsError =>
		new TopicsError(
			"suggestion_not_found",
			`Suggestion ${suggestionId} belongs to an Inbox session that is no longer open.`,
		);
	/** The in-flight operation on `suggestionId` in this epoch; one of an aborted epoch is dead and ignored. */
	const inFlight = <T>(map: Map<string, InFlight<T>>, { epoch }: Admission, suggestionId: string) => {
		const running = map.get(suggestionId);
		return running?.epochId === epoch.id ? running.promise : undefined;
	};
	/** Forget `operation` on `suggestionId` unless a newer one (another epoch's) replaced it meanwhile. */
	const settleInFlight = <T>(map: Map<string, InFlight<T>>, suggestionId: string, operation: InFlight<T>) => {
		if (map.get(suggestionId) === operation) map.delete(suggestionId);
	};

	/** The suggestions of the open transcript: its journal, plus those still being recorded in epoch `epochId`. */
	const folded = (box: TopicsInbox, epochId: number | undefined) =>
		foldSuggestions(
			box.entries(),
			unsaved.filter(entry => entry.epochId === epochId).map(entry => entry.suggestion),
		);
	/** Whether `suggestion` is offered for acceptance: open, not being accepted here, and all its messages eligible. */
	const offered = (
		suggestion: FoldedSuggestion,
		eligible: ReadonlySet<string>,
		epochId: number | undefined,
	): boolean =>
		suggestion.state === "open" &&
		accepting.get(suggestion.id)?.epochId !== epochId &&
		suggestion.messageIds.every(id => eligible.has(id));

	/** Refusals of a replaced transcript, as topics reports them for `suggestionId`. */
	const translateStale = (suggestionId: string) => (error: unknown) => {
		throw error instanceof StaleTranscriptError ? notInThisInbox(suggestionId) : error;
	};

	/**
	 * Save a state change in the admitted transcript (all or nothing) and announce it to that transcript's owner
	 * scope. A replaced transcript refuses it: the suggestion is not part of the one open now.
	 */
	const commitState = async (admission: Admission, data: TopicSuggestionStateData) => {
		await admission.box
			.appendState(admission.epoch, TOPIC_SUGGESTION_STATE_TYPE, data)
			.catch(translateStale(data.id));
		emitSuggestion(data.id, data.state === "accepted" ? "suggestion-accepted" : "suggestion-dismissed", admission);
	};

	/** End a topic whose first turn was cancelled or failed (best effort: scoped strictly to its exact spawned record). */
	const endTopic = async (
		id: string,
		identity: VibeWorkerIdentity,
		admission: Admission | undefined,
		turn: Promise<unknown> | undefined,
	) => {
		await turn?.catch(() => {});
		await registry.kill(session, id, identity).catch(error =>
			logger.debug("topics: could not end a cancelled topic", {
				id,
				error: error instanceof Error ? error.message : String(error),
				parentSessionId: admission?.scope.parentSessionId ?? identity.scope.parentSessionId,
			}),
		);
	};

	/**
	 * Spawn a topic; with `seed`, the chosen messages of `seed.entries` are prepended to its first turn. The seed
	 * is built inside that turn (its failure fails the turn), under the admitted transcript's epoch: aborted, it
	 * cancels the summary request, the seed and the child's launch, whose first prompt is admitted only while the
	 * epoch is live (the child saves and sends nothing of it otherwise).
	 * A seeded topic whose transcript was replaced by the time it is spawned is ended and refused; one replaced while
	 * its start model is looked up is refused before its seed is sized or anything is spawned, and the spawn itself
	 * refuses a replaced transcript up to the moment it writes. One whose seed fits no model its child can use even at
	 * its floor is refused before it is spawned (`seed_too_large`).
	 */
	const spawnTopic = async (args: {
		title: string;
		message: string;
		name?: string;
		seed?: { admission: Admission; entries: readonly SessionEntry[]; messageIds: string[]; reason?: string };
	}): Promise<StartedTopic> => {
		const title = args.title.trim();
		if (!title) throw new Error("Topic title must not be empty.");
		const seed = args.seed;
		const signal = seed?.admission.epoch.signal;
		if (seed) {
			const start = await registry.workerStartModel(session, TOPIC_CLI);
			// A replaced transcript wins over the size of a seed copied from it.
			throwIfStale(signal);
			requireSeedRoom(session, start, topicSeedFloor(seed));
		}
		const firstTurn = Promise.withResolvers<FirstTurnOutcome>();
		if (!seed) firstTurn.resolve({ kind: "started" });
		const { id, jobId, scope, token } = await registry.spawn(session, {
			cli: TOPIC_CLI,
			name: args.name ?? title,
			prompt: args.message,
			title,
			...(seed && signal
				? {
						seed: {
							build: async () => {
								throwIfStale(signal);
								const origin = { sessionId: session.getSessionId?.() ?? "", signal };
								const built = await buildTopicSeed({
									entries: seed.entries,
									messageIds: seed.messageIds,
									reason: seed.reason,
									summarize: transcript => summarize(transcript, origin),
								});
								throwIfStale(signal);
								return built;
							},
							signal,
							firstTurn: firstTurn.resolve,
						},
					}
				: {}),
		});
		const identity: VibeWorkerIdentity = { scope, token };
		if (signal?.aborted) {
			void endTopic(id, identity, seed?.admission, session.asyncJobManager?.getJob(jobId)?.promise);
			throw new StaleTranscriptError();
		}
		return { id, identity, firstTurn: firstTurn.promise };
	};

	/**
	 * Tell the admitted transcript (a visible note), then the host (one `start-failed` change), that the seeded
	 * topic `topic` did not start (`failure`). The change is sent whether or not the note was saved (`noteWritten`):
	 * the host learns that the topic ended either way.
	 */
	const reportStartFailed = async (
		admission: Admission,
		topic: { id: string; title: string; suggestionId: string | null },
		failure: StartFailure,
	) => {
		const { code, error, tokens, limit } = failure;
		const size = { ...(tokens !== undefined ? { tokens } : {}), ...(limit !== undefined ? { limit } : {}) };
		const details: TopicStartFailedDetails = {
			topicId: topic.id,
			title: topic.title,
			suggestionId: topic.suggestionId,
			code,
			error,
			...size,
		};
		let noteWritten = false;
		let noteError: unknown;
		try {
			noteWritten = await admission.box.appendNote(admission.epoch, {
				customType: TOPIC_START_FAILED_TYPE,
				content: startFailedNote(topic, failure),
				details,
			});
		} catch (cause) {
			noteError = cause;
		}
		if (!noteWritten) {
			logger.warn("topics: the note that a topic could not start was not saved", {
				id: topic.id,
				error: noteError instanceof Error ? noteError.message : String(noteError ?? "the Inbox session changed"),
			});
		}
		const change: StartFailedChange = {
			id: topic.id,
			ownerId: admission.scope.ownerId,
			parentSessionId: admission.scope.parentSessionId,
			reason: "start-failed",
			...(topic.suggestionId ? { suggestionId: topic.suggestionId } : {}),
			code,
			...size,
			noteWritten,
		};
		for (const listener of suggestionListeners) listener(change);
	};

	/**
	 * Once `started`'s first request started (its provider answered it), run `commit` (the accepted state, the note)
	 * in the admitted transcript; a failed commit, or a cancelled first turn, ends the topic and commits nothing. A
	 * first request that did not start ends the topic, lets `topic.release` drop what still holds it (a pending
	 * accept) and is reported ({@link reportStartFailed}), so a host acting on the report finds the topic ended and
	 * the suggestion open. Rejects unless committed.
	 */
	const afterStart = async (
		admission: Admission,
		started: StartedTopic,
		topic: { title: string; suggestionId: string | null; release?: () => void },
		commit: () => Promise<void>,
	) => {
		const outcome = await started.firstTurn;
		if (outcome.kind === "start-failed") {
			logger.debug("topics: topic not linked; its first request did not start", {
				id: started.id,
				code: outcome.code,
				error: outcome.error,
			});
			await endTopic(started.id, started.identity, admission, undefined);
			topic.release?.();
			await reportStartFailed(
				admission,
				{ id: started.id, title: topic.title, suggestionId: topic.suggestionId },
				outcome,
			);
			throw new Error(`Topic ${started.id} could not start: ${outcome.error}`);
		}
		try {
			if (outcome.kind === "cancelled") throw new Error("The topic's first turn was cancelled.");
			await commit();
		} catch (error) {
			logger.debug("topics: topic not linked; its first turn was cancelled or its link failed", {
				id: started.id,
				error: error instanceof Error ? error.message : String(error),
			});
			void endTopic(started.id, started.identity, admission, undefined);
			throw error;
		}
	};

	/** The visible "Continued in topic" note, in the admitted transcript only. */
	const noteContinued = ({ box, epoch }: Admission, details: TopicContinuedDetails): Promise<boolean> =>
		box.appendNote(epoch, {
			customType: TOPIC_CONTINUED_TYPE,
			content: `Continued in topic ${details.title}`,
			details,
		});

	/**
	 * Accept `suggestion` of the admitted transcript: spawn its topic and return its id at once; the accepted
	 * state and the note follow once its first request started (its provider answered it). Until then the accept is
	 * pending in memory (a repeat joins it); if that request does not start or the first turn is cancelled, the
	 * suggestion stays open and the topic is ended.
	 * `entries` is the branch its eligibility was checked on. The pending accept is registered before anything
	 * starts and forgotten by this same owner, once the spawn failed or the topic is linked or not.
	 */
	const accept = (
		admission: Admission,
		suggestion: TopicSuggestion,
		by: string,
		entries: readonly SessionEntry[],
	): Promise<string> => {
		const topic = Promise.withResolvers<string>();
		const operation: InFlight<string> = { epochId: admission.epoch.id, promise: topic.promise };
		accepting.set(suggestion.id, operation);
		void (async () => {
			try {
				const started = await spawnTopic({
					title: suggestion.title,
					message: prompt.render(topicAcceptedTemplate, { title: suggestion.title }).trim(),
					seed: {
						admission,
						entries: [...entries],
						messageIds: suggestion.messageIds,
						reason: suggestion.reason,
					},
				}).catch(translateStale(suggestion.id));
				const topicId = started.id;
				topic.resolve(topicId);
				const release = () => settleInFlight(accepting, suggestion.id, operation);
				await afterStart(
					admission,
					started,
					{ title: suggestion.title, suggestionId: suggestion.id, release },
					async () => {
						await commitState(admission, { id: suggestion.id, state: "accepted", topicId, by, atMs: Date.now() });
						await noteContinued(admission, {
							topicId,
							title: suggestion.title,
							suggestionId: suggestion.id,
							messageIds: [...suggestion.messageIds],
						});
					},
				);
			} catch (error) {
				// The spawn failed (the caller is refused); a link that failed after it was logged by `afterStart`.
				topic.reject(error);
			} finally {
				settleInFlight(accepting, suggestion.id, operation);
			}
		})();
		return topic.promise;
	};

	return {
		list: () => registry.describe(session),
		async create({ title, message, name, seedMessageIds }) {
			if (!seedMessageIds?.length) return { id: (await spawnTopic({ title, message, name })).id };
			const admission = admit();
			const entries = admission.box.branch();
			requireEligibleMessageIds(seedMessageIds, eligibleMessageIds(entries));
			const started = await spawnTopic({
				title,
				message,
				name,
				seed: { admission, entries: [...entries], messageIds: seedMessageIds },
			});
			void afterStart(admission, started, { title: title.trim(), suggestionId: null }, async () => {
				await noteContinued(admission, {
					topicId: started.id,
					title: title.trim(),
					suggestionId: null,
					messageIds: [...seedMessageIds],
				});
			}).catch(() => {});
			return { id: started.id };
		},
		async send(id, message) {
			const outcome = await registry.send(session, { session: id, message });
			return { id: outcome.id, mode: outcome.mode };
		},
		async read(id, fromByte) {
			const topic = registry.describe(session).find(entry => entry.id === id);
			if (!topic?.sessionFile) throw new Error(`Unknown topic: ${id}`);
			return readRpcSubagentTranscript(topic.sessionFile, fromByte);
		},
		close: id => registry.close(session, id),
		reopen: id => registry.reopen(session, id),
		rename: (id, title) => registry.rename(session, id, title),
		suggestions() {
			if (!inbox) return [];
			const epochId = openEpochId(inbox);
			const eligible = eligibleMessageIds(inbox.branch());
			return [...folded(inbox, epochId).values()]
				.filter(suggestion => offered(suggestion, eligible, epochId))
				.map(suggestionSummary);
		},
		suggestionBoard() {
			if (!inbox) return { open: [], dismissed: [] };
			const epochId = openEpochId(inbox);
			const eligible = eligibleMessageIds(inbox.branch());
			const all = [...folded(inbox, epochId).values()];
			return {
				open: all.filter(suggestion => offered(suggestion, eligible, epochId)).map(suggestionSummary),
				dismissed: all
					.filter(suggestion => suggestion.state === "dismissed")
					.sort((a, b) => (b.stateOrder ?? 0) - (a.stateOrder ?? 0))
					.slice(0, BOARD_DISMISSED_TITLES)
					.map(suggestion => suggestion.title),
			};
		},
		suggest({ title, reason, messageIds }) {
			const admission = admit();
			const { box, epoch } = admission;
			const trimmedTitle = title.trim();
			const trimmedReason = reason.trim();
			if (!trimmedTitle) throw new Error("Suggestion title must not be empty.");
			if (!trimmedReason) throw new Error("Suggestion reason must not be empty.");
			const branch = box.branch();
			const index = formatMessageIndex(branch, SUGGEST_INDEX_MESSAGES);
			if (messageIds.length === 0) {
				throw new TopicsError(
					"invalid_message_ids",
					`Name the messages that belong to the topic (\`message_ids\`). Latest messages of this conversation:\n${index}`,
				);
			}
			try {
				requireEligibleMessageIds(messageIds, eligibleMessageIds(branch));
			} catch (error) {
				if (!(error instanceof TopicsError)) throw error;
				throw new TopicsError(error.code, `${error.message} Latest messages of this conversation:\n${index}`);
			}
			const suggestion: TopicSuggestion = {
				id: newSuggestionId(),
				title: trimmedTitle,
				reason: trimmedReason,
				messageIds: [...new Set(messageIds)],
				createdMs: Date.now(),
			};
			const pending = { epochId: epoch.id, suggestion };
			unsaved.push(pending);
			void box
				.appendNote(epoch, {
					customType: TOPIC_SUGGESTION_TYPE,
					content: `Suggested topic: ${suggestion.title}. ${suggestion.reason}`,
					details: suggestion,
				})
				.then(saved => {
					// From here the session journal alone says whether the suggestion exists; only a saved one is announced.
					unsaved.splice(unsaved.indexOf(pending), 1);
					if (saved) emitSuggestion(suggestion.id, "suggested", admission);
				});
			return suggestion;
		},
		async acceptSuggestion({ suggestionId, by }) {
			const admission = admit();
			const joined = inFlight(accepting, admission, suggestionId);
			if (joined) return { topicId: await joined, alreadyAccepted: true };
			const suggestion = folded(admission.box, admission.epoch.id).get(suggestionId);
			if (!suggestion) throw new TopicsError("suggestion_not_found", `Unknown suggestion: ${suggestionId}`);
			if (suggestion.state === "accepted" && suggestion.topicId) {
				return { topicId: suggestion.topicId, alreadyAccepted: true };
			}
			const entries = admission.box.branch();
			const eligible = eligibleMessageIds(entries);
			if (!suggestion.messageIds.every(id => eligible.has(id))) {
				throw new TopicsError(
					"suggestion_not_found",
					`Suggestion ${suggestionId} names messages this conversation no longer has (cleared).`,
				);
			}
			return { topicId: await accept(admission, suggestion, by, entries), alreadyAccepted: false };
		},
		async dismissSuggestion({ suggestionId, by }) {
			const admission = admit();
			const running = inFlight(dismissing, admission, suggestionId);
			if (running) {
				await running;
				return { alreadyDismissed: true };
			}
			const suggestion = folded(admission.box, admission.epoch.id).get(suggestionId);
			if (!suggestion) throw new TopicsError("suggestion_not_found", `Unknown suggestion: ${suggestionId}`);
			if (suggestion.state === "accepted" || accepting.get(suggestionId)?.epochId === admission.epoch.id) {
				throw new TopicsError("already_accepted", `Suggestion ${suggestionId} was already accepted.`);
			}
			// The journal keeps only saved states: a dismissal whose write failed left nothing, so it is retried.
			if (suggestion.state === "dismissed") return { alreadyDismissed: true };
			const operation: InFlight<void> = {
				epochId: admission.epoch.id,
				promise: commitState(admission, { id: suggestionId, state: "dismissed", by, atMs: Date.now() }),
			};
			dismissing.set(suggestionId, operation);
			try {
				await operation.promise;
				return { alreadyDismissed: false };
			} finally {
				settleInFlight(dismissing, suggestionId, operation);
			}
		},
		async organise({ by }) {
			const { box, epoch } = admit();
			if (box.turnPending(TOPIC_ORGANISE_TYPE)) {
				throw new TopicsError("organise_running", "An Organise turn is already queued or running.");
			}
			// Rendered right before dispatch; the session refuses or drops the turn once its transcript is replaced.
			return box.queueTurn(epoch, TOPIC_ORGANISE_TYPE, () => {
				const index = formatMessageIndex(box.branch(), ORGANISE_INDEX_MESSAGES);
				return {
					content: prompt.render(topicOrganiseTemplate, { index: index || "(none)" }).trim(),
					details: { by },
				};
			});
		},
		restore: restoreOptions => registry.rehydrate(session, restoreOptions),
		onChange(listener) {
			suggestionListeners.add(listener);
			const unsubscribe = registry.onChange(change => {
				if (ownedBySession(change)) listener(change);
			});
			return () => {
				suggestionListeners.delete(listener);
				unsubscribe();
			};
		},
		dispose: unroute,
	};
}

/**
 * The session's topics host factory: only for a top-level session with
 * `topics.enabled`. `inboxSession` returns the Inbox once it exists (the
 * factory runs on first use, after the session is built).
 */
export function topicsHostFactory(
	session: ToolSession,
	topLevel: boolean,
	inboxSession?: () => AgentSession,
): (() => TopicsHost) | undefined {
	if (!topLevel || !cfgTopicsEnabled.get(session.settings)) return undefined;
	return () => createTopicsHost(session, { inbox: inboxSession && sessionInbox(inboxSession()) });
}

/**
 * A top-level session's topics host: created on first use and disposed with
 * the session, its persisted topics restored once per parent session file,
 * so a session switch restores the new session's topics.
 *
 * Restores are fenced across session transitions (swap + suspend critical
 * sections) and serialized/deduped by transition epoch so concurrent callers
 * never restore a destination session while outgoing refs are still live, nor
 * re-restore an outgoing session after its scope was suspended.
 */
export class SessionTopics {
	readonly #create: () => TopicsHost;
	readonly #addDisposer: (dispose: () => void) => void;
	#host: TopicsHost | undefined;
	/** Parent session file whose persisted topics were last restored (`undefined` = never). */
	#restoredFor: string | null | undefined;
	/** Monotonic epoch bumped on every transition fence, reset, or dispose to invalidate in-flight restores. */
	#epoch = 0;
	#disposed = false;
	#transitionDepth = 0;
	#transitionSettled: Promise<void> | undefined;
	#resolveTransition: (() => void) | undefined;
	#restoring: { epoch: number; sessionFile: string | null; promise: Promise<number> } | undefined;

	constructor(create: () => TopicsHost, addDisposer: (dispose: () => void) => void) {
		this.#create = create;
		this.#addDisposer = addDisposer;
	}

	/**
	 * Fence topics restoration across a session transition's swap + suspend critical section.
	 * Invalidates any in-flight restore immediately and holds new {@link host} calls until released.
	 */
	beginTransition(): Disposable {
		this.#epoch += 1;
		this.#restoredFor = undefined;
		if (this.#transitionDepth++ === 0) {
			const settled = Promise.withResolvers<void>();
			this.#transitionSettled = settled.promise;
			this.#resolveTransition = settled.resolve;
		}
		let released = false;
		return {
			[Symbol.dispose]: () => {
				if (released) return;
				released = true;
				if (--this.#transitionDepth === 0) {
					const resolve = this.#resolveTransition;
					this.#transitionSettled = undefined;
					this.#resolveTransition = undefined;
					resolve?.();
				}
			},
		};
	}

	/** Forget the last restored parent session so the next {@link host} call rehydrates from disk. */
	resetRestored(): void {
		this.#epoch += 1;
		this.#restoredFor = undefined;
	}

	/** Permanently stop restoration once the owning session begins disposal. */
	dispose(): void {
		this.#disposed = true;
		this.#epoch += 1;
		this.#restoredFor = undefined;
		const resolve = this.#resolveTransition;
		this.#transitionSettled = undefined;
		this.#resolveTransition = undefined;
		resolve?.();
	}

	#ensureHost(): TopicsHost {
		if (!this.#host) {
			const host = this.#create();
			this.#host = host;
			this.#addDisposer(() => host.dispose());
		}
		return this.#host;
	}

	/** The host, with the topics of the active session file restored (or `undefined` once disposed). */
	async host(sessionFileOrGetter: string | null | (() => string | null)): Promise<TopicsHost | undefined> {
		const readSessionFile =
			typeof sessionFileOrGetter === "function" ? sessionFileOrGetter : () => sessionFileOrGetter;
		while (true) {
			if (this.#disposed) return undefined;
			if (this.#transitionSettled) {
				await this.#transitionSettled;
				continue;
			}
			const host = this.#ensureHost();
			const sessionFile = readSessionFile();
			const epoch = this.#epoch;
			if (this.#restoredFor === sessionFile) {
				return host;
			}
			if (this.#restoring) {
				const inFlight = this.#restoring;
				if (inFlight.epoch === epoch && inFlight.sessionFile === sessionFile) {
					await inFlight.promise;
				} else {
					await inFlight.promise.catch(() => {});
				}
				continue;
			}
			const restorePromise = host.restore({ isStale: () => this.#disposed || this.#epoch !== epoch });
			const entry = { epoch, sessionFile, promise: restorePromise };
			this.#restoring = entry;
			try {
				await restorePromise;
				if (this.#disposed) return undefined;
				if (this.#epoch === epoch && !this.#transitionSettled && readSessionFile() === sessionFile) {
					this.#restoredFor = sessionFile;
					return host;
				}
			} finally {
				if (this.#restoring === entry) {
					this.#restoring = undefined;
				}
			}
		}
	}
}
