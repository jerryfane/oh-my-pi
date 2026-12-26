/**
 * Lossless pre-compaction session archiving.
 *
 * Long-running sessions that compact many times can grow past hundreds of MB
 * even though the model only reads from the latest compaction onward. When a
 * compacted file exceeds {@link DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES}, this
 * module splits the pre-compaction prefix into an immutable, standalone JSONL
 * file under `<session-artifacts-dir>/archive/part-NNNN.jsonl` without deleting
 * any entry, and re-chains the small active tail plus carried-over metadata
 * (model, thinking level, mode, pins, TTSR, context notes, committed head) so
 * resume, spend totals, compaction count, and stitched full-history reads all
 * stay exact.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { isEexist, isEnoent, logger, pathIsWithin } from "@oh-my-pi/pi-utils";
import { isTaskToolDetails } from "../task/task-details";
import { type AiuCall, callAiu } from "./aiu-billing";
import { CONTEXT_NOTES_ENTRY_TYPE } from "./context-notes";
import { SESSION_ACTIVATION_CUSTOM_TYPE } from "./exit-diagnostics";
import {
	type ArchivedSessionReparentLink,
	type ArchivedSessionSegment,
	COMMITTED_HEAD_CUSTOM_TYPE,
	type CompactionEntry,
	type CustomEntry,
	type ModelChangeEntry,
	SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE,
	type SessionEntry,
	TAN_FORK_BOUNDARY_CUSTOM_TYPE,
	type UsageStatistics,
} from "./session-entries";
import { sessionPublishTarget } from "./session-storage";

/** Default active file size above which pre-compaction history is split into an immutable archive part (32 MiB). */
export const DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES = 32 * 1024 * 1024;
/** Environment override for {@link DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES}. Set to `0` to disable automatic archiving. */
export const SESSION_ARCHIVE_THRESHOLD_ENV = "OMP_SESSION_ARCHIVE_THRESHOLD_BYTES";

const ARCHIVE_PART_RE = /^part-(\d+)\.jsonl$/;
const JSONL_EXT_LEN = ".jsonl".length;

export function resolveSessionArchiveThresholdBytes(): number {
	const raw = process.env[SESSION_ARCHIVE_THRESHOLD_ENV];
	if (raw === undefined || raw.trim() === "") return DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES;
	const parsed = Number(raw);
	if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES;
	return Math.trunc(parsed);
}

/** Artifacts directory for `sessionFile`, following a symlinked transcript to its real path. */
export function sessionArtifactsDirForArchive(sessionFile: string | undefined): string | null {
	if (!sessionFile) return null;
	const target = sessionPublishTarget(sessionFile);
	if (!target.endsWith(".jsonl")) return null;
	return target.slice(0, -JSONL_EXT_LEN);
}

/** Directory holding immutable archived parts for `sessionFile` (`<artifactsDir>/archive`). */
export function sessionArchiveDir(sessionFile: string | undefined): string | null {
	const artifactsDir = sessionArtifactsDirForArchive(sessionFile);
	return artifactsDir ? path.join(artifactsDir, "archive") : null;
}

/** Resolve one archived segment's relative path against `sessionFile`'s artifacts directory, rejecting escapes. */
export function resolveArchivedSegmentPath(
	sessionFile: string | undefined,
	segment: Pick<ArchivedSessionSegment, "file">,
): string | null {
	const artifactsDir = sessionArtifactsDirForArchive(sessionFile);
	if (!artifactsDir || !segment.file || path.isAbsolute(segment.file)) return null;
	const resolved = path.resolve(artifactsDir, segment.file);
	if (!pathIsWithin(artifactsDir, resolved)) return null;
	return resolved;
}

/** Relative archive path inside `<artifactsDir>` for 1-based `part` (`archive/part-0001.jsonl`). */
export function archiveSegmentRelativeFile(part: number): string {
	return `archive/part-${String(part).padStart(4, "0")}.jsonl`;
}

/** Allocate the next unused 1-based part number, considering both header metadata and files already on disk. */
export async function nextArchivePartNumber(
	archiveDir: string,
	existingSegments: readonly ArchivedSessionSegment[] | undefined,
): Promise<number> {
	let maxPart = 0;
	if (existingSegments) {
		for (const seg of existingSegments) {
			if (Number.isInteger(seg.part) && seg.part > maxPart) maxPart = seg.part;
		}
	}
	try {
		for (const name of await fsp.readdir(archiveDir)) {
			const match = ARCHIVE_PART_RE.exec(name);
			if (!match) continue;
			const num = Number.parseInt(match[1], 10);
			if (Number.isInteger(num) && num > maxPart) maxPart = num;
		}
	} catch (err) {
		if (!isEnoent(err)) throw err;
	}
	return maxPart + 1;
}

/**
 * Publish `tempPath` to `finalPath` without ever overwriting an existing archive file.
 * Uses `link(2)` + `unlink(2)` (atomic EEXIST protection) with `COPYFILE_EXCL` fallback.
 */
export async function publishArchiveFileExclusively(tempPath: string, finalPath: string): Promise<void> {
	try {
		await fsp.link(tempPath, finalPath);
	} catch (err) {
		if (isEexist(err)) throw err;
		await fsp.copyFile(tempPath, finalPath, fs.constants.COPYFILE_EXCL);
	}
	try {
		await fsp.unlink(tempPath);
	} catch (err) {
		if (!isEnoent(err)) {
			logger.debug("Archive segment published but temporary staging file could not be unlinked", {
				tempPath,
				finalPath,
			});
		}
	}
}

export function emptyArchiveUsage(): UsageStatistics {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		orchestrationInput: 0,
		orchestrationOutput: 0,
		orchestrationCacheRead: 0,
		premiumRequests: 0,
		cost: 0,
		subagentCost: 0,
		aiuNano: 0,
		aiuUnknownCalls: 0,
	};
}

export function addUsageStatistics(target: UsageStatistics, delta: UsageStatistics | undefined): void {
	if (!delta) return;
	target.input += delta.input;
	target.output += delta.output;
	target.cacheRead += delta.cacheRead;
	target.cacheWrite += delta.cacheWrite;
	target.totalTokens += delta.totalTokens;
	target.orchestrationInput += delta.orchestrationInput;
	target.orchestrationOutput += delta.orchestrationOutput;
	target.orchestrationCacheRead += delta.orchestrationCacheRead;
	target.premiumRequests += delta.premiumRequests;
	target.cost += delta.cost;
	target.subagentCost += delta.subagentCost;
	target.aiuNano += delta.aiuNano;
	target.aiuUnknownCalls += delta.aiuUnknownCalls;
}

export function sumArchivedUsage(segments: readonly ArchivedSessionSegment[] | undefined): UsageStatistics {
	const total = emptyArchiveUsage();
	if (!segments) return total;
	for (const seg of segments) addUsageStatistics(total, seg.usage);
	return total;
}

export function sumArchivedCompactions(segments: readonly ArchivedSessionSegment[] | undefined): number {
	if (!segments) return 0;
	let total = 0;
	for (const seg of segments) total += seg.compactionCount ?? 0;
	return total;
}

/** Extract all archived segment metadata records carried in `entries` (sorted by part number). */
export function extractArchivedSegments(entries: readonly SessionEntry[]): ArchivedSessionSegment[] {
	const segments: ArchivedSessionSegment[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE) continue;
		const data = entry.data as Partial<ArchivedSessionSegment> | undefined;
		if (
			data &&
			typeof data === "object" &&
			typeof data.file === "string" &&
			typeof data.part === "number" &&
			typeof data.entryCount === "number" &&
			typeof data.compactionEntryId === "string" &&
			typeof data.archivedAt === "string" &&
			typeof data.bytes === "number"
		) {
			segments.push(data as ArchivedSessionSegment);
		}
	}
	return segments.sort((a, b) => a.part - b.part);
}

/** Build the custom entry that records `segment` in the active journal without bloating the session header. */
export function createArchiveSegmentEntry(
	segment: ArchivedSessionSegment,
	parentId: string | null,
): CustomEntry<ArchivedSessionSegment> {
	return {
		type: "custom",
		customType: SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE,
		id: `arch-seg-${String(segment.part).padStart(4, "0")}-${segment.compactionEntryId.slice(0, 8)}`,
		parentId,
		timestamp: segment.archivedAt,
		data: segment,
	};
}

function taskUsageFromDetails(details: unknown): Usage | undefined {
	if (!isTaskToolDetails(details)) return undefined;
	const maybeUsage = (details as unknown as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

function computeEntriesUsage(entries: readonly SessionEntry[]): UsageStatistics {
	const total = emptyArchiveUsage();
	for (const entry of entries) {
		let usage: Usage | undefined;
		if (entry.type === "model_usage") {
			usage = entry.usage;
		} else if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				usage = entry.message.usage;
			} else if (entry.message.role === "toolResult" && entry.message.toolName === "task") {
				usage = taskUsageFromDetails(entry.message.details);
			}
		}
		if (usage) {
			total.input += usage.input;
			total.output += usage.output;
			total.cacheRead += usage.cacheRead;
			total.cacheWrite += usage.cacheWrite;
			total.totalTokens += usage.totalTokens;
			total.orchestrationInput += usage.orchestration?.input ?? 0;
			total.orchestrationOutput += usage.orchestration?.output ?? 0;
			total.orchestrationCacheRead += usage.orchestration?.cacheRead ?? 0;
			total.premiumRequests += usage.premiumRequests ?? 0;
			total.cost += usage.cost.total;
			if (entry.type === "message" && entry.message.role === "toolResult") {
				total.subagentCost += usage.cost.total;
			}
		}
		const call: AiuCall | undefined =
			entry.type === "model_usage"
				? entry
				: entry.type === "message" && entry.message.role === "assistant"
					? entry.message
					: undefined;
		const aiu = call ? callAiu(call) : undefined;
		if (aiu === "unknown") total.aiuUnknownCalls++;
		else if (aiu !== undefined) total.aiuNano += aiu;
	}
	return total;
}

function isSubstantiveConversationEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "compaction" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary"
	);
}

export interface PreCompactionArchivePlan {
	/** Entries to copy verbatim into the immutable archive segment file. */
	archivedEntries: readonly SessionEntry[];
	/** Replacement entries for the compact active session file (carried metadata + active tail). */
	activeEntries: SessionEntry[];
	/** Compaction entry id at which the split was anchored. */
	compactionEntryId: string;
	/** Number of compaction entries on the active branch moved into the archive segment. */
	archivedCompactionCount: number;
	/** Cumulative usage statistics of `archivedEntries`. */
	archivedUsage: UsageStatistics;
	/** Original `parentId` values of active-tail entries that were re-parented across the split. */
	reparentedLinks: ArchivedSessionReparentLink[];
}

/**
 * Plan a lossless split of `entries` before the active branch's latest compaction keep boundary.
 * Returns `null` when there is no valid compaction boundary or no substantive history before it.
 */
export function planPreCompactionArchive(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): PreCompactionArchivePlan | null {
	const compactionAt = branch.findLastIndex(entry => entry.type === "compaction");
	if (compactionAt < 0) return null;
	const compaction = branch[compactionAt] as CompactionEntry;
	const keptAt = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	if (keptAt < 0) return null;

	const contextStart = Math.min(keptAt, compactionAt);
	const tailIds = new Set<string>();
	for (let i = contextStart; i < branch.length; i++) tailIds.add(branch[i].id);

	const splitIndex = entries.findIndex(entry => tailIds.has(entry.id));
	if (splitIndex <= 0) return null;

	const archivedEntries = entries.slice(0, splitIndex);
	if (!archivedEntries.some(isSubstantiveConversationEntry)) return null;

	const branchPrefix = branch.slice(0, contextStart);
	const activeTail = entries.slice(splitIndex);

	// Select tiny metadata entries from the pre-compaction branch prefix so resumed
	// model/thinking/mode/pin/TTSR/notes/head state stays identical to the unsplit session.
	const keepMetadataIds = new Set<string>();
	let latestSessionInit: SessionEntry | undefined;
	const latestModelByRole = new Map<string, ModelChangeEntry>();
	const latestNonFallbackModelByRole = new Map<string, ModelChangeEntry>();
	let latestNonFallbackThinking: SessionEntry | undefined;
	let latestServiceTier: SessionEntry | undefined;
	let latestModelPreset: SessionEntry | undefined;
	let latestMode: SessionEntry | undefined;
	const latestCredentialPinByProvider = new Map<string, SessionEntry>();
	let latestTitleChange: SessionEntry | undefined;
	let latestContextNotes: SessionEntry | undefined;
	let latestCommittedHead: SessionEntry | undefined;
	let latestTanBoundary: SessionEntry | undefined;
	let latestActivation: SessionEntry | undefined;
	let inferredDefaultModel: { model: string; timestamp: string } | undefined;
	let hasExplicitDefaultModel = false;
	let archivedCompactionCount = 0;

	let previousBranchEntry: SessionEntry | undefined;
	for (const entry of branchPrefix) {
		switch (entry.type) {
			case "session_init":
				latestSessionInit = entry;
				break;
			case "model_change": {
				const role = entry.role ?? "default";
				latestModelByRole.set(role, entry);
				if (entry.resolvedModelIsFallback !== true) latestNonFallbackModelByRole.set(role, entry);
				if (role === "default" && entry.model) hasExplicitDefaultModel = true;
				break;
			}
			case "thinking_level_change": {
				const fromFallback =
					previousBranchEntry?.type === "model_change" && previousBranchEntry.resolvedModelIsFallback === true;
				if (!fromFallback) latestNonFallbackThinking = entry;
				break;
			}
			case "service_tier_change":
				latestServiceTier = entry;
				break;
			case "model_preset":
				latestModelPreset = entry;
				break;
			case "mode_change":
				latestMode = entry;
				break;
			case "credential_pin":
				latestCredentialPinByProvider.set(entry.provider, entry);
				break;
			case "ttsr_injection":
				keepMetadataIds.add(entry.id);
				break;
			case "title_change":
				latestTitleChange = entry;
				break;
			case "compaction":
				archivedCompactionCount++;
				break;
			case "custom":
				if (entry.customType === SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE) keepMetadataIds.add(entry.id);
				else if (entry.customType === CONTEXT_NOTES_ENTRY_TYPE) latestContextNotes = entry;
				else if (entry.customType === COMMITTED_HEAD_CUSTOM_TYPE) latestCommittedHead = entry;
				else if (entry.customType === TAN_FORK_BOUNDARY_CUSTOM_TYPE) latestTanBoundary = entry;
				else if (entry.customType === SESSION_ACTIVATION_CUSTOM_TYPE) latestActivation = entry;
				break;
			case "message":
				if (
					!hasExplicitDefaultModel &&
					entry.message.role === "assistant" &&
					entry.message.model !== "<synthetic>" &&
					entry.message.provider &&
					entry.message.model
				) {
					inferredDefaultModel = {
						model: `${entry.message.provider}/${entry.message.model}`,
						timestamp: entry.timestamp,
					};
				}
				break;
		}
		previousBranchEntry = entry;
	}

	for (const candidate of [
		latestSessionInit,
		...latestNonFallbackModelByRole.values(),
		...latestModelByRole.values(),
		latestNonFallbackThinking,
		latestServiceTier,
		latestModelPreset,
		latestMode,
		...latestCredentialPinByProvider.values(),
		latestTitleChange,
		latestContextNotes,
		latestCommittedHead,
		latestTanBoundary,
		latestActivation,
	]) {
		if (candidate) keepMetadataIds.add(candidate.id);
	}

	// Preserve original order of carried branch metadata and re-chain into an unbroken prefix.
	// Emit fallback `model_change` entries after non-fallback metadata so removing intermediate
	// conversation turns never places a fallback hop immediately before a saved `thinking_level_change`.
	const nonFallbackCarried: SessionEntry[] = [];
	const fallbackModelCarried: SessionEntry[] = [];
	for (const entry of branchPrefix) {
		if (!keepMetadataIds.has(entry.id)) continue;
		if (entry.type === "model_change" && entry.resolvedModelIsFallback === true) {
			fallbackModelCarried.push(entry);
		} else {
			nonFallbackCarried.push(entry);
		}
	}
	const carriedBranch: SessionEntry[] = [];
	let prevId: string | null = null;
	for (const entry of [...nonFallbackCarried, ...fallbackModelCarried]) {
		const cloned: SessionEntry = { ...entry, parentId: prevId };
		delete cloned.activeLeafId;
		carriedBranch.push(cloned);
		prevId = cloned.id;
	}

	// Filter prior archive-segment marker entries out of `archivedEntries` so each part holds only actual history.
	const archivedHistory = archivedEntries.filter(
		entry => !(entry.type === "custom" && entry.customType === SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE),
	);
	if (!archivedHistory.some(isSubstantiveConversationEntry)) return null;

	// Legacy sessions without explicit `model_change` relied on assistant message inference;
	// preserve that inferred default model when activeTail doesn't set one.
	const tailHasExplicitDefault = activeTail.some(
		e => e.type === "model_change" && (e.role ?? "default") === "default" && Boolean(e.model),
	);
	if (!hasExplicitDefaultModel && inferredDefaultModel && !tailHasExplicitDefault) {
		const synthId = `arch-model-${compaction.id.slice(0, 8)}`;
		const synth: ModelChangeEntry = {
			type: "model_change",
			id: synthId,
			parentId: prevId,
			timestamp: inferredDefaultModel.timestamp,
			model: inferredDefaultModel.model,
			role: "default",
		};
		carriedBranch.push(synth);
		prevId = synth.id;
	}

	// Preserve the latest `sampling_change` if none exists in activeTail (SessionManager scans `#entries`).
	const tailHasSampling = activeTail.some(e => e.type === "sampling_change");
	let carriedSampling: SessionEntry | undefined;
	if (!tailHasSampling) {
		const latestSampling = archivedEntries.findLast(e => e.type === "sampling_change");
		if (latestSampling) {
			carriedSampling = { ...latestSampling, parentId: prevId, activeLeafId: prevId };
		}
	}

	// Re-parent any active-tail entry whose parentId was before `splitIndex` onto the end of
	// `carriedBranch` (`prevId`) so every carried metadata entry sits on the active branch,
	// while recording the original link for lossless stitched reconstruction.
	const activeTailIds = new Set<string>(activeTail.map(e => e.id));
	const reparentedLinks: ArchivedSessionReparentLink[] = [];
	const adjustedTail: SessionEntry[] = activeTail.map(entry => {
		if (entry.parentId !== null && !activeTailIds.has(entry.parentId)) {
			reparentedLinks.push({ entryId: entry.id, originalParentId: entry.parentId });
			return { ...entry, parentId: prevId };
		}
		return entry;
	});

	const activeEntries: SessionEntry[] = [...carriedBranch];
	if (carriedSampling) activeEntries.push(carriedSampling);
	activeEntries.push(...adjustedTail);

	return {
		archivedEntries: archivedHistory,
		activeEntries,
		compactionEntryId: compaction.id,
		archivedCompactionCount,
		archivedUsage: computeEntriesUsage(archivedHistory),
		reparentedLinks,
	};
}

/** Fast check whether `entries` + `branch` has any substantive pre-compaction history eligible to archive. */
export function hasArchivablePreCompactionHistory(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): boolean {
	const compactionAt = branch.findLastIndex(entry => entry.type === "compaction");
	if (compactionAt < 0) return false;
	const compaction = branch[compactionAt] as CompactionEntry;
	const keptAt = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	if (keptAt < 0) return false;
	const contextStart = Math.min(keptAt, compactionAt);
	const tailIds = new Set<string>();
	for (let i = contextStart; i < branch.length; i++) tailIds.add(branch[i].id);
	const splitIndex = entries.findIndex(entry => tailIds.has(entry.id));
	if (splitIndex <= 0) return false;
	for (let i = 0; i < splitIndex; i++) {
		if (isSubstantiveConversationEntry(entries[i])) return true;
	}
	return false;
}
