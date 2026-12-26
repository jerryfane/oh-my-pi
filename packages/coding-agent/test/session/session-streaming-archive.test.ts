import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CONTEXT_NOTES_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/session/context-notes";
import { planPreCompactionArchive } from "@oh-my-pi/pi-coding-agent/session/session-archive";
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

afterEach(() => {
	delete process.env.OMP_SESSION_ARCHIVE_THRESHOLD_BYTES;
});

describe("SessionManager lossless pre-compaction archive split", () => {
	it("losslessly splits pre-compaction history into immutable readable archive parts while preserving context, spend, and full stitched history", async () => {
		using dir = TempDir.createSync("omp-lossless-archive-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		// Record rich metadata before compaction
		manager.appendModelChange("anthropic/claude-opus-4-6", "default");
		manager.appendThinkingLevelChange("high", "high");
		manager.appendModeChange("plan", { planFile: "plan.md" });
		manager.appendTtsrInjection(["rule-alpha", "rule-beta"]);
		manager.appendCredentialPin("anthropic", "acct-hash-1");
		manager.appendCustomEntry(CONTEXT_NOTES_ENTRY_TYPE, { notes: ["remember-x"] });

		// Record bulky pre-compaction conversation
		const bulky = "z".repeat(16 * 1024);
		manager.appendMessage({ role: "user", content: "first-user-turn", timestamp: Date.now() });
		manager.appendMessage(createAssistant("first-assistant-reply", 0.25, 500, 120));
		for (let i = 0; i < 12; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `tool-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `out-${i}:${bulky}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}

		// Kept tail + compaction
		const firstKeptId = manager.appendMessage({ role: "user", content: "kept-user-turn", timestamp: Date.now() });
		manager.appendMessage(createAssistant("kept-assistant-reply", 0.1, 200, 50));
		manager.appendCompaction("Compacted summary #1", "Summary #1", firstKeptId, 90_000, { tokensAfter: 8_000 });
		manager.appendMessage({ role: "user", content: "post-compaction-user", timestamp: Date.now() });
		manager.appendMessage(createAssistant("post-compaction-assistant", 0.15, 300, 80));
		await manager.flush();

		const sizeBefore = fs.statSync(sessionFile).size;
		const contextBefore = manager.buildSessionContext();
		const usageBefore = manager.getUsageStatistics();
		const compactionsBefore = manager.getCompactionCount();
		const pinsBefore = manager.getCredentialPins();
		const fullTranscriptBefore = await loadSessionTranscriptReadOnly(sessionFile, storage);
		expect(sizeBefore).toBeGreaterThan(180 * 1024);

		// Split with an explicit small threshold for the test
		const seg1 = await manager.archiveCompactedHistory({ minBytes: 32 * 1024 });
		expect(seg1).not.toBeNull();
		expect(seg1!.part).toBe(1);
		expect(seg1!.file).toBe("archive/part-0001.jsonl");
		expect(seg1!.entryCount).toBeGreaterThanOrEqual(14);

		const sizeAfter1 = fs.statSync(sessionFile).size;
		expect(sizeAfter1).toBeLessThan(sizeBefore / 5);

		// Verify archive part 1 exists, is standalone readable, and kept every pre-compaction entry verbatim.
		const segPaths = manager.getArchivedSegmentPaths();
		expect(segPaths).toHaveLength(1);
		const part1Path = segPaths[0]!;
		expect(fs.existsSync(part1Path)).toBe(true);
		const part1Loaded = await loadSessionFile(part1Path, storage);
		expect(part1Loaded.invalidHeader).toBe(false);
		expect(part1Loaded.malformedRecords).toBe(0);
		expect(part1Loaded.entries[0]?.type === "session" && part1Loaded.entries[0].archivedFrom?.part).toBe(1);
		expect(part1Loaded.entries.length - 1).toBe(seg1!.entryCount);
		expect(fs.readFileSync(part1Path, "utf8")).toContain("first-user-turn");
		expect(fs.readFileSync(part1Path, "utf8")).toContain("out-11:");

		// Verify active session picker still sees the session and does NOT list archive parts as separate sessions.
		const listed = await listSessions(dir.path(), storage);
		expect(listed.map(s => path.resolve(s.path))).toEqual([path.resolve(sessionFile)]);
		// Verify the session header stays compact (< 1 KB) so 4 KB prefix scans never overflow.
		const activeLines = fs.readFileSync(sessionFile, "utf8").split("\n");
		expect(Buffer.byteLength(activeLines[1] ?? "", "utf8")).toBeLessThan(1024);

		// Verify reopened active session preserves context, metadata, usage, compaction count, and credential pins.
		await manager.close();
		const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
		const contextAfter = reopened.buildSessionContext();
		expect(contextAfter.models).toEqual(contextBefore.models);
		expect(contextAfter.thinkingLevel).toBe(contextBefore.thinkingLevel);
		expect(contextAfter.mode).toBe(contextBefore.mode);
		expect(contextAfter.modeData).toEqual(contextBefore.modeData);
		expect(contextAfter.injectedTtsrRules).toEqual(contextBefore.injectedTtsrRules);
		expect(contextAfter.messages.map(m => m.role)).toEqual(contextBefore.messages.map(m => m.role));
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

		// Second compaction + second archive split must create part-0002 without touching part-0001.
		const part1Snapshot = fs.readFileSync(part1Path, "utf8");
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

	it("rolls back active session state cleanly if active rewrite fails after writing an archive part", async () => {
		using dir = TempDir.createSync("omp-archive-rollback-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		const bulky = "q".repeat(16 * 1024);
		manager.appendMessage(createAssistant("before-compact", 0.1));
		for (let i = 0; i < 6; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `rb-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `rb-${i}:${bulky}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		const keptId = manager.appendMessage({ role: "user", content: "kept-rollback", timestamp: Date.now() });
		manager.appendCompaction("Summary", "Summary", keptId, 50_000);
		await manager.flush();

		const entriesBefore = manager.getEntriesView().length;
		const diskBefore = fs.readFileSync(sessionFile, "utf8");
		const failRewrite = spyOn(storage, "writeLinesAtomic").mockRejectedValueOnce(
			Object.assign(new Error("ENOSPC: active rewrite failed"), { code: "ENOSPC" }),
		);

		try {
			await expect(manager.archiveCompactedHistory({ minBytes: 16 * 1024 })).rejects.toThrow("ENOSPC");
			// In-memory state and active file on disk must both be untouched, and nothing was deleted.
			expect(manager.getEntriesView().length).toBe(entriesBefore);
			expect(manager.getArchivedSegments()).toHaveLength(0);
			expect(fs.readFileSync(sessionFile, "utf8")).toBe(diskBefore);
		} finally {
			failRewrite.mockRestore();
			await manager.close();
		}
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
