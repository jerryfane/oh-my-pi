import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { classifyAgentType } from "@oh-my-pi/omp-stats/parser";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { ARCHIVE_DIR, RESERVED_AGENT_IDS } from "@oh-my-pi/pi-coding-agent/session/artifacts-dir-entries";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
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
import { getLatestTodoPhasesFromEntries } from "@oh-my-pi/pi-coding-agent/tools/todo";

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
});
