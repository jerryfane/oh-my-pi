import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { loadSessionFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";

function createAssistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-4-6",
		usage: {
			input: 100,
			output: 40,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 140,
			cost: { input: 0.02, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.04 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

describe("SessionManager rewrite & recovery regressions", () => {
	it("recovers from a transient append failure by appending only the unsaved tail without rewriting the whole file", async () => {
		using dir = TempDir.createSync("omp-append-only-recovery-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		let oldEntrySerializations = 0;
		const sentinel = {
			toJSON() {
				oldEntrySerializations++;
				return { probe: "old-prefix" };
			},
		};
		manager.appendMessage(createAssistant("seed-assistant"));
		manager.appendCustomEntry("prefix-probe", sentinel);
		await manager.flush();
		await manager.close();

		const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
		const probeEntry = reopened
			.getEntriesView()
			.find(entry => entry.type === "custom" && entry.customType === "prefix-probe");
		expect(probeEntry).toBeDefined();
		(probeEntry as { data?: unknown }).data = sentinel;
		oldEntrySerializations = 0;

		const rewriteSpy = spyOn(storage, "writeLinesSync");
		const origOpenWriter = storage.openWriter.bind(storage);
		let failWrites = true;
		const openSpy = spyOn(storage, "openWriter").mockImplementation((filePath, opts) => {
			const writer = origOpenWriter(filePath, opts);
			const origAppendSync = writer.appendSync?.bind(writer);
			if (origAppendSync) {
				writer.appendSync = (chunk: string) => {
					if (failWrites) {
						throw Object.assign(new Error("ENOSPC: transient write outage"), { code: "ENOSPC" });
					}
					return origAppendSync(chunk);
				};
			}
			return writer;
		});

		try {
			reopened.appendMessage({ role: "user", content: "unsaved-1", timestamp: Date.now() });
			reopened.appendMessage({ role: "user", content: "unsaved-2", timestamp: Date.now() });
			expect(reopened.getPersistenceStatus().failing).toBe(true);

			// Restore writes and recover: must append only the unsaved tail, with zero full-file rewrites.
			failWrites = false;
			expect(reopened.retryPersistenceNow()).toBe(true);
			expect(reopened.getPersistenceStatus().failing).toBe(false);
			expect(rewriteSpy).toHaveBeenCalledTimes(0);
			expect(oldEntrySerializations).toBe(0);
		} finally {
			openSpy.mockRestore();
			rewriteSpy.mockRestore();
			await reopened.close();
		}

		const loaded = await loadSessionFile(sessionFile, storage);
		const contents = loaded.entries
			.filter(e => e.type === "message" && e.message.role === "user")
			.map(e => (e.type === "message" && e.message.role === "user" ? e.message.content : ""));
		expect(contents).toEqual(["unsaved-1", "unsaved-2"]);
	});

	it("falls back to a streaming full rewrite if a partial/torn write changed the on-disk file size", async () => {
		using dir = TempDir.createSync("omp-torn-tail-recovery-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;
		manager.appendMessage(createAssistant("seed"));
		await manager.flush();

		const rewriteSpy = spyOn(storage, "writeLinesSync");
		const origOpenWriter = storage.openWriter.bind(storage);
		let simulateTornOnce = true;
		const openSpy = spyOn(storage, "openWriter").mockImplementation((filePath, opts) => {
			const writer = origOpenWriter(filePath, opts);
			const origAppendSync = writer.appendSync?.bind(writer);
			if (origAppendSync) {
				writer.appendSync = (chunk: string) => {
					if (simulateTornOnce) {
						simulateTornOnce = false;
						// Simulate a torn partial write left on disk before failing.
						fs.appendFileSync(sessionFile, '{"type":"message","trun');
						throw Object.assign(new Error("ENOSPC: torn write"), { code: "ENOSPC" });
					}
					return origAppendSync(chunk);
				};
			}
			return writer;
		});

		try {
			await manager.close();
			const reopened = await SessionManager.open(sessionFile, dir.path(), storage);
			reopened.appendMessage({ role: "user", content: "after-torn", timestamp: Date.now() });
			expect(reopened.getPersistenceStatus().failing).toBe(true);

			// Recovery sees size mismatch -> falls back to full streaming rewrite (with conflict repair) -> clean valid JSONL!
			expect(reopened.retryPersistenceNow()).toBe(true);
			expect(rewriteSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
			await reopened.close();
		} finally {
			openSpy.mockRestore();
			rewriteSpy.mockRestore();
		}

		const loaded = await loadSessionFile(sessionFile, storage);
		expect(loaded.malformedRecords).toBe(0);
		expect(fs.readFileSync(sessionFile, "utf8")).toContain("after-torn");
	});

	it("streams async rewriteEntries lazily while yielding to the event loop", async () => {
		using dir = TempDir.createSync("omp-stream-yield-");
		const storage = new FileSessionStorage(dir.path());
		const manager = SessionManager.create(dir.path(), dir.path(), storage);
		const sessionFile = manager.getSessionFile()!;

		const bigChunk = "a".repeat(32 * 1024);
		manager.appendMessage(createAssistant("seed"));
		for (let i = 0; i < 160; i++) {
			manager.appendMessage({
				role: "toolResult",
				toolCallId: `tc-${i}`,
				toolName: "bash",
				content: [{ type: "text", text: `${i}:${bigChunk}` }],
				isError: false,
				timestamp: Date.now(),
			});
		}
		await manager.flush();

		let receivedIterable = false;
		let receivedArray = false;
		const origAtomic = storage.writeLinesAtomic.bind(storage);
		const atomicSpy = spyOn(storage, "writeLinesAtomic").mockImplementation(async (filePath, lines, options) => {
			receivedIterable = typeof lines[Symbol.iterator] === "function";
			receivedArray = Array.isArray(lines);
			return origAtomic(filePath, lines, options);
		});

		let timerTicks = 0;
		const timer = setInterval(() => {
			timerTicks++;
		}, 5);
		try {
			await manager.rewriteEntries();
		} finally {
			clearInterval(timer);
			atomicSpy.mockRestore();
			await manager.close();
		}

		expect(receivedIterable).toBe(true);
		expect(receivedArray).toBe(false);
		expect(timerTicks).toBeGreaterThanOrEqual(1);
		const loaded = await loadSessionFile(sessionFile, storage);
		expect(loaded.malformedRecords).toBe(0);
		expect(loaded.entries.length).toBe(162); // header + seed + 160 toolResults
	});
});
