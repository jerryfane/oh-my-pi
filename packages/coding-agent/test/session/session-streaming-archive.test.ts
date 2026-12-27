import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { classifyAgentType } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { MEMORY_RECALL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { ARCHIVE_DIR, RESERVED_AGENT_IDS } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { ColdStore } from "@oh-my-pi/pi-coding-agent/session/cold-store";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import {
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import {
	planPreCompactionArchive,
	resolveArchivedSegmentPath,
	sessionArchiveDir,
} from "@oh-my-pi/pi-coding-agent/session/session-archive";
import { buildSessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { listSessions } from "@oh-my-pi/pi-coding-agent/session/session-listing";
import {
	loadSessionEntriesWithArchives,
	loadSessionFile,
	loadSessionTranscriptReadOnly,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { JOB_RESULT_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/tool-execution";
import { readStepProgress, TASK_STEPS_ENTRY } from "@oh-my-pi/pi-coding-agent/task/steps";
import {
	getLatestTodoPhasesFromEntries,
	TODO_HUD_STATE_CUSTOM_TYPE,
	USER_TODO_EDIT_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/tools/todo";
import { persistedVibeChildIds, VIBE_LIFECYCLE_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/vibe/lifecycle";

function createAssistant(text: string, cost = 0.05, input = 100, output = 40): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-6",
		usage: {
			input,
			output,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + output,
			cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

function seedBulkyCompactedSession(manager: SessionManager, count = 12, chunkBytes = 16 * 1024): string {
	const bulky = "z".repeat(chunkBytes);
	manager.appendMessage({ role: "user", content: "first-user-turn", timestamp: Date.now() });
	manager.appendMessage(createAssistant("first-assistant-reply", 0.25, 500, 120));
	for (let i = 0; i < count; i++) {
		manager.appendMessage({
			role: "toolResult",
			toolCallId: `tool-${i}`,
			toolName: "bash",
			content: [{ type: "text", text: `out-${i}:${bulky}` }],
			isError: false,
			timestamp: Date.now(),
		});
	}
	const firstKeptId = manager.appendMessage({ role: "user", content: "kept-user-turn", timestamp: Date.now() });
	manager.appendMessage(createAssistant("kept-assistant-reply", 0.1, 200, 50));
	manager.appendCompaction("Compacted summary #1", "Summary #1", firstKeptId, 90_000, { tokensAfter: 8_000 });
	manager.appendMessage({ role: "user", content: "post-compaction-user", timestamp: Date.now() });
	manager.appendMessage(createAssistant("post-compaction-assistant", 0.15, 300, 80));
	return firstKeptId;
}

afterEach(() => {
	delete process.env.OMP_SESSION_ARCHIVE_THRESHOLD_BYTES;
});

describe("SessionManager lossless pre-compaction archive split", () => {
	it("losslessly splits pre-compaction history into immutable readable archive parts while preserving context, spend, todo, custom state, and full stitched history", async () => {
		using dir = TempDir.createSync("omp-lossless-archive-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		// Record rich metadata, todo phases, and arbitrary extension custom state before compaction
		manager.appendModelChange("anthropic/claude-opus-4-6", "default");
		manager.appendThinkingLevelChange("high", "high");
		manager.appendModeChange("plan", { planFile: "plan.md" });
		manager.appendTtsrInjection(["rule-alpha", "rule-beta"]);
		manager.appendCredentialPin("anthropic", "acct-hash-1");
		manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { notes: ["remember-x"] });
		manager.appendCustomEntry("autoresearch-control", { enabled: true, budget: 42 });
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "todo-1",
			toolName: "todo",
			content: [{ type: "text", text: "Updated todos" }],
			details: {
				op: "init",
				phases: [{ name: "Phase 1", tasks: [{ content: "Keep todos across archive", status: "in_progress" }] }],
			},
			isError: false,
			timestamp: Date.now(),
		});

		seedBulkyCompactedSession(manager, 12, 16 * 1024);
		await manager.flush();

		const sizeBefore = fs.statSync(sessionFile).size;
		const contextBefore = manager.buildSessionContext();
		const usageBefore = manager.getUsageStatistics();
		const compactionsBefore = manager.getCompactionCount();
		const pinsBefore = manager.getCredentialPins();
		const todosBefore = getLatestTodoPhasesFromEntries(manager.getBranch());
		const fullTranscriptBefore = await loadSessionTranscriptReadOnly(sessionFile, storage);
		expect(sizeBefore).toBeGreaterThan(180 * 1024);
		expect(todosBefore).toHaveLength(1);

		const seg1 = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg1).not.toBeNull();
		expect(seg1!.part).toBe(1);
		expect(seg1!.file).toBe("archive/part-0001.jsonl");
		expect(seg1!.entryCount).toBeGreaterThanOrEqual(14);

		const sizeAfter1 = fs.statSync(sessionFile).size;
		expect(sizeAfter1).toBeLessThan(sizeBefore / 5);

		const part1Path = resolveArchivedSegmentPath(sessionFile, seg1!)!;
		expect(fs.existsSync(part1Path)).toBe(true);
		const part1Loaded = await loadSessionFile(part1Path, storage);
		expect(part1Loaded.invalidHeader).toBe(false);
		expect(part1Loaded.malformedRecords).toBe(0);
		expect(part1Loaded.entries[0]?.type === "session" && part1Loaded.entries[0].archivedFrom?.part).toBe(1);
		expect(part1Loaded.entries.length - 1).toBe(seg1!.entryCount);
		expect(fs.readFileSync(part1Path, "utf8")).toContain("first-user-turn");
		expect(fs.readFileSync(part1Path, "utf8")).toContain("out-11:");

		// Verify active session picker sees the session and does NOT list archive parts as separate sessions.
		const listed = await listSessions(dir.path(), storage);
		expect(listed.map(s => path.resolve(s.path))).toEqual([path.resolve(sessionFile)]);
		const activeLines = fs.readFileSync(sessionFile, "utf8").split("\n");
		expect(Buffer.byteLength(activeLines[1] ?? "", "utf8")).toBeLessThan(1024);

		// Verify reopened active session preserves context, metadata, todo phases, custom extension state, spend, and pins.
		await manager.close();
		const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
		const contextAfter = reopened.buildSessionContext();
		expect(contextAfter.models).toEqual(contextBefore.models);
		expect(contextAfter.thinkingLevel).toBe(contextBefore.thinkingLevel);
		expect(contextAfter.mode).toBe(contextBefore.mode);
		expect(contextAfter.modeData).toEqual(contextBefore.modeData);
		expect(contextAfter.injectedTtsrRules).toEqual(contextBefore.injectedTtsrRules);
		expect(contextAfter.messages.map(m => m.role)).toEqual(contextBefore.messages.map(m => m.role));
		expect(getLatestTodoPhasesFromEntries(reopened.getBranch())).toEqual(todosBefore);
		expect(
			reopened
				.getBranch()
				.some(
					e =>
						e.type === "custom" &&
						e.customType === "autoresearch-control" &&
						(e.data as { budget?: number })?.budget === 42,
				),
		).toBe(true);
		expect(reopened.getUsageStatistics().cost).toBeCloseTo(usageBefore.cost, 6);
		expect(reopened.getUsageStatistics().input).toBe(usageBefore.input);
		expect(reopened.getUsageStatistics().output).toBe(usageBefore.output);
		expect(reopened.getCompactionCount()).toBe(compactionsBefore);
		expect(reopened.getCredentialPins().get("anthropic")?.hash).toBe(pinsBefore.get("anthropic")?.hash);

		// Verify stitched full history reproduces every single message across archive + active file.
		const stitched = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(stitched.archivedSegmentCount).toBe(1);
		const fullTranscriptAfter = await loadSessionTranscriptReadOnly(sessionFile, storage);
		expect(fullTranscriptAfter.length).toBe(fullTranscriptBefore.length);
		expect(JSON.stringify(fullTranscriptAfter)).toContain("first-user-turn");
		expect(JSON.stringify(fullTranscriptAfter)).toContain("post-compaction-assistant");

		// Second compaction + second archive split creates part-0002 without touching part-0001.
		const part1Snapshot = fs.readFileSync(part1Path, "utf8");
		const bulky = "z".repeat(16 * 1024);
		for (let i = 0; i < 6; i++) {
			reopened.appendMessage({
				role: "toolResult",
				toolCallId: `tool2-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `round2-${i}:${bulky}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		const secondKeptId = reopened.appendMessage({ role: "user", content: "round2-kept", timestamp: Date.now() });
		reopened.appendCompaction("Compacted summary #2", "Summary #2", secondKeptId, 110_000, { tokensAfter: 6_000 });
		await reopened.flush();

		const seg2 = await reopened.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg2).not.toBeNull();
		expect(seg2!.part).toBe(2);
		expect(seg2!.file).toBe("archive/part-0002.jsonl");
		expect(fs.readFileSync(part1Path, "utf8")).toBe(part1Snapshot);
		expect(reopened.getCompactionCount()).toBe(2);

		const stitched2 = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(stitched2.archivedSegmentCount).toBe(2);
		const fullTranscript2 = await loadSessionTranscriptReadOnly(sessionFile, storage);
		expect(JSON.stringify(fullTranscript2)).toContain("first-user-turn");
		expect(JSON.stringify(fullTranscript2)).toContain("round2-5:");
		expect(JSON.stringify(fullTranscript2)).toContain("round2-kept");
		await reopened.close();
	});

	it("preserves every concurrent entry appended while an archive is streaming to disk", async () => {
		using dir = TempDir.createSync("omp-archive-concurrent-appends-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		// Seed ~6 MB so writeLinesToFile yields multiple slices while archiving.
		seedBulkyCompactedSession(manager, 96, 64 * 1024);
		await manager.flush();

		const archivePromise = manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		// Append entries concurrently while the archive file is being streamed and published.
		for (let i = 0; i < 40; i++) {
			manager.appendMessage({ role: "user", content: `CONCURRENT-PROMPT-${i}`, timestamp: Date.now() });
			if (i % 10 === 0) await Bun.sleep(2);
		}
		manager.appendMessage(createAssistant("CONCURRENT-REPLY-FINAL", 0.07));

		const seg = await archivePromise;
		expect(seg).not.toBeNull();
		await manager.flush();

		const activeDisk = fs.readFileSync(sessionFile, "utf8");
		expect(activeDisk).toContain("CONCURRENT-PROMPT-0");
		expect(activeDisk).toContain("CONCURRENT-PROMPT-39");
		expect(activeDisk).toContain("CONCURRENT-REPLY-FINAL");
		expect(
			manager
				.getEntriesView()
				.some(
					e => e.type === "message" && e.message.role === "user" && e.message.content === "CONCURRENT-PROMPT-39",
				),
		).toBe(true);

		const fullTranscript = await loadSessionTranscriptReadOnly(sessionFile, storage);
		const serialized = JSON.stringify(fullTranscript);
		expect(serialized).toContain("first-user-turn");
		expect(serialized).toContain("CONCURRENT-PROMPT-0");
		expect(serialized).toContain("CONCURRENT-PROMPT-39");
		expect(serialized).toContain("CONCURRENT-REPLY-FINAL");
		await manager.close();
	});

	it("aborts cleanly without mixing old conversation when /new runs while an archive is in flight", async () => {
		using dir = TempDir.createSync("omp-archive-concurrent-new-session-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const oldSessionFile = manager.getSessionFile()!;

		seedBulkyCompactedSession(manager, 96, 64 * 1024);
		await manager.flush();

		const archivePromise = manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		await Bun.sleep(2);
		const newSessionFile = await manager.newSession();
		expect(newSessionFile).toBeDefined();
		expect(newSessionFile).not.toBe(oldSessionFile);
		manager.appendMessage({ role: "user", content: "BRAND-NEW-SESSION-PROMPT", timestamp: Date.now() });
		manager.appendMessage(createAssistant("BRAND-NEW-SESSION-REPLY"));
		await manager.flush();

		await archivePromise;

		const newDisk = fs.readFileSync(newSessionFile!, "utf8");
		expect(newDisk).toContain("BRAND-NEW-SESSION-PROMPT");
		expect(newDisk).toContain("BRAND-NEW-SESSION-REPLY");
		expect(newDisk).not.toContain("kept-user-turn");
		expect(newDisk).not.toContain("post-compaction-user");
		expect(
			manager
				.getEntriesView()
				.some(e => e.type === "message" && e.message.role === "user" && e.message.content === "kept-user-turn"),
		).toBe(false);
		await manager.close();
	});

	it("preserves full context on surviving sibling branches created from pre-split turns", async () => {
		using dir = TempDir.createSync("omp-archive-sibling-branch-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		manager.appendMessage({ role: "user", content: "early-user", timestamp: Date.now() });
		const earlyAssistantId = manager.appendMessage(createAssistant("early-assistant", 0.2));
		const bulky = "b".repeat(16 * 1024);
		for (let i = 0; i < 10; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `main-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `main-out-${i}:${bulky}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		const keptId = manager.appendMessage({ role: "user", content: "main-kept", timestamp: Date.now() });
		const compId = manager.appendCompaction("Main summary", "Main", keptId, 80_000);
		const mainLeafId = manager.appendMessage(createAssistant("main-post", 0.1));

		// Create a sibling branch off the early pre-split assistant turn, then return to main branch.
		manager.branch(earlyAssistantId);
		manager.appendMessage({ role: "user", content: "side-user", timestamp: Date.now() });
		const sideLeafId = manager.appendMessage(createAssistant("side-assistant", 0.15));
		manager.branch(mainLeafId);
		await manager.flush();

		const totalCostBefore = manager.getUsageStatistics().cost;
		const seg = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg).not.toBeNull();
		expect(seg!.compactionEntryId).toBe(compId);
		expect(manager.getUsageStatistics().cost).toBeCloseTo(totalCostBefore, 6);

		// Switching back to the side branch must still have all 4 turns (early-user, early-assistant, side-user, side-assistant).
		manager.branch(sideLeafId);
		const sideCtx = manager.buildSessionContext();
		expect(sideCtx.messages).toHaveLength(4);
		expect(JSON.stringify(sideCtx.messages)).toContain("early-user");
		expect(JSON.stringify(sideCtx.messages)).toContain("early-assistant");
		expect(JSON.stringify(sideCtx.messages)).toContain("side-user");
		expect(JSON.stringify(sideCtx.messages)).toContain("side-assistant");
		await manager.close();

		// Reopening from disk preserves the exact same side branch and total spend.
		const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
		reopened.branch(sideLeafId);
		expect(reopened.buildSessionContext().messages).toHaveLength(4);
		expect(reopened.getUsageStatistics().cost).toBeCloseTo(totalCostBefore, 6);
		await reopened.close();
	});

	it("resets archived billing cost on resetInheritedCost forks (/tan)", async () => {
		using dir = TempDir.createSync("omp-archive-reset-fork-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		const bulky = "c".repeat(16 * 1024);
		manager.appendMessage({ role: "user", content: "expensive-turn", timestamp: Date.now() });
		manager.appendMessage(createAssistant("expensive-reply", 5.0, 2000, 800));
		for (let i = 0; i < 6; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `exp-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `exp-${i}:${bulky}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		const keptId = manager.appendMessage({ role: "user", content: "kept-turn", timestamp: Date.now() });
		manager.appendCompaction("Summary", "Summary", keptId, 80_000);
		await manager.flush();

		const seg = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg).not.toBeNull();
		expect(manager.getUsageStatistics().cost).toBeCloseTo(5.0, 6);
		await manager.close();

		const forked = await SessionManager.forkFrom(sessionFile, dir.path(), dir.path(), storage, {
			resetInheritedCost: true,
		});
		expect(forked.getUsageStatistics().cost).toBe(0);
		expect(forked.getUsageStatistics().subagentCost).toBe(0);
		expect(forked.getUsageStatistics().input).toBeGreaterThanOrEqual(2000);
		await forked.close();
	});

	it("rolls back cleanly, preserves concurrent appends, removes orphan archive parts, and backs off on rewrite failure", async () => {
		using dir = TempDir.createSync("omp-archive-rollback-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		seedBulkyCompactedSession(manager, 6, 16 * 1024);
		await manager.flush();

		const entriesBefore = manager.getEntriesView().length;
		const diskBefore = fs.readFileSync(sessionFile, "utf8");
		const archiveDir = sessionArchiveDir(sessionFile)!;
		const enospc = () => Object.assign(new Error("ENOSPC: active rewrite failed"), { code: "ENOSPC" });
		const failSyncRewrite = spyOn(storage, "writeLinesSync").mockImplementation(() => {
			throw enospc();
		});
		const failRewrite = spyOn(storage, "writeLinesAtomic").mockImplementation(async () => {
			// Append right while the active atomic rewrite is in flight (fenced), with disk full.
			manager.appendMessage({ role: "user", content: "APPENDED-DURING-FAILED-REWRITE", timestamp: Date.now() });
			throw enospc();
		});

		try {
			await expect(manager.archiveCompactedHistory({ minBytes: 16 * 1024 })).rejects.toThrow("ENOSPC");

			// Concurrent entry must survive rollback; active file untouched; zero orphan archive parts left behind.
			expect(manager.getEntriesView().length).toBe(entriesBefore + 1);
			expect(
				manager
					.getEntriesView()
					.some(
						e =>
							e.type === "message" &&
							e.message.role === "user" &&
							e.message.content === "APPENDED-DURING-FAILED-REWRITE",
					),
			).toBe(true);
			expect(manager.getArchivedSegments()).toHaveLength(0);
			const leftoverParts = fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : [];
			expect(leftoverParts).toEqual([]);
			expect(fs.readFileSync(sessionFile, "utf8")).toBe(diskBefore);

			// Backoff suppresses repeated automatic archive attempts until cooldown expires.
			process.env.OMP_SESSION_ARCHIVE_THRESHOLD_BYTES = String(16 * 1024);
			expect(manager.shouldArchiveCompactedHistory()).toBe(false);
		} finally {
			failRewrite.mockRestore();
			failSyncRewrite.mockRestore();
			// Restore writes: flushSync/flush must persist the entry appended during rollback.
			manager.flushSync();
			await manager.flush();
			expect(fs.readFileSync(sessionFile, "utf8")).toContain("APPENDED-DURING-FAILED-REWRITE");
			await manager.close();
		}
	});

	it("reserves the archive folder name and classifies archive parts under their owning agent type in stats", () => {
		expect(RESERVED_AGENT_IDS).toContain(ARCHIVE_DIR);
		const sessionsRoot = getSessionsDir();
		expect(classifyAgentType(path.join(sessionsRoot, "proj", "2026_abc", "archive", "part-0001.jsonl"))).toBe("main");
		expect(classifyAgentType(path.join(sessionsRoot, "proj", "2026_abc", "sub1", "archive", "part-0001.jsonl"))).toBe(
			"subagent",
		);
	});

	it("keeps the archive part when a sync takeover during the swap is immediately followed by seal/close or /new", async () => {
		for (const action of ["seal", "newSession"] as const) {
			using dir = TempDir.createSync(`omp-archive-sync-takeover-${action}-`);
			const storage = new FileSessionStorage(dir.path());
			const manager = SessionManager.create(dir.path(), dir.path(), storage);
			const sessionFile = manager.getSessionFile()!;
			seedBulkyCompactedSession(manager, 12, 16 * 1024);
			await manager.flush();

			const origAtomic = storage.writeLinesAtomic.bind(storage);
			let triggered = false;
			const atomicSpy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (p, lines, opts) => {
				if (!triggered) {
					triggered = true;
					// Appending during the active atomic rewrite triggers a synchronous full-body rewrite
					// of `nextEntries` (which references part-0001) and supersedes the async rewrite.
					manager.appendMessage({ role: "user", content: `SYNC-TAKEOVER-${action}`, timestamp: Date.now() });
					if (action === "seal") {
						manager.seal();
					} else {
						await manager.newSession();
					}
				}
				return origAtomic(p, lines, opts);
			});

			try {
				await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
			} finally {
				atomicSpy.mockRestore();
				await manager.close();
			}

			// The shrunken session file landed on disk via sync takeover, so part-0001 MUST still exist
			// and the stitched transcript MUST retain both the first turn and the takeover turn.
			const part1Path = path.join(sessionArchiveDir(sessionFile)!, "part-0001.jsonl");
			expect(fs.existsSync(part1Path)).toBe(true);
			const stitched = await loadSessionTranscriptReadOnly(sessionFile, storage);
			const text = JSON.stringify(stitched);
			expect(text).toContain("first-user-turn");
			expect(text).toContain(`SYNC-TAKEOVER-${action}`);
		}
	});

	it("preserves event-log custom types (vibe-session-lifecycle, task-steps), main-branch todos despite side-branch todos, and avoids repeated archiving", async () => {
		using dir = TempDir.createSync("omp-archive-event-logs-and-loop-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		const now = Date.now();
		manager.appendMessage({ role: "user", content: "early-root", timestamp: now });
		const earlyId = manager.appendMessage(createAssistant("early-reply", 0.1));
		// Multiple event-log custom entries before compaction
		for (const id of ["w1", "w2", "w3"]) {
			manager.appendCustomEntry("vibe-session-lifecycle", {
				version: 1,
				action: "spawn",
				id,
				ownerId: "owner-1",
				parentSessionId: manager.getSessionId(),
				cli: "fast",
				agent: "worker",
				childSessionFile: `${id}.jsonl`,
				createdAt: now,
			});
		}
		manager.appendCustomEntry("vibe-session-lifecycle", {
			version: 1,
			action: "turn-started",
			id: "w1",
			ownerId: "owner-1",
			parentSessionId: manager.getSessionId(),
			turn: 1,
		});
		manager.appendCustomEntry("task-steps", { prompts: ["step-1", "step-2", "step-3"], sent: 1 });
		manager.appendCustomEntry("task-steps", { sent: 2 });
		// Main-branch todo before compaction
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "todo-main",
			toolName: "todo",
			content: [{ type: "text", text: "main todo" }],
			details: {
				op: "init",
				phases: [{ name: "Main", tasks: [{ content: "MAIN-TASK", status: "in_progress" }] }],
			},
			isError: false,
			timestamp: now,
		});

		const bulky = "k".repeat(16 * 1024);
		for (let i = 0; i < 8; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `bulk-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `bulk-${i}:${bulky}` }],
				isError: false,
				timestamp: now,
			});
		}
		const keptId = manager.appendMessage({ role: "user", content: "kept", timestamp: now });
		manager.appendCompaction("Summary", "Summary", keptId, 80_000);
		const mainLeaf = manager.appendMessage(createAssistant("main-after", 0.05));

		// Side branch off earlyId with its own todo result and bulky protected payload
		manager.branch(earlyId);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "todo-side",
			toolName: "todo",
			content: [{ type: "text", text: "side todo" }],
			details: {
				op: "init",
				phases: [{ name: "Side", tasks: [{ content: "SIDE-TASK", status: "in_progress" }] }],
			},
			isError: false,
			timestamp: now,
		});
		manager.branch(mainLeaf);
		await manager.flush();

		const seg1 = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg1).not.toBeNull();
		expect([...persistedVibeChildIds(manager.getEntriesView())].sort()).toEqual(["w1", "w2", "w3"]);
		expect(readStepProgress(manager.getEntriesView())).toEqual({
			prompts: ["step-1", "step-2", "step-3"],
			sent: 2,
		});
		expect(getLatestTodoPhasesFromEntries(manager.getBranch())[0]?.tasks[0]?.content).toBe("MAIN-TASK");

		// Even if file stays above a tiny threshold, subsequent turns MUST NOT trigger repeated archiving on the carried todo.
		for (let i = 0; i < 3; i++) {
			manager.appendMessage({ role: "user", content: `followup-${i}`, timestamp: Date.now() });
			expect(manager.shouldArchiveCompactedHistory(1024)).toBe(false);
			expect(await manager.archiveCompactedHistory({ minBytes: 1024 })).toBeNull();
		}
		const archiveFiles = fs.readdirSync(sessionArchiveDir(sessionFile)!);
		expect(archiveFiles).toEqual(["part-0001.jsonl"]);
		await manager.close();
	});

	it("aborts archiving without losing leaf selection when /tree branch() runs in flight, and explains archived ids on branch()", async () => {
		using dir = TempDir.createSync("omp-archive-tree-nav-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		const firstTurnId = manager.appendMessage({ role: "user", content: "nav-target-turn", timestamp: Date.now() });
		seedBulkyCompactedSession(manager, 96, 64 * 1024);
		await manager.flush();

		const pending = manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		await Bun.sleep(2);
		manager.branch(firstTurnId);
		const aborted = await pending;
		expect(aborted).toBeNull();
		expect(manager.getLeafId()).toBe(firstTurnId);
		const archiveDir = sessionArchiveDir(sessionFile)!;
		expect(fs.existsSync(archiveDir) ? fs.readdirSync(archiveDir) : []).toEqual([]);

		// Navigate back to the latest entry, archive cleanly, and verify branching to an archived id explains why.
		const lastId = manager.getEntriesView().at(-1)!.id;
		manager.branch(lastId);
		expect(manager.formatMissingEntryError("nonexistent-before-archive")).toBe(
			"Entry nonexistent-before-archive not found",
		);
		const seg = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg).not.toBeNull();
		expect(() => manager.branch(firstTurnId)).toThrow(/archived to archive\/part-0001\.jsonl/i);
		expect(() => manager.createBranchedSession(firstTurnId)).toThrow(/archived to archive\/part-0001\.jsonl/i);
		expect(manager.formatMissingEntryError(firstTurnId)).toMatch(/archived to archive\/part-0001\.jsonl/i);
		await manager.close();
	});

	it("preserves full stitched parent chain across carried todo snapshots and multiple archive splits", async () => {
		using dir = TempDir.createSync("omp-archive-todo-stitch-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;
		const pad = "q".repeat(16 * 1024);

		// Parallel [readfile, todo] batch before compaction, with NO markers before it.
		manager.appendMessage({ role: "user", content: "turn-before-parallel-batch", timestamp: Date.now() });
		manager.appendMessage(createAssistant(`assistant-parallel-batch ${pad}`, 0.05));
		const readResultId = manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-read-1",
			toolName: "read",
			content: [{ type: "text", text: `readfile-sibling-payload ${pad}` }],
			isError: false,
			timestamp: Date.now(),
		});
		const todoResultId = manager.appendMessage({
			role: "toolResult",
			toolCallId: "tc-todo-1",
			toolName: "todo",
			content: [{ type: "text", text: "Updated todo list" }],
			details: {
				op: "write",
				phases: [{ id: "p1", name: "Phase 1", tasks: [{ id: "t1", content: "ship fix", status: "in_progress" }] }],
			},
			isError: false,
			timestamp: Date.now(),
		});
		manager.appendMessage({ role: "user", content: "turn-after-todo-before-compaction", timestamp: Date.now() });
		manager.appendMessage(createAssistant(`assistant-mid ${pad}`, 0.05));
		const kept1 = manager.appendMessage({ role: "user", content: "kept-turn-1", timestamp: Date.now() });
		manager.appendCompaction("summary-1", "s1", kept1, 80_000);
		manager.appendMessage(createAssistant(`post-compaction-1 ${pad}`, 0.05));
		await manager.flush();

		const seg1 = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg1).not.toBeNull();
		// Repeating archive immediately must NOT loop on the carried todo snapshot.
		expect(await manager.archiveCompactedHistory({ minBytes: 1 })).toBeNull();

		// Active file retains the live todo list, while stitched history retains readfile + turn-before-parallel-batch.
		expect(getLatestTodoPhasesFromEntries(manager.getBranch())).toEqual([
			{ name: "Phase 1", tasks: [{ content: "ship fix", status: "in_progress" }] },
		]);
		const stitched1 = await loadSessionEntriesWithArchives(sessionFile, storage);
		const stitchedTodo1 = stitched1.entries.find(e => e.id === todoResultId);
		expect(stitchedTodo1?.parentId).toBe(readResultId);
		const transcript1 = JSON.stringify(await loadSessionTranscriptReadOnly(sessionFile, storage));
		expect(transcript1).toContain("turn-before-parallel-batch");
		expect(transcript1).toContain("readfile-sibling-payload");
		expect(transcript1).toContain("turn-after-todo-before-compaction");
		expect(transcript1).toContain("post-compaction-1");

		// Second compaction + second archive split (still carrying the same todo snapshot).
		manager.appendMessage({ role: "user", content: `turn-before-second-split ${pad}`, timestamp: Date.now() });
		manager.appendMessage(createAssistant(`assistant-before-second-split ${pad}`, 0.05));
		const kept2 = manager.appendMessage({ role: "user", content: "kept-turn-2", timestamp: Date.now() });
		manager.appendCompaction("summary-2", "s2", kept2, 90_000);
		manager.appendMessage(createAssistant("post-compaction-2", 0.05));
		await manager.flush();

		const seg2 = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg2).not.toBeNull();
		expect(seg2!.part).toBe(2);

		const stitched2 = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(stitched2.archivedSegmentCount).toBe(2);
		expect(stitched2.entries.find(e => e.id === todoResultId)?.parentId).toBe(readResultId);
		const transcript2 = JSON.stringify(await loadSessionTranscriptReadOnly(sessionFile, storage));
		expect(transcript2).toContain("turn-before-parallel-batch");
		expect(transcript2).toContain("readfile-sibling-payload");
		expect(transcript2).toContain("turn-after-todo-before-compaction");
		expect(transcript2).toContain("kept-turn-1");
		expect(transcript2).toContain("turn-before-second-split");
		expect(transcript2).toContain("post-compaction-2");
		await manager.close();
	});

	it("archives ephemeral per-call custom markers out while deduplicating snapshot custom entries", async () => {
		using dir = TempDir.createSync("omp-archive-ephemeral-customs-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		manager.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		for (let i = 0; i < 400; i++) {
			manager.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
				toolCallId: `tc-${i}`,
				toolName: "bash",
				args: { command: `echo ${i}` },
			});
		}
		manager.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { reason: "signal" });
		manager.appendCustomEntry(JOB_RESULT_CUSTOM_TYPE, { jobId: "j1" });
		manager.appendCustomEntry(PROVIDER_REFUSAL_CUSTOM_TYPE, { reason: "safety" });
		manager.appendCustomEntry(MEMORY_RECALL_ENTRY_TYPE, { query: "q" });
		manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
			phases: [{ name: "Old", tasks: [{ content: "stale", status: "pending" }] }],
		});
		manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
			phases: [{ name: "Current", tasks: [{ content: "live", status: "in_progress" }] }],
		});
		manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, {
			sourceEntryId: "a",
			fingerprint: "fp1",
			visibility: "revealed",
		});
		manager.appendCustomEntry(TODO_HUD_STATE_CUSTOM_TYPE, {
			sourceEntryId: "b",
			fingerprint: "fp2",
			visibility: "dismissed",
		});
		manager.appendMessage(createAssistant("x".repeat(32 * 1024), 0.05));
		const keptId = manager.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		manager.appendCompaction("summary", "s", keptId, 50_000);
		manager.appendMessage(createAssistant("after", 0.02));
		await manager.flush();

		const seg = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg).not.toBeNull();

		const activeCustoms = manager.getEntriesView().filter(e => e.type === "custom");
		expect(activeCustoms.filter(e => e.customType === TOOL_EXECUTION_START_CUSTOM_TYPE)).toHaveLength(0);
		expect(activeCustoms.filter(e => e.customType === SESSION_EXIT_CUSTOM_TYPE)).toHaveLength(0);
		expect(activeCustoms.filter(e => e.customType === JOB_RESULT_CUSTOM_TYPE)).toHaveLength(0);
		expect(activeCustoms.filter(e => e.customType === PROVIDER_REFUSAL_CUSTOM_TYPE)).toHaveLength(0);
		expect(activeCustoms.filter(e => e.customType === MEMORY_RECALL_ENTRY_TYPE)).toHaveLength(0);

		const todoEdits = activeCustoms.filter(e => e.customType === USER_TODO_EDIT_CUSTOM_TYPE);
		expect(todoEdits).toHaveLength(1);
		expect(getLatestTodoPhasesFromEntries(manager.getBranch())).toEqual([
			{ name: "Current", tasks: [{ content: "live", status: "in_progress" }] },
		]);
		expect(activeCustoms.filter(e => e.customType === TODO_HUD_STATE_CUSTOM_TYPE)).toHaveLength(1);

		// Ephemeral entries remain intact inside the immutable archive part.
		const partPath = resolveArchivedSegmentPath(sessionFile, seg!)!;
		const partLoaded = await loadSessionFile(partPath, storage);
		const archivedToolStarts = partLoaded.entries.filter(
			e => e.type === "custom" && e.customType === TOOL_EXECUTION_START_CUSTOM_TYPE,
		);
		expect(archivedToolStarts).toHaveLength(400);
		await manager.close();
	});

	it("does not leak abandoned side-branch custom state onto the main branch while preserving off-branch whole-journal entries", async () => {
		using dir = TempDir.createSync("omp-archive-offbranch-customs-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);

		const rootId = manager.appendMessage({ role: "user", content: "root", timestamp: Date.now() });
		manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
			phases: [{ name: "Main", tasks: [{ content: "main-task", status: "in_progress" }] }],
		});
		manager.appendCustomEntry("custom-ext-state", { branch: "main" });
		const mainTip = manager.appendMessage(createAssistant("m".repeat(40 * 1024), 0.05));

		// Abandoned side branch off `rootId` with its own todo edit, extension state, and whole-journal entries.
		manager.branch(rootId);
		manager.appendCustomEntry(USER_TODO_EDIT_CUSTOM_TYPE, {
			phases: [{ name: "Abandoned", tasks: [{ content: "abandoned-task", status: "pending" }] }],
		});
		manager.appendCustomEntry("custom-ext-state", { branch: "abandoned" });
		manager.appendCustomEntry(VIBE_LIFECYCLE_CUSTOM_TYPE, {
			version: 1,
			action: "spawn",
			id: "vibe-offbranch-child",
			ownerId: "owner-1",
			parentSessionId: manager.getSessionId(),
			cli: "fast",
			agent: "worker",
			childSessionFile: "vibe-offbranch-child.jsonl",
			createdAt: Date.now(),
		});
		manager.appendCustomEntry(TASK_STEPS_ENTRY, { sent: 2, prompts: ["s1", "s2"] });

		// Return to main branch, compact, and archive.
		manager.branch(mainTip);
		const keptId = manager.appendMessage({ role: "user", content: "kept-main", timestamp: Date.now() });
		manager.appendCompaction("main-summary", "ms", keptId, 60_000);
		manager.appendMessage(createAssistant("post-main", 0.02));
		await manager.flush();

		const seg = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg).not.toBeNull();

		// Main branch sees ONLY main's todo edit & extension state — zero abandoned side-branch leakage.
		const activeBranch = manager.getBranch();
		expect(getLatestTodoPhasesFromEntries(activeBranch)).toEqual([
			{ name: "Main", tasks: [{ content: "main-task", status: "in_progress" }] },
		]);
		const branchExtStates = activeBranch
			.filter(e => e.type === "custom" && e.customType === "custom-ext-state")
			.map(e => (e.type === "custom" ? e.data : undefined));
		expect(branchExtStates).toEqual([{ branch: "main" }]);
		expect(activeBranch.some(e => e.type === "custom" && e.customType === VIBE_LIFECYCLE_CUSTOM_TYPE)).toBe(false);
		expect(activeBranch.some(e => e.type === "custom" && e.customType === TASK_STEPS_ENTRY)).toBe(false);

		// Whole-journal scanners still read the off-branch vibe lifecycle and task-steps records.
		expect([...persistedVibeChildIds(manager.getEntriesView())]).toEqual(["vibe-offbranch-child"]);
		expect(readStepProgress(manager.getEntriesView())?.sent).toBe(2);
		await manager.close();
	});

	it("keeps parent archive parts resolvable on /btw branches and copyArtifacts=false forks after moveTo()", async () => {
		using dirA = TempDir.createSync("omp-archive-move-a-");
		using dirB = TempDir.createSync("omp-archive-move-b-");
		const storage = new FileSessionStorage(dirA.path());
		const manager = SessionManager.create(dirA.path(), dirA.path(), storage);
		seedBulkyCompactedSession(manager, 12, 16 * 1024);
		await manager.flush();

		const seg = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg).not.toBeNull();

		// Relocate the archived parent session to a new cwd/sessionDir before creating a /btw branch or fork.
		await manager.moveTo(dirB.path(), dirB.path());
		const movedFile = manager.getSessionFile()!;
		expect(movedFile.startsWith(dirB.path())).toBe(true);
		expect(manager.getArchivedSegments()[0]?.sourceSessionFile).toBe(movedFile);

		const fork = await SessionManager.forkFrom(
			movedFile,
			dirB.path(),
			dirB.path(),
			new FileSessionStorage(dirB.path()),
			{
				copyArtifacts: false,
				trigger: "tan",
			},
		);
		const forkFile = fork.getSessionFile()!;
		const stitchedFork = await loadSessionEntriesWithArchives(forkFile, new FileSessionStorage(dirB.path()));
		expect(stitchedFork.archivedSegmentCount).toBe(1);
		expect(
			JSON.stringify(await loadSessionTranscriptReadOnly(forkFile, new FileSessionStorage(dirB.path()))),
		).toContain("first-user-turn");
		await fork.close();

		const leafId = manager.getLeafId()!;
		const btwFile = manager.createBranchedSession(leafId, { copyArtifacts: false, trigger: "btw" });
		expect(btwFile).toBeDefined();
		const stitchedBtw = await loadSessionEntriesWithArchives(btwFile!, new FileSessionStorage(dirB.path()));
		expect(stitchedBtw.archivedSegmentCount).toBe(1);
		expect(
			JSON.stringify(await loadSessionTranscriptReadOnly(btwFile!, new FileSessionStorage(dirB.path()))),
		).toContain("first-user-turn");
		await manager.close();
	});

	it("resolves parent archive parts on /btw branches created without copying artifacts", async () => {
		using dir = TempDir.createSync("omp-archive-btw-branch-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		seedBulkyCompactedSession(manager, 12, 16 * 1024);
		await manager.flush();

		const seg = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg).not.toBeNull();

		const leafId = manager.getLeafId()!;
		const btwFile = manager.createBranchedSession(leafId, { copyArtifacts: false, trigger: "btw" });
		expect(btwFile).toBeDefined();

		const stitched = await loadSessionEntriesWithArchives(btwFile!, storage);
		expect(stitched.archivedSegmentCount).toBe(1);
		const transcript = await loadSessionTranscriptReadOnly(btwFile!, storage);
		expect(JSON.stringify(transcript)).toContain("first-user-turn");
		expect(JSON.stringify(transcript)).toContain("post-compaction-assistant");
		await manager.close();
	});

	it("preserves context, entry count, and acyclic parent chain across 250 seeded randomized session trees", () => {
		let seed = 0x5eed1234;
		const rand = (): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed / 0x100000000;
		};
		const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;

		let plannedCount = 0;
		for (let trial = 0; trial < 250; trial++) {
			const entries: SessionEntry[] = [];
			const branch: SessionEntry[] = [];
			let parentId: string | null = null;
			const now = new Date(1_798_000_000_000 + trial * 1000).toISOString();
			const preLen = 1 + Math.floor(rand() * 14);
			for (let i = 0; i < preLen; i++) {
				const id = `t${trial}-p${i}`;
				const kind = pick([
					"user",
					"assistant",
					"tool",
					"model",
					"fallback_model",
					"thinking",
					"mode",
					"ttsr",
					"pin",
					"sampling",
				] as const);
				let entry: SessionEntry;
				if (kind === "user") {
					entry = {
						type: "message",
						id,
						parentId,
						timestamp: now,
						message: { role: "user", content: `u-${i}`, timestamp: trial * 100 + i },
					};
				} else if (kind === "assistant") {
					entry = {
						type: "message",
						id,
						parentId,
						timestamp: now,
						message: createAssistant(`a-${i}`, 0.02, 10, 5),
					};
				} else if (kind === "tool") {
					entry = {
						type: "message",
						id,
						parentId,
						timestamp: now,
						message: {
							role: "toolResult",
							toolCallId: `tc-${i}`,
							toolName: "bash",
							content: [{ type: "text", text: `out-${i}` }],
							isError: false,
							timestamp: trial * 100 + i,
						},
					};
				} else if (kind === "model") {
					entry = {
						type: "model_change",
						id,
						parentId,
						timestamp: now,
						model: pick(["anthropic/claude-opus-4-6", "openai/gpt-5"]),
						role: pick(["default", "smol"]),
					};
				} else if (kind === "fallback_model") {
					entry = {
						type: "model_change",
						id,
						parentId,
						timestamp: now,
						model: "openai/gpt-5-mini",
						role: "fallback",
						resolvedModelIsFallback: true,
					};
				} else if (kind === "thinking") {
					entry = {
						type: "thinking_level_change",
						id,
						parentId,
						timestamp: now,
						thinkingLevel: pick(["off", "low", "medium", "high"]),
						configured: pick(["auto", "high"]),
					};
				} else if (kind === "mode") {
					entry = {
						type: "mode_change",
						id,
						parentId,
						timestamp: now,
						mode: pick(["none", "plan", "plan_paused"]),
					};
				} else if (kind === "ttsr") {
					entry = {
						type: "ttsr_injection",
						id,
						parentId,
						timestamp: now,
						injectedRules: [pick(["r1", "r2", "r3"])],
					};
				} else if (kind === "pin") {
					entry = {
						type: "credential_pin",
						id,
						parentId,
						timestamp: now,
						provider: "anthropic",
						hash: `h-${i}`,
					};
				} else {
					entry = {
						type: "sampling_change",
						id,
						parentId,
						timestamp: now,
						sampling: { temperature: 0.5 },
						activeLeafId: parentId,
					};
				}
				entries.push(entry);
				if (entry.type !== "sampling_change") {
					branch.push(entry);
					parentId = entry.id;
				}
			}

			// Optional off-branch side entry
			if (branch.length > 0 && rand() < 0.4) {
				entries.push({
					type: "message",
					id: `t${trial}-side`,
					parentId: branch[0]!.id,
					timestamp: now,
					message: { role: "user", content: "abandoned-branch", timestamp: trial * 100 },
				});
			}

			// Kept message + compaction (or broken firstKeptEntryId on 10% of trials)
			const keptId = `t${trial}-kept`;
			const keptEntry: SessionEntry = {
				type: "message",
				id: keptId,
				parentId,
				timestamp: now,
				message: { role: "user", content: "kept-turn", timestamp: trial * 100 + 50 },
			};
			entries.push(keptEntry);
			branch.push(keptEntry);
			parentId = keptId;

			const brokenKept = rand() < 0.1;
			const compEntry: SessionEntry = {
				type: "compaction",
				id: `t${trial}-comp`,
				parentId,
				timestamp: now,
				summary: `summary-${trial}`,
				firstKeptEntryId: brokenKept ? "missing-id" : rand() < 0.2 ? `t${trial}-comp` : keptId,
				tokensBefore: 100_000,
			};
			entries.push(compEntry);
			branch.push(compEntry);
			parentId = compEntry.id;

			const postEntry: SessionEntry = {
				type: "message",
				id: `t${trial}-post`,
				parentId,
				timestamp: now,
				message: createAssistant(`post-${trial}`, 0.03, 20, 10),
			};
			entries.push(postEntry);
			branch.push(postEntry);

			const plan = planPreCompactionArchive(entries, branch);
			if (brokenKept) {
				expect(plan).toBeNull();
				continue;
			}
			if (!plan) continue;
			plannedCount++;

			// Verify active entries form a valid context identical to the unsplit session.
			const beforeCtx = buildSessionContext(entries);
			const afterCtx = buildSessionContext(plan.activeEntries);
			expect(afterCtx.models).toEqual(beforeCtx.models);
			expect(afterCtx.thinkingLevel).toBe(beforeCtx.thinkingLevel);
			expect(afterCtx.mode).toBe(beforeCtx.mode);
			expect(afterCtx.injectedTtsrRules.sort()).toEqual(beforeCtx.injectedTtsrRules.sort());
			expect(afterCtx.messages).toEqual(beforeCtx.messages);

			// Every active entry's parentId is null or present in activeEntries (no dangling parent links).
			const activeIds = new Set(plan.activeEntries.map(e => e.id));
			for (const e of plan.activeEntries) {
				if (e.parentId !== null) expect(activeIds.has(e.parentId)).toBe(true);
			}
		}
		expect(plannedCount).toBeGreaterThan(150);
	});

	it("immediately closes old ColdStore spill fds on archive split even when external holders retain archived messages, and reads archived fields back losslessly", async () => {
		const openColdFdsFor = (dir: string): string[] => {
			if (process.platform !== "linux") return [];
			const found: string[] = [];
			for (const fd of fs.readdirSync("/proc/self/fd")) {
				try {
					const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
					if (target.includes(dir) && target.includes(".omp-cold-")) {
						found.push(`${fd}:${target}`);
					}
				} catch {
					// fd closed concurrently
				}
			}
			return found;
		};

		using dir = TempDir.createSync("omp-cold-release-");
		const sessionDir = path.join(dir.path(), "sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		const mgr = SessionManager.create(dir.path(), sessionDir);
		const retainedMessages: { message: ToolResultMessage; expectedText: string; expectedDetails: unknown }[] = [];

		// Run two consecutive archive splits while retaining strong JS references to every
		// archived ToolResultMessage (simulating TUI scrollback blocks).
		for (let round = 1; round <= 2; round++) {
			for (let i = 0; i < 6; i++) {
				mgr.appendMessage({ role: "user", content: `round-${round}-q-${i}`, timestamp: Date.now() });
				mgr.appendMessage(createAssistant(`round-${round}-a-${i}`, 0.01, 10, 10));
				const expectedText = `round-${round}-payload-${i}-` + "Z".repeat(8_192);
				const expectedDetails = { round, i, blob: "D".repeat(4_096) };
				const toolMsg: ToolResultMessage = {
					role: "toolResult",
					toolCallId: `call-${round}-${i}`,
					toolName: "bash",
					content: [{ type: "text", text: expectedText }],
					details: expectedDetails,
					isError: false,
					timestamp: Date.now(),
				};
				mgr.appendMessage(toolMsg);
				retainedMessages.push({ message: toolMsg, expectedText, expectedDetails });
			}
			const keptId = mgr.appendMessage({
				role: "user",
				content: `round-${round}-kept`,
				timestamp: Date.now(),
			});
			mgr.appendMessage(createAssistant(`round-${round}-kept-a`, 0.01, 10, 10));
			// Compaction triggers #stowColdEntries(), spilling pre-compaction messages into ColdStore.
			mgr.appendCompaction(`summary-${round}`, undefined, keptId, 50_000);
			await mgr.flush();

			const fdsBeforeSplit = openColdFdsFor(sessionDir);
			if (process.platform === "linux") {
				expect(fdsBeforeSplit.length).toBe(1);
			}

			const seg = await mgr.archiveCompactedHistory({ minBytes: 1 });
			expect(seg).not.toBeNull();

			if (process.platform === "linux") {
				const fdsAfterSplit = openColdFdsFor(sessionDir);
				// The old pre-split ColdStore fd must be closed immediately (never pinned by retainedMessages).
				for (const oldFd of fdsBeforeSplit) {
					expect(fdsAfterSplit).not.toContain(oldFd);
				}
				expect(fdsAfterSplit.length).toBeLessThanOrEqual(1);
			}
		}

		// Every externally-retained archived message must still read back byte-identical
		// via lazy archive-backed loading even after its old ColdStore was closed.
		for (const item of retainedMessages) {
			expect(item.message.content).toEqual([{ type: "text", text: item.expectedText }]);
			expect(item.message.details).toEqual(item.expectedDetails);
		}

		// Kept entries on the active session remain intact and readable.
		const activeMessages = buildSessionContext(mgr.getEntries()).messages;
		expect(activeMessages.length).toBeGreaterThan(0);
		await mgr.close();
	});

	it("preserves lossless image and >500k text content, survives moveTo, detaches branched/cloned holders, and unlinks non-unlinked spill files on close()", async () => {
		using dir = TempDir.createSync("omp-cold-edge-cases-");
		const sessionDir = path.join(dir.path(), "sessions");
		const movedDir = path.join(dir.path(), "moved-sessions");
		fs.mkdirSync(sessionDir, { recursive: true });
		fs.mkdirSync(movedDir, { recursive: true });
		const mgr = SessionManager.create(dir.path(), sessionDir);

		const imageData = Buffer.alloc(6_000, 0x42).toString("base64");
		const imageMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "img-call",
			toolName: "read",
			content: [
				{ type: "text", text: "image-result-" + "I".repeat(4_096) },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			isError: false,
			timestamp: Date.now(),
		};
		const hugeText = "H".repeat(520_000);
		const hugeMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "huge-call",
			toolName: "bash",
			content: [{ type: "text", text: hugeText }],
			isError: false,
			timestamp: Date.now(),
		};
		const plainText = "plain-survives-move-" + "M".repeat(8_192);
		const plainMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "plain-call",
			toolName: "bash",
			content: [{ type: "text", text: plainText }],
			isError: false,
			timestamp: Date.now(),
		};

		const rootId = mgr.appendMessage({ role: "user", content: "start", timestamp: Date.now() });
		mgr.appendMessage(createAssistant("a0", 0.01, 10, 10));
		mgr.appendMessage(imageMsg);
		mgr.appendMessage(hugeMsg);
		mgr.appendMessage(plainMsg);

		// Create a stowed side branch, clone the session, then drop the side branch via createBranchedSession.
		mgr.branch(rootId);
		const sideText = "side-branch-payload-" + "S".repeat(9_000);
		const sideMsg: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "side-call",
			toolName: "bash",
			content: [{ type: "text", text: sideText }],
			isError: false,
			timestamp: Date.now(),
		};
		mgr.appendMessage(sideMsg);

		// Return to main leaf, compact to stow all pre-compaction messages + side branch.
		const mainLeaf = mgr.getEntries().find(e => e.type === "message" && e.message === plainMsg)!.id;
		mgr.branch(mainLeaf);
		const keptId = mgr.appendMessage({ role: "user", content: "kept", timestamp: Date.now() });
		mgr.appendMessage(createAssistant("kept-a", 0.01, 10, 10));
		mgr.appendCompaction("summary", undefined, keptId, 50_000);
		await mgr.flush();

		const cloned = mgr.cloneCurrentSession();
		const branched = mgr.createBranchedSession(mgr.getLeafId()!);
		expect(branched).toBeDefined();

		// Now archive on the original manager: closes oldCold, rebinding lossless archived fields
		// and materializing image/huge/side-branch holders automatically.
		const seg = await mgr.archiveCompactedHistory({ minBytes: 1 });
		expect(seg).not.toBeNull();

		// Move session before reading plainMsg so dynamic archive path resolution is exercised.
		await mgr.moveTo(dir.path(), movedDir);

		// Image content must NOT have become a blob:sha256:... ref.
		expect(imageMsg.content).toEqual([
			{ type: "text", text: "image-result-" + "I".repeat(4_096) },
			{ type: "image", data: imageData, mimeType: "image/png" },
		]);
		// Oversize >500k text must NOT have been truncated by persistence.
		expect(hugeMsg.content).toEqual([{ type: "text", text: hugeText }]);
		// Plain archived message must read cleanly after moveTo() without ENOENT.
		expect(plainMsg.content).toEqual([{ type: "text", text: plainText }]);
		// Side-branch message and cloned session entries must still read cleanly after oldCold.close().
		expect(sideMsg.content).toEqual([{ type: "text", text: sideText }]);
		expect(JSON.stringify(cloned.getEntries())).toContain(sideText);

		// Non-unlinked spill file (simulated unlink failure, as on Windows) must be removed by close().
		const winDir = path.join(dir.path(), "win-sim");
		fs.mkdirSync(winDir, { recursive: true });
		const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementationOnce(() => {
			throw new Error("EPERM simulated unlink-open failure");
		});
		const store = ColdStore.open(winDir)!;
		unlinkSpy.mockRestore();
		expect(fs.readdirSync(winDir).filter(name => name.startsWith(".omp-cold-")).length).toBe(1);
		store.close();
		expect(fs.readdirSync(winDir).filter(name => name.startsWith(".omp-cold-")).length).toBe(0);

		await mgr.close();
	});
});
