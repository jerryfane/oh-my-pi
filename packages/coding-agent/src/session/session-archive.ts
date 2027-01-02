/**
 * Lossless pre-compaction session archiving.
 *
 * Long-running sessions that compact many times can grow past hundreds of MB
 * even though the model only reads from the latest compaction onward. When a
 * compacted file exceeds {@link DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES}, this
 * module splits the pre-compaction prefix into an immutable, standalone JSONL
 * file under `<session-artifacts-dir>/archive/part-NNNN.jsonl` without deleting
 * any entry, and re-chains the small active tail plus carried-over branch state
 * (model, thinking level, mode, pins, TTSR, todo snapshot, custom extension
 * state/event logs, and any ancestors still needed by surviving sibling
 * branches) so resume, spend totals, compaction count, and stitched
 * full-history reads all stay exact.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import type { Usage } from "@oh-my-pi/pi-ai";
import { isEexist, isEnoent, logger, pathIsWithin } from "@oh-my-pi/pi-utils";
import { MEMORY_RECALL_ENTRY_TYPE } from "../memory-backend/recall-entry";
import { isTaskToolDetails } from "../task/task-details";
import { TASK_STEPS_ENTRY } from "../task/steps";
import { TODO_HUD_STATE_CUSTOM_TYPE, USER_TODO_EDIT_CUSTOM_TYPE } from "../tools/todo";
import { VIBE_LIFECYCLE_CUSTOM_TYPE } from "../vibe/lifecycle";
import { type AiuCall, callAiu } from "./aiu-billing";
import { ARCHIVE_DIR } from "./artifacts-dir-entries";
import { readColdTransiently } from "./cold-store";
import { CONTEXT_NOTES_ENTRY_TYPE } from "./context-notes";
import {
	SESSION_ACTIVATION_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "./exit-diagnostics";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "./provider-refusal";
import {
	type ArchivedSessionReparentLink,
	type ArchivedSessionSegment,
	COMMITTED_HEAD_CUSTOM_TYPE,
	type CompactionEntry,
	type CustomEntry,
	type ModelChangeEntry,
	SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE,
	type SessionEntry,
	type UsageStatistics,
} from "./session-entries";
import { sessionPublishTarget } from "./session-storage";
import { SHAKE_DELTA_TYPE } from "./shake-delta";
import { LIVE_TRANSCRIPT_ENTRY_TYPE } from "./transcript/messages";
import { JOB_RESULT_CUSTOM_TYPE } from "./transcript/tool-execution";

/** Default active file size above which pre-compaction history is split into an immutable archive part (32 MiB). */
export const DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES = 32 * 1024 * 1024;
/** Environment override for {@link DEFAULT_SESSION_ARCHIVE_THRESHOLD_BYTES}. Set to `0` to disable automatic archiving. */
export const SESSION_ARCHIVE_THRESHOLD_ENV = "OMP_SESSION_ARCHIVE_THRESHOLD_BYTES";

const ARCHIVE_PART_RE = /^part-(\d+)\.jsonl(?:\.zst)?$/;
const JSONL_EXT_LEN = ".jsonl".length;
export const COMPRESSED_ARCHIVE_SUFFIX = ".jsonl.zst";

/** Whether `filePath` refers to a seekable-zstd compressed archive part. */
export function isCompressedArchivePath(filePath: string): boolean {
	return filePath.endsWith(COMPRESSED_ARCHIVE_SUFFIX);
}

/**
 * Candidate relative paths for an archive segment, always preferring the plain
 * `.jsonl` file when both `.jsonl` and `.jsonl.zst` exist on disk.
 */
export function archiveSegmentRelativeCandidates(relFile: string): string[] {
	if (relFile.endsWith(COMPRESSED_ARCHIVE_SUFFIX)) {
		return [relFile.slice(0, -".zst".length), relFile];
	}
	if (relFile.endsWith(".jsonl")) {
		return [relFile, `${relFile}.zst`];
	}
	return [relFile];
}

/** Custom entry types whose latest record supersedes earlier records (snapshot-only). */
const SNAPSHOT_ONLY_CUSTOM_TYPES = new Set<string>([
	CONTEXT_NOTES_ENTRY_TYPE,
	COMMITTED_HEAD_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
	TODO_HUD_STATE_CUSTOM_TYPE,
	SESSION_ACTIVATION_CUSTOM_TYPE,
]);

/**
 * Per-turn / per-call diagnostic custom entries that belong only to pre-compaction
 * turns and must be archived out rather than carried forward into the active file.
 */
const ARCHIVABLE_EPHEMERAL_CUSTOM_TYPES = new Set<string>([
	SHAKE_DELTA_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
	SESSION_EXIT_CUSTOM_TYPE,
	JOB_RESULT_CUSTOM_TYPE,
	PROVIDER_REFUSAL_CUSTOM_TYPE,
	LIVE_TRANSCRIPT_ENTRY_TYPE,
	MEMORY_RECALL_ENTRY_TYPE,
	"subagent_reactivation",
]);

/**
 * Custom entry types read via whole-journal (`entries`) scans rather than active-branch
 * walks, so off-branch records of these types are carried as off-branch siblings.
 */
const WHOLE_JOURNAL_CUSTOM_TYPES = new Set<string>([
	SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE,
	VIBE_LIFECYCLE_CUSTOM_TYPE,
	TASK_STEPS_ENTRY,
]);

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
	return artifactsDir ? path.join(artifactsDir, ARCHIVE_DIR) : null;
}

function resolveRelativeArchiveFile(sessionFile: string | undefined, relFile: string): string | null {
	const artifactsDir = sessionArtifactsDirForArchive(sessionFile);
	if (!artifactsDir || !relFile || path.isAbsolute(relFile)) return null;
	const resolved = path.resolve(artifactsDir, relFile);
	if (!pathIsWithin(artifactsDir, resolved)) return null;
	return resolved;
}

function resolveExistingRelativeArchiveFile(sessionFile: string | undefined, relFile: string): string | null {
	for (const candidate of archiveSegmentRelativeCandidates(relFile)) {
		const resolved = resolveRelativeArchiveFile(sessionFile, candidate);
		if (resolved && fs.existsSync(resolved)) return resolved;
	}
	return null;
}

/**
 * Resolve one archived segment's path against `sessionFile`'s artifacts directory,
 * falling back to `fallbackSessionFile` (e.g. `header.parentSession`) and then
 * `segment.sourceSessionFile` when a branch/fork (`/btw`, `/tan`) copied the
 * segment reference without duplicating the parent's artifacts directory.
 *
 * Accepts both plain `.jsonl` and seekable `.jsonl.zst` archive parts regardless
 * of which extension `segment.file` records, always preferring plain `.jsonl`
 * when both exist simultaneously on disk.
 */
export function resolveArchivedSegmentPath(
	sessionFile: string | undefined,
	segment: Pick<ArchivedSessionSegment, "file" | "sourceSessionFile">,
	fallbackSessionFile?: string,
): string | null {
	const localExisting = resolveExistingRelativeArchiveFile(sessionFile, segment.file);
	if (localExisting) return localExisting;
	if (fallbackSessionFile) {
		const parentFallback = resolveExistingRelativeArchiveFile(fallbackSessionFile, segment.file);
		if (parentFallback) return parentFallback;
	}
	if (segment.sourceSessionFile) {
		const fallback = resolveExistingRelativeArchiveFile(segment.sourceSessionFile, segment.file);
		if (fallback) return fallback;
	}
	return resolveRelativeArchiveFile(sessionFile, segment.file);
}

/**
 * Update `sourceSessionFile` on `session-archive-segment` entries in `entries` using `remap`.
 * Returns `true` if any segment entry was updated.
 */
export function remapArchivedSegmentSources(
	entries: SessionEntry[],
	remap: (segment: ArchivedSessionSegment) => string | undefined,
): boolean {
	let changed = false;
	for (let i = 0; i < entries.length; i++) {
		const entry = entries[i];
		const segment = parseArchivedSegmentEntry(entry);
		if (!segment) continue;
		const nextSource = remap(segment);
		if (nextSource === segment.sourceSessionFile) continue;
		entries[i] = {
			...(entry as CustomEntry<ArchivedSessionSegment>),
			data: {
				...segment,
				sourceSessionFile: nextSource,
			},
		};
		changed = true;
	}
	return changed;
}

/**
 * Refresh `sourceSessionFile` on copied `session-archive-segment` entries to point at
 * `sourceSessionFile` when that file holds the archive part (or when no source was set),
 * so child branches/forks with `copyArtifacts: false` keep resolving moved parents.
 */
export function refreshArchivedSegmentSources(entries: SessionEntry[], sourceSessionFile: string | undefined): boolean {
	if (!sourceSessionFile) return false;
	return remapArchivedSegmentSources(entries, segment => {
		if (resolveExistingRelativeArchiveFile(sourceSessionFile, segment.file)) return sourceSessionFile;
		return segment.sourceSessionFile ?? sourceSessionFile;
	});
}

/** Relative archive path inside `<artifactsDir>` for 1-based `part` (`archive/part-0001.jsonl`). */
export function archiveSegmentRelativeFile(part: number): string {
	return `${ARCHIVE_DIR}/part-${String(part).padStart(4, "0")}.jsonl`;
}

/** Allocate the next unused 1-based part number, considering both segment records and files already on disk. */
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

export function emptyUsageStatistics(): UsageStatistics {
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

/** Extract an embedded `usage` object from any record (task details or individual task result items). */
export function usageFieldFrom(value: unknown): Usage | undefined {
	if (value === null || typeof value !== "object") return undefined;
	const maybeUsage = (value as Record<string, unknown>).usage;
	return maybeUsage !== null && typeof maybeUsage === "object" ? (maybeUsage as Usage) : undefined;
}

export function entryUsage(entry: SessionEntry): Usage | undefined {
	if (entry.type === "model_usage") return entry.usage;
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (message.role === "assistant") return message.usage;
	if (message.role === "toolResult" && message.toolName === "task" && isTaskToolDetails(message.details)) {
		return usageFieldFrom(message.details);
	}
	return undefined;
}

/** Accumulate one journal entry's token, cost, subagent-cost, and AI-credit accounting into `target`. */
export function accumulateEntryUsage(target: UsageStatistics, entry: SessionEntry): void {
	const usage = entryUsage(entry);
	if (usage) {
		target.input += usage.input;
		target.output += usage.output;
		target.cacheRead += usage.cacheRead;
		target.cacheWrite += usage.cacheWrite;
		target.totalTokens += usage.totalTokens;
		target.orchestrationInput += usage.orchestration?.input ?? 0;
		target.orchestrationOutput += usage.orchestration?.output ?? 0;
		target.orchestrationCacheRead += usage.orchestration?.cacheRead ?? 0;
		target.premiumRequests += usage.premiumRequests ?? 0;
		target.cost += usage.cost.total;
		if (entry.type === "message" && entry.message.role === "toolResult") {
			target.subagentCost += usage.cost.total;
		}
	}
	const call: AiuCall | undefined =
		entry.type === "model_usage"
			? entry
			: entry.type === "message" && entry.message.role === "assistant"
				? entry.message
				: undefined;
	const aiu = call ? callAiu(call) : undefined;
	if (aiu === "unknown") target.aiuUnknownCalls++;
	else if (aiu !== undefined) target.aiuNano += aiu;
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

/** Parse one `session-archive-segment` custom entry, or `undefined` if `entry` is not a valid segment record. */
export function parseArchivedSegmentEntry(entry: SessionEntry): ArchivedSessionSegment | undefined {
	if (entry.type !== "custom" || entry.customType !== SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE) return undefined;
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
		return data as ArchivedSessionSegment;
	}
	return undefined;
}

/** Extract all archived segment metadata records carried in `entries` (sorted by part number). */
export function extractArchivedSegments(entries: readonly SessionEntry[]): ArchivedSessionSegment[] {
	const segments: ArchivedSessionSegment[] = [];
	for (const entry of entries) {
		const segment = parseArchivedSegmentEntry(entry);
		if (segment) segments.push(segment);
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

/**
 * Zero billing attribution (cost, subagentCost, premiumRequests, AI credits) on an
 * archived segment entry's usage snapshot while keeping token totals intact.
 */
export function resetArchivedSegmentBilling(entry: SessionEntry): void {
	const data = parseArchivedSegmentEntry(entry);
	if (!data?.usage) return;
	(entry as CustomEntry<ArchivedSessionSegment>).data = {
		...data,
		usage: {
			...data.usage,
			cost: 0,
			subagentCost: 0,
			premiumRequests: 0,
			aiuNano: 0,
			aiuUnknownCalls: 0,
		},
	};
}

function isSubstantiveConversationEntry(entry: SessionEntry): boolean {
	return (
		entry.type === "message" ||
		entry.type === "compaction" ||
		entry.type === "custom_message" ||
		entry.type === "branch_summary"
	);
}

function isCanonicalTodoToolResult(entry: SessionEntry): boolean {
	if (entry.type !== "message") return false;
	const message = entry.message as {
		role?: string;
		toolName?: string;
		isError?: boolean;
		details?: { op?: unknown; phases?: unknown };
	};
	if (message.role !== "toolResult" || message.toolName !== "todo" || message.isError) return false;
	return readColdTransiently(() => message.details?.op !== "view" && Array.isArray(message.details?.phases));
}

export interface BranchCompactionBoundary {
	compaction: CompactionEntry;
	compactionAt: number;
	keptAt: number;
	/** Start index in `branch` of the live post-compaction context window (`min(keptAt, compactionAt)`). */
	contextStart: number;
}

/**
 * Locate the active branch's latest valid compaction keep boundary, or `null` when
 * the branch has no compaction or its `firstKeptEntryId` is not on the branch.
 * Shared by cold-stowing and pre-compaction archiving so both use the exact same cut.
 */
export function findBranchCompactionBoundary(branch: readonly SessionEntry[]): BranchCompactionBoundary | null {
	const compactionAt = branch.findLastIndex(entry => entry.type === "compaction");
	if (compactionAt < 0) return null;
	const compaction = branch[compactionAt] as CompactionEntry;
	const keptAt = branch.findIndex(entry => entry.id === compaction.firstKeptEntryId);
	if (keptAt < 0) return null;
	return {
		compaction,
		compactionAt,
		keptAt,
		contextStart: Math.min(keptAt, compactionAt),
	};
}

interface ArchivableSplit {
	boundary: BranchCompactionBoundary;
	splitIndex: number;
	tailIds: Set<string>;
	protectedPreSplitIds: Set<string>;
	carriedTodoId: string | undefined;
}

/** Locate the split index, protected sibling-branch ancestors, and any carried todo snapshot. */
function locateArchivableSplit(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): ArchivableSplit | null {
	const boundary = findBranchCompactionBoundary(branch);
	if (!boundary) return null;

	const tailIds = new Set<string>();
	for (let i = boundary.contextStart; i < branch.length; i++) tailIds.add(branch[i].id);

	const splitIndex = entries.findIndex(entry => tailIds.has(entry.id));
	if (splitIndex <= 0) return null;

	// Any surviving off-branch conversation entry after `splitIndex` may depend on
	// pre-split ancestors that were never compacted. Keep those ancestors in the
	// active file so switching back to that sibling branch preserves its full context.
	const byId = new Map<string, SessionEntry>();
	for (let i = 0; i < splitIndex; i++) byId.set(entries[i].id, entries[i]);

	const protectedPreSplitIds = new Set<string>();
	for (let i = splitIndex; i < entries.length; i++) {
		const entry = entries[i];
		if (tailIds.has(entry.id) || !isSubstantiveConversationEntry(entry)) continue;
		let cursorId = entry.parentId;
		while (cursorId !== null && !protectedPreSplitIds.has(cursorId)) {
			const ancestor = byId.get(cursorId);
			if (!ancestor) break;
			protectedPreSplitIds.add(ancestor.id);
			cursorId = ancestor.parentId;
		}
	}

	// Check ONLY the active branch after `contextStart` for a newer canonical todo result
	// (a side-branch todo must never suppress carrying the main branch's live todo list).
	const activeBranchHasTodo = branch.slice(boundary.contextStart).some(isCanonicalTodoToolResult);
	let carriedTodoId: string | undefined;
	if (!activeBranchHasTodo) {
		for (let i = boundary.contextStart - 1; i >= 0; i--) {
			const candidate = branch[i];
			if (protectedPreSplitIds.has(candidate.id)) break;
			if (isCanonicalTodoToolResult(candidate)) {
				carriedTodoId = candidate.id;
				break;
			}
		}
	}

	// Only report archivable work when at least one substantive entry is actually being
	// moved out of `activeEntries` (never looping on protected ancestors or a carried todo).
	let hasArchivableSubstantive = false;
	for (let i = 0; i < splitIndex; i++) {
		const entry = entries[i];
		if (protectedPreSplitIds.has(entry.id) || entry.id === carriedTodoId) continue;
		if (entry.type === "custom" && entry.customType === SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE) continue;
		if (isSubstantiveConversationEntry(entry)) {
			hasArchivableSubstantive = true;
			break;
		}
	}
	if (!hasArchivableSubstantive) return null;

	return { boundary, splitIndex, tailIds, protectedPreSplitIds, carriedTodoId };
}

export interface PreCompactionArchivePlan {
	/** Entries moved out of the active file into the immutable archive segment file. */
	archivedEntries: readonly SessionEntry[];
	/** Replacement entries for the compact active session file (protected ancestors + carried state + active tail). */
	activeEntries: SessionEntry[];
	/** Whole-journal off-branch custom entries kept as off-branch siblings (never chained onto the active branch). */
	offBranchEntries: SessionEntry[];
	/** Compaction entry id at which the split was anchored. */
	compactionEntryId: string;
	/** Number of compaction entries on the active branch moved into the archive segment (excluding protected ones). */
	archivedCompactionCount: number;
	/** Cumulative usage statistics of archived entries NOT kept in `activeEntries`. */
	archivedUsage: UsageStatistics;
	/** Original `parentId` values of active-tail entries that were re-parented across this split. */
	reparentedLinks: ArchivedSessionReparentLink[];
}

/**
 * Plan a lossless split of `entries` before the active branch's latest compaction keep boundary.
 * Returns `null` when there is no valid compaction boundary or no substantive history to move out.
 */
export function planPreCompactionArchive(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): PreCompactionArchivePlan | null {
	const located = locateArchivableSplit(entries, branch);
	if (!located) return null;

	const { boundary, splitIndex, protectedPreSplitIds, carriedTodoId } = located;
	const { compaction, contextStart } = boundary;
	const preSplitEntries = entries.slice(0, splitIndex);
	const branchPrefix = branch.slice(0, contextStart);
	const activeTail = entries.slice(splitIndex);

	// Protected ancestors stay in `activeEntries` with their original `parentId` chain intact.
	// Clone transiently so none of them pins the old ColdStore spill file after archiving.
	const protectedEntries = preSplitEntries
		.filter(entry => protectedPreSplitIds.has(entry.id))
		.map(entry => readColdTransiently(() => structuredClone(entry)));

	// Archive all non-protected pre-split entries (including any carried todo snapshot with its
	// original `parentId` intact so stitched full-history reads preserve every pre-todo link,
	// while `locateArchivableSplit` still ignores `carriedTodoId` to prevent repeat-archive loops).
	const archivedHistory = preSplitEntries.filter(
		entry =>
			!protectedPreSplitIds.has(entry.id) &&
			!(entry.type === "custom" && entry.customType === SESSION_ARCHIVE_SEGMENT_CUSTOM_TYPE),
	);

	// Find the deepest entry on `branchPrefix` already preserved via `protectedPreSplitIds`.
	// All of its ancestors are already in `protectedPreSplitIds`, so carried metadata only needs
	// entries after that LCA (and attaches cleanly onto it).
	let lcaIndexInBranch = -1;
	for (let i = branchPrefix.length - 1; i >= 0; i--) {
		if (protectedPreSplitIds.has(branchPrefix[i].id)) {
			lcaIndexInBranch = i;
			break;
		}
	}
	const lcaId: string | null = lcaIndexInBranch >= 0 ? branchPrefix[lcaIndexInBranch].id : null;
	const unpreservedBranchPrefix = branchPrefix.slice(lcaIndexInBranch + 1);

	// Select carried branch state from `unpreservedBranchPrefix`:
	// - latest session_init, service_tier_change, model_preset, mode_change, title_change
	// - latest non-fallback + latest overall model_change per role
	// - latest non-fallback thinking_level_change
	// - latest credential_pin per provider
	// - all ttsr_injection entries
	// - all prior session-archive-segment entries
	// - latest entry for snapshot-only custom types (context-notes, committed-head), and ALL entries
	//   for every other custom type (vibe-session-lifecycle, task-steps, extension event logs),
	//   excluding shake-delta which only applies to compacted messages
	// - latest canonical `todo` toolResult (`carriedTodoId`) when active branch has no newer todo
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
	const latestSnapshotCustomByType = new Map<string, SessionEntry>();
	let inferredDefaultModel: { model: string; timestamp: string } | undefined;
	let hasExplicitDefaultModel = false;
	let archivedCompactionCount = 0;

	let previousBranchEntry: SessionEntry | undefined;
	for (let i = 0; i < branchPrefix.length; i++) {
		const entry = branchPrefix[i];
		const isProtected = i <= lcaIndexInBranch;
		if (entry.type === "model_change" && (entry.role ?? "default") === "default" && entry.model) {
			hasExplicitDefaultModel = true;
		}
		if (!isProtected) {
			switch (entry.type) {
				case "session_init":
					latestSessionInit = entry;
					break;
				case "model_change": {
					const role = entry.role ?? "default";
					latestModelByRole.set(role, entry);
					if (entry.resolvedModelIsFallback !== true) latestNonFallbackModelByRole.set(role, entry);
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
					if (ARCHIVABLE_EPHEMERAL_CUSTOM_TYPES.has(entry.customType)) break;
					if (SNAPSHOT_ONLY_CUSTOM_TYPES.has(entry.customType)) {
						latestSnapshotCustomByType.set(entry.customType, entry);
					} else {
						// Preserve every non-ephemeral event-log custom entry (vibe-session-lifecycle,
						// task-steps, session-archive-segment, and arbitrary extension state).
						keepMetadataIds.add(entry.id);
					}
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
					if (entry.id === carriedTodoId) keepMetadataIds.add(entry.id);
					break;
			}
		}
		previousBranchEntry = entry;
	}

	// Preserve ONLY off-branch whole-journal custom entries (e.g. off-branch session-archive-segment,
	// vibe-session-lifecycle, or task-steps records read by `entries` scans), keeping them off the
	// active branch so abandoned side-branch state never leaks onto `getBranch()`.
	const offBranchEntries: SessionEntry[] = [];
	const branchPrefixIds = new Set<string>(branchPrefix.map(e => e.id));
	for (const entry of preSplitEntries) {
		if (
			entry.type === "custom" &&
			WHOLE_JOURNAL_CUSTOM_TYPES.has(entry.customType) &&
			!protectedPreSplitIds.has(entry.id) &&
			!branchPrefixIds.has(entry.id)
		) {
			const cloned = readColdTransiently(() => structuredClone(entry));
			cloned.parentId = null;
			delete cloned.activeLeafId;
			offBranchEntries.push(cloned);
		}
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
		...latestSnapshotCustomByType.values(),
	]) {
		if (candidate) keepMetadataIds.add(candidate.id);
	}

	// Preserve chronological order of carried branch metadata and re-chain onto `lcaId`.
	// Emit fallback `model_change` entries after non-fallback metadata so removing intermediate
	// conversation turns never places a fallback hop immediately before a saved `thinking_level_change`.
	const nonFallbackCarried: SessionEntry[] = [];
	const fallbackModelCarried: SessionEntry[] = [];
	for (const entry of unpreservedBranchPrefix) {
		if (!keepMetadataIds.has(entry.id)) continue;
		if (entry.type === "model_change" && entry.resolvedModelIsFallback === true) {
			fallbackModelCarried.push(entry);
		} else {
			nonFallbackCarried.push(entry);
		}
	}
	const carriedBranch: SessionEntry[] = [];
	let prevId: string | null = lcaId;
	for (const entry of [...nonFallbackCarried, ...fallbackModelCarried]) {
		// Materialize any cold-stowed field (e.g. carried todo toolResult details) onto the clone
		// so the carried entry survives dropping the old ColdStore.
		const cloned: SessionEntry = readColdTransiently(() => structuredClone(entry));
		cloned.parentId = prevId;
		delete cloned.activeLeafId;
		carriedBranch.push(cloned);
		prevId = cloned.id;
	}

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
		const latestSampling = preSplitEntries.findLast(
			e => e.type === "sampling_change" && !protectedPreSplitIds.has(e.id),
		);
		if (latestSampling) {
			carriedSampling = { ...latestSampling, parentId: prevId, activeLeafId: prevId };
		}
	}

	// Re-parent any active-tail entry whose parent was removed (not in `activeTail` and not in
	// `protectedPreSplitIds`) onto the end of `carriedBranch` (`prevId`), recording the original link.
	const activeTailIds = new Set<string>(activeTail.map(e => e.id));
	const reparentedLinks: ArchivedSessionReparentLink[] = [];
	const adjustedTail: SessionEntry[] = activeTail.map(entry => {
		if (entry.parentId !== null && !activeTailIds.has(entry.parentId) && !protectedPreSplitIds.has(entry.parentId)) {
			reparentedLinks.push({ entryId: entry.id, originalParentId: entry.parentId });
			return { ...entry, parentId: prevId };
		}
		return entry;
	});

	const activeEntries: SessionEntry[] = [...protectedEntries, ...carriedBranch];
	if (carriedSampling) activeEntries.push(carriedSampling);
	activeEntries.push(...adjustedTail);

	// Accumulate usage only for entries actually removed from `activeEntries` so protected
	// ancestors or carried entries kept in `activeEntries` are never double-counted.
	const activeEntryIds = new Set<string>(activeEntries.map(e => e.id));
	const archivedUsage = emptyUsageStatistics();
	for (const entry of archivedHistory) {
		if (!activeEntryIds.has(entry.id)) accumulateEntryUsage(archivedUsage, entry);
	}

	return {
		archivedEntries: archivedHistory,
		activeEntries,
		offBranchEntries,
		compactionEntryId: compaction.id,
		archivedCompactionCount,
		archivedUsage,
		reparentedLinks,
	};
}

/** Fast check whether `entries` + `branch` has any substantive pre-compaction history eligible to archive. */
export function hasArchivablePreCompactionHistory(
	entries: readonly SessionEntry[],
	branch: readonly SessionEntry[],
): boolean {
	return locateArchivableSplit(entries, branch) !== null;
}
