import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Usage } from "@oh-my-pi/pi-ai";
import { classifyAgentType, getSessionEntry, listSessionFiles, parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import { nextArchivePartNumber, resolveArchivedSegmentPath } from "@oh-my-pi/pi-coding-agent/session/session-archive";
import {
	loadEntriesFromFile,
	loadSessionEntriesWithArchives,
	loadSessionTranscriptReadOnly,
} from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { encodeSeekableZstd, SeekableZstdError, TempDir } from "@oh-my-pi/pi-utils";

function makeUsage(cost: number): Usage {
	return {
		input: 120,
		output: 40,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 160,
		cost: { input: cost / 2, output: cost / 2, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

function makeAssistant(text: string, cost: number, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		usage: makeUsage(cost),
		stopReason: "stop",
		timestamp,
	};
}

describe("seekable-zstd archive part readers", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-zstd-archive-");
	});

	afterEach(() => {
		tempDir.removeSync();
	});

	async function createArchivedSession(): Promise<{
		sessionFile: string;
		storage: FileSessionStorage;
		manager: SessionManager;
		plainPartPath: string;
		fullTranscriptBefore: AgentMessage[];
		stitchedIdsBefore: string[];
	}> {
		const storage = new FileSessionStorage(tempDir.path());
		const manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
		const big = "synthetic-turn-content-".repeat(250);
		let ts = 1_770_000_000_000;
		for (let i = 0; i < 10; i++) {
			manager.appendMessage({ role: "user", content: `prompt ${i}: ${big}`, timestamp: ts++ });
			manager.appendMessage(makeAssistant(`reply ${i}: ${big}`, 0.01, ts++));
		}
		const keepId = manager.appendMessage({ role: "user", content: "post-compaction prompt", timestamp: ts++ });
		manager.appendCompaction("compaction summary", "summary", keepId, 5000);
		manager.appendMessage(makeAssistant("post-compaction reply", 0.02, ts++));
		await manager.flush();

		const sessionFile = manager.getSessionFile()!;
		const fullTranscriptBefore = await loadSessionTranscriptReadOnly(sessionFile, storage);
		const seg = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg).not.toBeNull();
		const plainPartPath = resolveArchivedSegmentPath(sessionFile, seg!)!;
		expect(plainPartPath.endsWith(".jsonl")).toBe(true);
		const stitchedBefore = await loadSessionEntriesWithArchives(sessionFile, storage);
		return {
			sessionFile,
			storage,
			manager,
			plainPartPath,
			fullTranscriptBefore,
			stitchedIdsBefore: stitchedBefore.entries.map(e => e.id),
		};
	}

	it("reads seekable .jsonl.zst archive parts across frame boundaries, supports ColdStore offsets, forks, and moveTo()", async () => {
		const { sessionFile, storage, manager, plainPartPath, fullTranscriptBefore, stitchedIdsBefore } =
			await createArchivedSession();

		// Capture an archived message object still held in memory (with ColdStore lazy getter)
		// by reading the plain part bytes before replacing it with a small-frame seekable .jsonl.zst.
		const plainBytes = fs.readFileSync(plainPartPath);
		const zstPartPath = `${plainPartPath}.zst`;
		// 4 KiB frames guarantee individual JSONL entries span multiple frames.
		fs.writeFileSync(zstPartPath, encodeSeekableZstd(plainBytes, { frameSize: 4096, level: 3 }));

		// While BOTH .jsonl and .jsonl.zst exist: plain .jsonl wins (contract rule) and stats does not double-count.
		const seg = manager.getArchivedSegments()[0]!;
		expect(resolveArchivedSegmentPath(sessionFile, seg)).toBe(plainPartPath);
		expect(resolveArchivedSegmentPath(sessionFile, { file: `${seg.file}.zst` })).toBe(plainPartPath);
		const listedDual = await listSessionFiles(tempDir.path());
		expect(listedDual.filter(p => p.includes("part-0001"))).toEqual([plainPartPath]);

		// Remove plain .jsonl -> readers transparently resolve and decode part-0001.jsonl.zst.
		fs.unlinkSync(plainPartPath);
		expect(resolveArchivedSegmentPath(sessionFile, seg)).toBe(zstPartPath);
		expect(await nextArchivePartNumber(path.dirname(zstPartPath), undefined)).toBe(2);

		// Full stitched history & transcript (`history://` / `session://`) match plain byte-for-byte.
		const stitchedZst = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(stitchedZst.archivedSegmentCount).toBe(1);
		expect(stitchedZst.entries.map(e => e.id)).toEqual(stitchedIdsBefore);
		const transcriptZst = await loadSessionTranscriptReadOnly(sessionFile, storage);
		expect(transcriptZst).toEqual(fullTranscriptBefore);

		// Direct stats parser & entry lookup work on part-0001.jsonl.zst, matching plain stats and supporting immutable cursor resume.
		expect(classifyAgentType(zstPartPath)).toBe(classifyAgentType(plainPartPath));
		const listedZst = await listSessionFiles(tempDir.path());
		expect(listedZst.filter(p => p.includes("part-0001"))).toEqual([zstPartPath]);

		const parsed1 = await parseSessionFile(zstPartPath, 0);
		expect(parsed1.stats.length).toBeGreaterThan(0);
		expect(parsed1.parserState?.offset).toBe(fs.statSync(zstPartPath).size);
		// Second sync with unchanged state is an O(1) no-op.
		const parsed2 = await parseSessionFile(zstPartPath, parsed1.newOffset, parsed1.parserState);
		expect(parsed2.stats).toHaveLength(0);
		expect(parsed2.reset).toBe(false);

		const firstArchivedId = stitchedIdsBefore[0]!;
		const lookedUp = await getSessionEntry(zstPartPath, firstArchivedId);
		expect(lookedUp).not.toBeNull();
		expect("id" in lookedUp! && lookedUp.id).toBe(firstArchivedId);

		// A fork created without copying artifacts keeps resolving the parent's compressed part even after moveTo().
		const dirB = TempDir.createSync("@omp-zstd-move-");
		try {
			const storageB = new FileSessionStorage(dirB.path());
			await manager.moveTo(dirB.path(), dirB.path());
			const movedFile = manager.getSessionFile()!;
			expect(movedFile.startsWith(dirB.path())).toBe(true);
			expect(manager.getArchivedSegments()[0]?.sourceSessionFile).toBe(movedFile);
			const forkFile = manager.createBranchedSession(manager.getLeafId()!, { copyArtifacts: false });
			expect(forkFile).toBeDefined();
			const stitchedFork = await loadSessionEntriesWithArchives(forkFile!, storageB);
			expect(stitchedFork.archivedSegmentCount).toBe(1);
			expect(stitchedFork.entries.map(e => e.id)).toEqual(stitchedIdsBefore);
		} finally {
			dirB.removeSync();
		}

		await manager.close();
	});

	it("reads ColdStore lazily-rebound archived fields transparently after plain part is replaced by seekable .jsonl.zst", async () => {
		const storage = new FileSessionStorage(tempDir.path());
		const manager = SessionManager.create(tempDir.path(), tempDir.path(), storage);
		const huge = "cold-store-frame-crossing-payload-".repeat(600); // ~20 KiB > cold threshold
		let ts = 1_770_000_100_000;
		const retainedMessages: AssistantMessage[] = [];
		for (let i = 0; i < 6; i++) {
			manager.appendMessage({ role: "user", content: `user ${i}: ${huge}`, timestamp: ts++ });
			const msg = makeAssistant(`assistant ${i}: ${huge}`, 0.01, ts++);
			retainedMessages.push(msg);
			manager.appendMessage(msg);
		}
		const keepId = manager.appendMessage({ role: "user", content: "tail user", timestamp: ts++ });
		manager.appendCompaction("summary", "short", keepId, 4000);
		manager.appendMessage(makeAssistant("tail reply", 0.02, ts++));
		await manager.flush();

		const sessionFile = manager.getSessionFile()!;
		const seg = await manager.archiveCompactedHistory({ minBytes: 16 * 1024 });
		expect(seg).not.toBeNull();
		const plainPartPath = resolveArchivedSegmentPath(sessionFile, seg!)!;
		const plainBytes = fs.readFileSync(plainPartPath);
		const zstPartPath = `${plainPartPath}.zst`;
		// 4 KiB frames force every ~20 KiB message to span ~5 zstd frames.
		fs.writeFileSync(zstPartPath, encodeSeekableZstd(plainBytes, { frameSize: 4096, level: 3 }));
		fs.unlinkSync(plainPartPath);

		// Reading retained archived messages exercises ColdStore -> readArchiveMessageField -> readSeekableZstdRangeSync!
		for (let i = 0; i < retainedMessages.length; i++) {
			const block = retainedMessages[i]!.content[0];
			expect(block?.type).toBe("text");
			expect(block?.type === "text" ? block.text : "").toBe(`assistant ${i}: ${huge}`);
		}
		await manager.close();
	});

	it("rejects non-seekable or damaged .jsonl.zst directly and recovers gracefully when stitching full history", async () => {
		const { sessionFile, storage, manager, plainPartPath } = await createArchivedSession();
		const plainBytes = fs.readFileSync(plainPartPath);
		const zstPartPath = `${plainPartPath}.zst`;

		// Case 1: plain non-seekable zstd file (no seek table) -> rejected directly, skipped cleanly during stitch.
		fs.writeFileSync(zstPartPath, Buffer.from(Bun.zstdCompressSync(plainBytes)));
		fs.unlinkSync(plainPartPath);
		await expect(loadEntriesFromFile(zstPartPath, storage)).rejects.toBeInstanceOf(SeekableZstdError);

		const recovered = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(recovered.archivedSegmentCount).toBe(0);
		// Active post-compaction tail entries still loaded cleanly.
		expect(recovered.entries.some(e => e.type === "compaction")).toBe(true);

		// Case 2: corrupted frame inside seekable .jsonl.zst -> rejected directly, skipped cleanly during stitch.
		const validZst = Buffer.from(encodeSeekableZstd(plainBytes, { frameSize: 4096 }));
		validZst[12] ^= 0xff;
		validZst[13] ^= 0x55;
		fs.writeFileSync(zstPartPath, validZst);
		await expect(loadEntriesFromFile(zstPartPath, storage)).rejects.toBeInstanceOf(SeekableZstdError);
		await expect(parseSessionFile(zstPartPath, 0)).rejects.toBeInstanceOf(SeekableZstdError);

		const recovered2 = await loadSessionEntriesWithArchives(sessionFile, storage);
		expect(recovered2.archivedSegmentCount).toBe(0);
		expect(recovered2.entries.some(e => e.type === "compaction")).toBe(true);

		await manager.close();
	});
});
