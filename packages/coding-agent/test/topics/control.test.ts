/**
 * Contract: the topics control socket is an owner-only door that a host
 * opens with its per-launch token and that reaches topics, nothing else.
 * Extensions read the endpoint from omp's own state, never from the event
 * bus, which only says that it changed; startup clears what crashed runs left.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { RpcSubagentMessagesResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import {
	currentTopicsControl,
	MAX_REQUEST_BYTES,
	MIN_TOKEN_LENGTH,
	offerSessionTopicsControl,
	offerTopicsControl,
	startTopicsControl,
	TOPICS_CONTROL_CHANNEL,
	TOPICS_CONTROL_PROTOCOL,
	TOPICS_CONTROL_REQUEST_CHANNEL,
	TopicsControlFramer,
	type ControlFrameEvent,
	type TopicsControlEndpoint,
} from "@oh-my-pi/pi-coding-agent/topics/control";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TopicsError, type TopicsErrorCode } from "@oh-my-pi/pi-coding-agent/topics/suggestions";
import type { StartFailedChange, TopicChange, TopicsHost } from "@oh-my-pi/pi-coding-agent/topics/host";
import type { WorkerChange } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";

const TOKEN = "s3cret-token-0123456789abcdefghijklmnop";
/** A transcript page larger than one socket write, to prove replies are not cut off. */
const BIG_TEXT = "x".repeat(3 * 1024 * 1024);

function fakeHost(sent: Array<{ id: string; message: string }>): TopicsHost {
	const listeners = new Set<(change: WorkerChange) => void>();
	return {
		list: () => [
			{ id: "Diokan", title: "Diokan", state: "idle", turns: 1, queued: 0, createdAt: 1, lastActivityAt: 2 },
		],
		create: async () => ({ id: "New" }),
		async send(id, message) {
			sent.push({ id, message });
			for (const listener of listeners)
				listener({ id, ownerId: "Main", parentSessionId: "p", reason: "turn-started" });
			return { id, mode: "turn" };
		},
		read: async () =>
			({ messages: [{ role: "assistant", content: BIG_TEXT }] }) as unknown as RpcSubagentMessagesResult,
		close: async () => {},
		reopen: async () => {},
		rename: async () => {},
		restore: async () => 0,
		suggestions: () => [],
		suggestionBoard: () => ({ open: [], dismissed: [] }),
		suggest: () => {
			throw new Error("not in this fake");
		},
		acceptSuggestion: async () => ({ topicId: "New", alreadyAccepted: false }),
		dismissSuggestion: async () => ({ alreadyDismissed: false }),
		organise: async () => ({ queued: false }),
		onChange(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose: () => {},
	};
}

/** Minimal line client: send frames or raw bytes, collect parsed reply frames. */
async function connect(socketPath: string): Promise<{
	send: (frame: object) => void;
	writeRaw: (bytes: Uint8Array) => void;
	next: () => Promise<Record<string, unknown>>;
	closed: Promise<void>;
	end: () => void;
}> {
	const frames: Record<string, unknown>[] = [];
	const waiters: Array<(frame: Record<string, unknown>) => void> = [];
	const closed = Promise.withResolvers<void>();
	let buffer = "";
	const pendingWrites: Uint8Array[] = [];
	const flushWrites = (sock: { write(data: Uint8Array): number }): void => {
		while (pendingWrites.length > 0) {
			const head = pendingWrites[0]!;
			const written = sock.write(head);
			if (written <= 0) return;
			if (written < head.length) {
				pendingWrites[0] = head.subarray(written);
				return;
			}
			pendingWrites.shift();
		}
	};
	const socket = await Bun.connect({
		unix: socketPath,
		socket: {
			data(_socket, chunk) {
				buffer += chunk.toString("utf8");
				let newline = buffer.indexOf("\n");
				while (newline >= 0) {
					const frame = JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>;
					buffer = buffer.slice(newline + 1);
					newline = buffer.indexOf("\n");
					const waiter = waiters.shift();
					if (waiter) waiter(frame);
					else frames.push(frame);
				}
			},
			drain(sock) {
				flushWrites(sock);
			},
			close() {
				closed.resolve();
			},
		},
	});
	const writeRaw = (bytes: Uint8Array): void => {
		pendingWrites.push(bytes);
		flushWrites(socket);
	};
	return {
		send: frame => writeRaw(Buffer.from(`${JSON.stringify(frame)}\n`, "utf8")),
		writeRaw,
		next: () => {
			const queued = frames.shift();
			if (queued) return Promise.resolve(queued);
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			waiters.push(resolve);
			return promise;
		},
		closed: closed.promise,
		end: () => socket.end(),
	};
}

describe("topics control socket", () => {
	let tempDir: TempDir;
	let socketPath: string;
	let stop: (() => void) | undefined;
	let sent: Array<{ id: string; message: string }>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@omp-topics-control-");
		socketPath = path.join(tempDir.path(), "control.sock");
		sent = [];
		const host = fakeHost(sent);
		stop = await startTopicsControl({ path: socketPath, token: TOKEN, topics: async () => host, helloTimeoutMs: 50 });
	});

	afterEach(() => {
		stop?.();
		tempDir.removeSync();
	});

	it("creates the socket readable and writable by its owner only", () => {
		expect(fs.statSync(socketPath).mode & 0o777).toBe(0o600);
	});

	it("refuses a client with the wrong token and closes the connection", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: "wrong" });
		expect(await client.next()).toEqual({ type: "error", error: "Unauthorized." });
		await client.closed;
		expect(sent).toEqual([]);
	});

	it("refuses commands sent before the hello", async () => {
		const client = await connect(socketPath);
		client.send({ id: "1", type: "topics_send", topicId: "Diokan", message: "hi" });
		expect(await client.next()).toEqual({ type: "error", error: "Unauthorized." });
		await client.closed;
		expect(sent).toEqual([]);
	});

	it("serves topic commands and change events after the hello, and nothing else", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		expect(await client.next()).toMatchObject({ type: "hello", protocol: TOPICS_CONTROL_PROTOCOL });

		client.send({ id: "1", type: "topics_list" });
		expect(await client.next()).toMatchObject({ id: "1", success: true, data: { topics: [{ id: "Diokan" }] } });

		client.send({ id: "2", type: "subscribe" });
		expect(await client.next()).toMatchObject({ id: "2", success: true });
		client.send({ id: "3", type: "topics_send", topicId: "Diokan", message: "status?" });
		const replies = [await client.next(), await client.next()];
		expect(replies).toContainEqual(expect.objectContaining({ type: "topic_update" }));
		expect(replies).toContainEqual(
			expect.objectContaining({ id: "3", success: true, data: { topicId: "Diokan", mode: "turn" } }),
		);
		expect(sent).toEqual([{ id: "Diokan", message: "status?" }]);

		client.send({ id: "4", type: "prompt", message: "do something in the main session" });
		expect(await client.next()).toMatchObject({ id: "4", success: false, error: "Unknown command." });
		client.end();
	});

	it("refuses a mistyped topics command instead of reporting success", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();
		client.send({ id: "typo", type: "topics_clsoe", topicId: "Diokan" });
		expect(await client.next()).toMatchObject({ id: "typo", success: false, error: "Unknown command." });
		client.end();
	});

	it("answers a command whose host lookup throws, and keeps serving the connection", async () => {
		stop?.();
		let failures = 1;
		const host = fakeHost(sent);
		stop = await startTopicsControl({
			path: socketPath,
			token: TOKEN,
			topics: async () => {
				if (failures-- > 0) throw new Error("restore failed");
				return host;
			},
		});
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();
		client.send({ id: "1", type: "topics_list" });
		expect(await client.next()).toEqual({
			id: "1",
			type: "response",
			command: "topics_list",
			success: false,
			error: "restore failed",
		});
		client.send({ id: "2", type: "topics_list" });
		expect(await client.next()).toMatchObject({ id: "2", success: true, data: { topics: [{ id: "Diokan" }] } });
		client.end();
	});

	it("streams a seeded topic that could not start as one topic_update frame (#19 review)", async () => {
		stop?.();
		const listeners = new Set<(change: TopicChange) => void>();
		const failed: StartFailedChange = {
			id: "Diokan",
			ownerId: "Main",
			parentSessionId: "p",
			reason: "start-failed",
			suggestionId: "sg_1",
			code: "seed_too_large",
			tokens: 6329,
			limit: 3400,
			noteWritten: true,
		};
		const host: TopicsHost = {
			...fakeHost(sent),
			onChange(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		stop = await startTopicsControl({ path: socketPath, token: TOKEN, topics: async () => host });
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();
		client.send({ id: "1", type: "subscribe" });
		expect(await client.next()).toMatchObject({ id: "1", success: true });
		for (const listener of listeners) listener(failed);
		client.send({ id: "2", type: "topics_list" });
		expect([await client.next(), await client.next()]).toEqual([
			{ type: "topic_update", change: failed },
			expect.objectContaining({ id: "2", success: true }),
		]);
		client.end();
	});

	it("carries code next to error on refusals with a machine-readable reason", async () => {
		stop?.();
		const refusals: Record<string, TopicsErrorCode> = {
			accept: "suggestion_not_found",
			dismiss: "already_accepted",
			seed: "invalid_message_ids",
			organise: "organise_running",
		};
		const host: TopicsHost = {
			...fakeHost(sent),
			acceptSuggestion: async () => {
				throw new TopicsError(refusals.accept!, "Unknown suggestion: sg_x");
			},
			dismissSuggestion: async () => {
				throw new TopicsError(refusals.dismiss!, "Suggestion sg_x was already accepted.");
			},
			create: async () => {
				throw new TopicsError(refusals.seed!, "Not user or assistant text messages: e1.");
			},
			organise: async () => {
				throw new TopicsError(refusals.organise!, "An Organise turn is already queued or running.");
			},
		};
		let enabled = true;
		stop = await startTopicsControl({
			path: socketPath,
			token: TOKEN,
			topics: async () => (enabled ? host : undefined),
		});
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();
		const frames: Record<string, object> = {
			accept: { type: "topics_accept_suggestion", suggestionId: "sg_x", by: "owner" },
			dismiss: { type: "topics_dismiss_suggestion", suggestionId: "sg_x", by: "owner" },
			seed: { type: "topics_new", title: "T", message: "m", seedMessageIds: ["e1"] },
			organise: { type: "topics_organise", by: "owner" },
		};
		for (const [id, frame] of Object.entries(frames)) {
			client.send({ id, ...frame });
			expect(await client.next()).toMatchObject({
				id,
				success: false,
				code: refusals[id],
				error: expect.any(String),
			});
		}
		client.send({ id: "plain", type: "topics_send", topicId: "Diokan", message: "" });
		const plain = await client.next();
		expect(plain).toMatchObject({ id: "plain", success: false, error: "`message` must be a non-empty string." });
		expect(plain).not.toHaveProperty("code");

		enabled = false;
		client.send({ id: "off", type: "topics_list" });
		expect(await client.next()).toEqual({
			id: "off",
			type: "response",
			command: "topics_list",
			success: false,
			error: "Topics are disabled.",
			code: "topics_disabled",
		});
		client.end();
	});

	it("delivers a reply larger than one socket write whole", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();
		client.send({ id: "big", type: "topics_read", topicId: "Diokan" });
		const reply = await client.next();
		expect(reply).toMatchObject({ id: "big", success: true });
		expect(JSON.stringify(reply)).toContain(BIG_TEXT);
		client.end();
	});

	it("closes a client that never says hello", async () => {
		const client = await connect(socketPath);
		await client.closed;
		expect(sent).toEqual([]);
	});

	it("refuses to take over a socket another server is still answering on", async () => {
		await expect(
			startTopicsControl({ path: socketPath, token: TOKEN, topics: async () => undefined }),
		).rejects.toThrow("in use");
	});

	it("replaces a dead socket left by a crashed run", async () => {
		stop?.();
		stop = undefined;
		// A SIGKILL leaves the socket inode behind with nobody listening. Bun unlinks
		// on stop(), so keep a hard link to the inode and put it back afterwards.
		const crashed = Bun.listen({ unix: socketPath, socket: { data() {} } });
		fs.linkSync(socketPath, `${socketPath}.keep`);
		crashed.stop(true);
		fs.renameSync(`${socketPath}.keep`, socketPath);
		expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
		stop = await startTopicsControl({ path: socketPath, token: TOKEN, topics: async () => undefined });
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		expect(await client.next()).toMatchObject({ type: "hello" });
		client.end();
	});

	it("refuses a token shorter than the minimum", async () => {
		await expect(
			startTopicsControl({
				path: `${socketPath}.2`,
				token: "a".repeat(MIN_TOKEN_LENGTH - 1),
				topics: async () => undefined,
			}),
		).rejects.toThrow("at least");
	});

	it("reassembles split multi-byte UTF-8 sequences across socket writes without corruption", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();

		const encoded = Buffer.from(
			`${JSON.stringify({ id: "utf8", type: "topics_send", topicId: "Diokan", message: "Révision" })}\n`,
			"utf8",
		);
		const leadByte = encoded.indexOf(0xc3);
		expect(leadByte).toBeGreaterThan(-1);
		expect(encoded[leadByte + 1]).toBe(0xa9);

		// Split UTF-8 `é` (0xc3 0xa9) right between its two bytes across two separate socket reads.
		client.writeRaw(encoded.subarray(0, leadByte + 1));
		await Bun.sleep(20);
		client.writeRaw(encoded.subarray(leadByte + 1));

		expect(await client.next()).toMatchObject({
			id: "utf8",
			success: true,
			data: { topicId: "Diokan", mode: "turn" },
		});
		expect(sent).toEqual([{ id: "Diokan", message: "Révision" }]);
		client.end();
	});

	it("closes a client whose multi-byte frame exceeds MAX_REQUEST_BYTES in raw bytes", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();

		// 550,000 copies of `é`: JS UTF-16 `.length` is ~550k (< 1 MiB), but raw UTF-8 length is ~1.1 MiB (> 1 MiB).
		const oversized = Buffer.from(
			`${JSON.stringify({ id: "big-utf8", type: "topics_send", topicId: "Diokan", message: "é".repeat(550_000) })}\n`,
			"utf8",
		);
		expect(oversized.length).toBeGreaterThan(MAX_REQUEST_BYTES);
		client.writeRaw(oversized);

		const outcome = await Promise.race([
			client.closed.then(() => "closed" as const),
			client.next().then(frame => ({ frame })),
			Bun.sleep(1_000).then(() => "timeout" as const),
		]);
		expect(outcome).toBe("closed");
		expect(sent).toEqual([]);
	});

	it("rejects invalid UTF-8 bytes without decoding replacement characters", async () => {
		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();

		const malformed = Buffer.concat([
			Buffer.from('{"id":"bad-utf8","type":"topics_send","topicId":"Diokan","message":"', "utf8"),
			Buffer.from([0xff, 0xfe]),
			Buffer.from('"}\n', "utf8"),
		]);
		client.writeRaw(malformed);

		expect(await client.next()).toEqual({ type: "error", error: "Frame is not valid UTF-8." });
		expect(sent).toEqual([]);

		// Authenticated connection survives one malformed frame and serves subsequent valid commands.
		client.send({ id: "after", type: "topics_list" });
		expect(await client.next()).toMatchObject({ id: "after", success: true, data: { topics: [{ id: "Diokan" }] } });
		client.end();

		// Unauthenticated invalid UTF-8 closes the connection.
		const unauth = await connect(socketPath);
		unauth.writeRaw(Buffer.from([0xff, 0xfe, 0x0a]));
		expect(await unauth.next()).toEqual({ type: "error", error: "Frame is not valid UTF-8." });
		await unauth.closed;
	});

	it("does not subscribe a client that disconnects while topics host lookup is pending", async () => {
		stop?.();
		const listeners = new Set<(change: TopicChange) => void>();
		const host: TopicsHost = {
			...fakeHost(sent),
			onChange(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		};
		const lookupStarted = Promise.withResolvers<void>();
		const lookupReady = Promise.withResolvers<TopicsHost | undefined>();
		stop = await startTopicsControl({
			path: socketPath,
			token: TOKEN,
			topics: async () => {
				lookupStarted.resolve();
				return lookupReady.promise;
			},
		});

		const client = await connect(socketPath);
		client.send({ type: "hello", token: TOKEN });
		await client.next();

		client.send({ id: "sub", type: "subscribe" });
		await lookupStarted.promise;

		// Disconnect before `options.topics()` resolves.
		client.end();
		await client.closed;
		await Bun.sleep(20);

		lookupReady.resolve(host);
		await Bun.sleep(20);
		expect(listeners.size).toBe(0);
	});
});

describe("TopicsControlFramer property tests", () => {
	function mulberry32(seed: number): () => number {
		let state = seed >>> 0;
		return () => {
			state = (state + 0x6d2b79f5) >>> 0;
			let t = Math.imul(state ^ (state >>> 15), 1 | state);
			t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
			return ((t ^ (t >>> 14)) >>> 0) / 0x1_0000_0000;
		};
	}

	const VALID_ATOMS = ["a", "Z", "0", " ", "é", "ü", "Ω", "€", "中", "日", "😀", "🚀", "𝄞", '{"k":"Révision"}'];
	const INVALID_SEQUENCES: ReadonlyArray<readonly number[]> = [
		[0x80], // lone continuation byte
		[0xc3], // truncated 2-byte sequence
		[0xe2, 0x82], // truncated 3-byte sequence
		[0xf0, 0x9f, 0x98], // truncated 4-byte sequence
		[0xc0, 0xaf], // overlong slash
		[0xed, 0xa0, 0x80], // UTF-16 high surrogate
		[0xff, 0xfe], // invalid lead bytes
	];

	it("preserves exact UTF-8, rejects invalid UTF-8 and oversized frames across 350 seeded randomized streams", () => {
		const rand = mulberry32(0x2026_1215);
		const randInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

		for (let trial = 0; trial < 350; trial++) {
			const maxBytes = randInt(12, 96);
			const framer = new TopicsControlFramer(maxBytes);
			const frameCount = randInt(1, 8);
			const rawParts: Uint8Array[] = [];
			const expected: ControlFrameEvent[] = [];
			let overflowed = false;

			for (let f = 0; f < frameCount; f++) {
				const roll = rand();
				let payload: Uint8Array;
				let expectedEvent: ControlFrameEvent | undefined;

				if (roll < 0.12) {
					// Empty or whitespace-only line (ignored unless > maxBytes).
					const spaces = " ".repeat(randInt(0, Math.min(6, maxBytes)));
					payload = Buffer.from(spaces + (rand() < 0.5 ? "\r" : ""), "utf8");
					if (payload.length > maxBytes) {
						expectedEvent = { kind: "too-large" };
					}
				} else if (roll < 0.3) {
					// Invalid UTF-8 embedded inside otherwise valid UTF-8, within maxBytes.
					const prefix = Buffer.from(rand() < 0.5 ? "Ré" : "", "utf8");
					const bad = Buffer.from(INVALID_SEQUENCES[randInt(0, INVALID_SEQUENCES.length - 1)]!);
					const suffix = Buffer.from(rand() < 0.5 ? "v" : "", "utf8");
					payload = Buffer.concat([prefix, bad, suffix]);
					if (payload.length > maxBytes) payload = bad.subarray(0, maxBytes);
					expectedEvent = { kind: "invalid-utf8" };
				} else if (roll < 0.45) {
					// Oversized multi-byte frame exceeding maxBytes in raw bytes (even when UTF-16 length <= maxBytes).
					const char = rand() < 0.5 ? "é" : "😀";
					const charBytes = Buffer.byteLength(char, "utf8");
					const count = Math.floor(maxBytes / charBytes) + randInt(1, 3);
					payload = Buffer.from(char.repeat(count), "utf8");
					expectedEvent = { kind: "too-large" };
				} else {
					// Valid UTF-8 frame, including exact-maxBytes boundary hits.
					let text = "";
					if (roll > 0.85) {
						// Pack right up to maxBytes using multi-byte characters.
						while (Buffer.byteLength(text, "utf8") < maxBytes) {
							const next = VALID_ATOMS[randInt(0, VALID_ATOMS.length - 1)]!;
							if (Buffer.byteLength(text + next, "utf8") > maxBytes) break;
							text += next;
						}
					} else {
						const parts = randInt(1, 6);
						for (let p = 0; p < parts; p++) {
							const next = VALID_ATOMS[randInt(0, VALID_ATOMS.length - 1)]!;
							if (Buffer.byteLength(text + next, "utf8") > maxBytes - 1) break;
							text += next;
						}
					}
					const cr = rand() < 0.25 && Buffer.byteLength(text, "utf8") + 1 <= maxBytes ? "\r" : "";
					payload = Buffer.from(text + cr, "utf8");
					const trimmed = (text + cr).trim();
					if (trimmed.length > 0) expectedEvent = { kind: "line", line: trimmed };
				}

				rawParts.push(payload, new Uint8Array([0x0a]));
				if (!overflowed && expectedEvent) {
					expected.push(expectedEvent);
					if (expectedEvent.kind === "too-large") overflowed = true;
				}
			}

			// Optional unterminated trailing bytes (either within cap or overflowing).
			if (!overflowed && rand() < 0.3) {
				const tail = Buffer.from("é".repeat(Math.floor(maxBytes / 2) + 2), "utf8");
				rawParts.push(tail);
				expected.push({ kind: "too-large" });
			}

			const stream = Buffer.concat(rawParts);
			const actual: ControlFrameEvent[] = [];
			let offset = 0;
			while (offset < stream.length) {
				// Mix 1-byte splits, small multi-byte splits, empty chunks, and large coalesced chunks.
				const step =
					rand() < 0.35 ? 1 : rand() < 0.5 ? 0 : randInt(2, Math.max(2, Math.min(24, stream.length - offset)));
				const slice = new Uint8Array(stream.subarray(offset, offset + step));
				actual.push(...framer.push(slice));
				// Mutate the passed buffer in place to prove the framer never retains aliases to socket buffers.
				slice.fill(0xff);
				offset += step;
			}

			expect(actual).toEqual(expected);
			for (const event of actual) {
				if (event.kind === "line") expect(event.line).not.toContain("\uFFFD");
			}
		}
	});

	it("accepts multiple coalesced frames in one chunk when each frame fits maxBytes", () => {
		const framer = new TopicsControlFramer(16);
		const chunk = Buffer.from("0123456789abcdef\nRévision0123456\n", "utf8");
		expect(chunk.length).toBeGreaterThan(16);
		expect(framer.push(chunk)).toEqual([
			{ kind: "line", line: "0123456789abcdef" },
			{ kind: "line", line: "Révision0123456" },
		]);
	});
});

/** Leave a socket inode at `socketPath` with nobody listening, as a SIGKILLed run does. */
function deadSocket(socketPath: string): void {
	const crashed = Bun.listen({ unix: socketPath, socket: { data() {} } });
	fs.linkSync(socketPath, `${socketPath}.keep`);
	crashed.stop(true);
	fs.renameSync(`${socketPath}.keep`, socketPath);
}

describe("topics control endpoint for extensions", () => {
	let tempDir: TempDir;
	const stops: Array<() => void> = [];

	beforeEach(() => {
		tempDir = TempDir.createSync("@omp-topics-offer-");
	});

	afterEach(() => {
		for (const stop of stops.splice(0)) stop();
		tempDir.removeSync();
	});

	async function offer(bus: EventBus, runtimeDir?: string): Promise<TopicsControlEndpoint> {
		const stop = await offerTopicsControl(bus, async () => fakeHost([]), runtimeDir);
		if (!stop) throw new Error("control socket did not start");
		stops.push(stop);
		const endpoint = currentTopicsControl();
		if (!endpoint) throw new Error("no endpoint published");
		return endpoint;
	}

	it("publishes a fresh private endpoint, signals changes without the secret, and withdraws it on stop", async () => {
		const bus = new EventBus();
		const signals: unknown[] = [];
		bus.on(TOPICS_CONTROL_CHANNEL, data => signals.push(data));
		const endpoint = await offer(bus, tempDir.path());

		expect(endpoint.protocol).toBe(TOPICS_CONTROL_PROTOCOL);
		expect(endpoint.token.length).toBeGreaterThanOrEqual(MIN_TOKEN_LENGTH);
		expect(fs.statSync(path.dirname(endpoint.socketPath)).mode & 0o777).toBe(0o700);
		// The secret lives only in memory: nothing under the runtime dir contains it.
		for (const entry of fs.readdirSync(tempDir.path(), { recursive: true })) {
			const file = path.join(tempDir.path(), String(entry));
			if (fs.statSync(file).isFile()) expect(fs.readFileSync(file, "utf8")).not.toContain(endpoint.token);
		}
		// The bus only says "changed", now and when a late extension asks again.
		bus.emit(TOPICS_CONTROL_REQUEST_CHANNEL, undefined);
		expect(signals).toEqual([{ changed: true }, { changed: true }]);
		expect(JSON.stringify(signals)).not.toContain(endpoint.token);
		const client = await connect(endpoint.socketPath);
		client.send({ type: "hello", token: endpoint.token });
		expect(await client.next()).toMatchObject({ type: "hello" });
		client.end();

		stops.shift()?.();
		expect(currentTopicsControl()).toBeUndefined();
		expect(signals.at(-1)).toEqual({ changed: true });
		expect(fs.existsSync(path.dirname(endpoint.socketPath))).toBe(false);
	});

	it("gives every launch its own path and secret", async () => {
		const first = await offer(new EventBus(), tempDir.path());
		const second = await offer(new EventBus(), tempDir.path());
		expect(first.socketPath).not.toBe(second.socketPath);
		expect(first.token).not.toBe(second.token);
	});

	it("reaches an extension through its injected pi API, and a fake emission on the channel changes nothing", async () => {
		const bus = new EventBus();
		const seen: Array<TopicsControlEndpoint | undefined> = [];
		let forge: (() => void) | undefined;
		await loadExtensionFromFactory(
			pi => {
				pi.events.on(TOPICS_CONTROL_CHANNEL, () => seen.push(pi.pi.currentTopicsControl()));
				forge = () =>
					pi.events.emit(TOPICS_CONTROL_CHANNEL, {
						socketPath: path.join(tempDir.path(), "evil.sock"),
						token: "x".repeat(MIN_TOKEN_LENGTH),
						protocol: TOPICS_CONTROL_PROTOCOL,
						pid: 1,
					});
			},
			tempDir.path(),
			bus,
			new ExtensionRuntime(),
			"host-extension",
		);
		const endpoint = await offer(bus, tempDir.path());
		expect(seen).toEqual([endpoint]);

		forge?.();
		expect(currentTopicsControl()).toEqual(endpoint);
		expect(seen.at(-1)).toEqual(endpoint);
	});

	it("opens under $XDG_RUNTIME_DIR when it is set", async () => {
		const previous = process.env.XDG_RUNTIME_DIR;
		process.env.XDG_RUNTIME_DIR = tempDir.path();
		try {
			const endpoint = await offer(new EventBus());
			expect(path.dirname(path.dirname(endpoint.socketPath))).toBe(tempDir.path());
		} finally {
			if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
			else process.env.XDG_RUNTIME_DIR = previous;
		}
	});

	it("removes control dirs whose socket is dead at startup, and never one that answers", async () => {
		const dirOf = (name: string) => {
			const dir = path.join(tempDir.path(), name);
			fs.mkdirSync(dir, { mode: 0o700 });
			return dir;
		};
		const stale = dirOf("omp-topics-stale");
		deadSocket(path.join(stale, "control.sock"));
		const live = dirOf("omp-topics-live");
		const listener = Bun.listen({ unix: path.join(live, "control.sock"), socket: { data() {} } });
		const starting = dirOf("omp-topics-starting");
		const other = dirOf("other-dir");
		deadSocket(path.join(other, "control.sock"));
		try {
			const endpoint = await offer(new EventBus(), tempDir.path());
			expect(fs.existsSync(stale)).toBe(false);
			expect(fs.existsSync(path.join(live, "control.sock"))).toBe(true);
			expect(fs.existsSync(starting)).toBe(true);
			expect(fs.existsSync(other)).toBe(true);
			expect(fs.existsSync(endpoint.socketPath)).toBe(true);
		} finally {
			listener.stop(true);
		}
	});
});

const SUN_PATH_BYTES = process.platform === "darwin" ? 104 : 108;
/** The runner's writable temp root (TMPDIR), resolved the way production resolves a runtime dir. */
const fixtureBase = fs.realpathSync(os.tmpdir());
/** Whether the deepest short-path fixture's socket path fits `sun_path`; the short-path cases need it. */
const shortFixtureFits =
	Buffer.byteLength(path.join(fixtureBase, "omp-tc-XXXXXX", "rt", "omp-topics-XXXXXX", "control.sock")) + 1 <=
	SUN_PATH_BYTES;
if (!shortFixtureFits && process.getuid !== undefined) {
	console.warn(
		`Skipping the short socket path cases: socket paths under TMPDIR ${fixtureBase} exceed the ${SUN_PATH_BYTES}-byte sun_path. Set TMPDIR to a shorter directory to run them.`,
	);
}
const itShort = it.skipIf(!shortFixtureFits);

// Unix only: Windows endpoints have no socket path limit and no uid.
describe.skipIf(process.getuid === undefined)("topics control socket path", () => {
	let root: string | undefined;
	let stop: (() => void) | undefined;

	beforeEach(() => {
		// Unset first: a failed mkdtemp must not make teardown remove the previous test's (or no) root.
		root = undefined;
		root = fs.mkdtempSync(path.join(fixtureBase, "omp-tc-"));
	});

	afterEach(() => {
		stop?.();
		stop = undefined;
		if (root) fs.rmSync(root, { recursive: true, force: true });
	});

	async function launch(
		runtimeDir: string,
		notify?: (message: string) => void,
	): Promise<{ stop?: () => void; notices: string[] }> {
		const notices: string[] = [];
		const stopped = await offerTopicsControl(
			new EventBus(),
			async () => fakeHost([]),
			runtimeDir,
			notify ?? (message => notices.push(message)),
		);
		return { stop: stopped, notices };
	}

	/** Herdr's handshake: one newline-terminated JSON hello carrying the token. */
	async function expectHelloAnswered(endpoint: TopicsControlEndpoint): Promise<void> {
		const client = await connect(endpoint.socketPath);
		client.send({ type: "hello", token: endpoint.token });
		expect(await client.next()).toEqual({ type: "hello", protocol: TOPICS_CONTROL_PROTOCOL, pid: process.pid });
		client.end();
	}

	it("refuses a runtime dir whose socket path cannot fit: nothing created, one notice with the size", async () => {
		const runtime = path.join(root!, "x".repeat(120));
		fs.mkdirSync(runtime, { mode: 0o700 });
		const result = await launch(runtime);
		expect(result.stop).toBeUndefined();
		expect(currentTopicsControl()).toBeUndefined();
		expect(fs.readdirSync(runtime)).toEqual([]);
		const bytes = Buffer.byteLength(path.join(runtime, "omp-topics-XXXXXX", "control.sock")) + 1;
		expect(result.notices).toEqual([
			`Topics host control unavailable: socket path would be ${bytes} bytes (limit ${SUN_PATH_BYTES}). Set XDG_RUNTIME_DIR or TMPDIR to a shorter directory.`,
		]);
	});

	it("delivers the notice once and still resolves when the notice sink throws", async () => {
		const runtime = path.join(root!, "x".repeat(120));
		fs.mkdirSync(runtime, { mode: 0o700 });
		let calls = 0;
		const result = await launch(runtime, () => {
			calls++;
			throw new Error("sink failed");
		});
		expect(result.stop).toBeUndefined();
		expect(calls).toBe(1);
	});

	itShort("keeps a short runtime dir as is and answers a hello there", async () => {
		const result = await launch(root!);
		stop = result.stop;
		expect(result.notices).toEqual([]);
		const endpoint = currentTopicsControl()!;
		expect(path.dirname(path.dirname(endpoint.socketPath))).toBe(root!);
		expect(path.basename(endpoint.socketPath)).toBe("control.sock");
		await expectHelloAnswered(endpoint);
	});

	itShort("publishes an absolute path for a relative runtime dir and removes it on stop from any cwd", async () => {
		const cwd = process.cwd();
		process.chdir(root!);
		let result: { stop?: () => void; notices: string[] };
		try {
			fs.mkdirSync("rt", { mode: 0o700 });
			result = await launch("rt");
		} finally {
			process.chdir(cwd);
		}
		stop = result.stop;
		expect(result.notices).toEqual([]);
		const endpoint = currentTopicsControl()!;
		expect(path.dirname(path.dirname(endpoint.socketPath))).toBe(path.join(root!, "rt"));
		await expectHelloAnswered(endpoint);
		stop?.();
		stop = undefined;
		expect(currentTopicsControl()).toBeUndefined();
		expect(fs.readdirSync(path.join(root!, "rt"))).toEqual([]);
	});

	itShort.skipIf(!fs.existsSync("/proc/self/cwd"))(
		"publishes the host path behind a process-relative alias (/proc/self/cwd) and removes it on stop from any cwd",
		async () => {
			const cwd = process.cwd();
			process.chdir(root!);
			let result: { stop?: () => void; notices: string[] };
			try {
				result = await launch("/proc/self/cwd");
			} finally {
				process.chdir(cwd);
			}
			// Owned by teardown at once: a failed assertion below still stops the listener and clears the endpoint.
			stop = result.stop;
			expect(result.notices).toEqual([]);
			const endpoint = currentTopicsControl()!;
			// Another process (another cwd) must reach the advertised path.
			expect(path.dirname(path.dirname(endpoint.socketPath))).toBe(root!);
			await expectHelloAnswered(endpoint);
			stop?.();
			stop = undefined;
			expect(fs.readdirSync(root!)).toEqual([]);
		},
	);

	itShort("turns a mkdtemp failure into one notice and lets interactive startup continue", async () => {
		const mkdtemp = spyOn(fs, "mkdtempSync").mockImplementation(() => {
			throw Object.assign(new Error("EIO: injected mkdtemp failure"), { code: "EIO" });
		});
		const previous = process.env.XDG_RUNTIME_DIR;
		process.env.XDG_RUNTIME_DIR = root!;
		try {
			const result = await launch(root!);
			expect(result.stop).toBeUndefined();
			expect(result.notices).toHaveLength(1);
			expect(result.notices[0]).toStartWith("Topics host control unavailable: EIO: injected mkdtemp failure");

			const notices: string[] = [];
			const disposers: Array<() => void> = [];
			await offerSessionTopicsControl(
				{ getTopicsHost: async () => fakeHost([]), addDisposer: dispose => disposers.push(dispose) },
				new EventBus(),
				Settings.isolated({ "topics.enabled": true }),
				message => notices.push(message),
			);
			expect(notices).toHaveLength(1);
			expect(disposers).toEqual([]);
		} finally {
			mkdtemp.mockRestore();
			if (previous === undefined) delete process.env.XDG_RUNTIME_DIR;
			else process.env.XDG_RUNTIME_DIR = previous;
		}
	});

	itShort("turns a listen failure into one notice and removes the dir it made", async () => {
		const listen = spyOn(Bun, "listen").mockImplementation(() => {
			throw new Error("injected listen failure");
		});
		try {
			const result = await launch(root!);
			expect(result.stop).toBeUndefined();
			expect(currentTopicsControl()).toBeUndefined();
			expect(result.notices).toHaveLength(1);
			expect(result.notices[0]).toContain("injected listen failure");
		} finally {
			listen.mockRestore();
		}
		expect(fs.readdirSync(root!)).toEqual([]);
	});

	itShort("stops a bound listener when setup fails after the bind, then removes its dir", async () => {
		// The socket's directory entry moves away between bind and chmod: the chmod fails with ENOENT.
		const moved = path.join(root!, "moved.sock");
		const chmod = fs.chmodSync;
		const spy = spyOn(fs, "chmodSync").mockImplementation((target, mode) => {
			if (String(target).endsWith("control.sock")) fs.renameSync(target, moved);
			chmod(target, mode);
		});
		let result: { stop?: () => void; notices: string[] };
		try {
			result = await launch(root!);
		} finally {
			spy.mockRestore();
		}
		stop = result.stop;
		expect(result.stop).toBeUndefined();
		expect(currentTopicsControl()).toBeUndefined();
		expect(result.notices).toHaveLength(1);
		expect(result.notices[0]).toContain("ENOENT");
		// No listener left behind (nothing keeps the process alive): the moved socket refuses connections.
		await expect(Bun.connect({ unix: moved, socket: { data() {} } })).rejects.toThrow();
		expect(fs.readdirSync(root!).filter(name => name.startsWith("omp-topics-"))).toEqual([]);
	});

	itShort("rolls back a failed publication fully even when the bus unsubscribe throws (#16 review)", async () => {
		// Publication fails, and so does the bus callback that unsubscribes the request handler.
		const moved = path.join(root!, "moved.sock");
		let published: TopicsControlEndpoint | undefined;
		const bus = {
			on: () => () => {
				throw new Error("injected unsubscribe failure");
			},
			emit: () => {
				if (published) return;
				published = currentTopicsControl();
				// Keep the socket's inode reachable to see whether its listener still accepts.
				if (published) fs.renameSync(published.socketPath, moved);
				throw new Error("injected publication failure");
			},
		};
		const notices: string[] = [];
		stop = await offerTopicsControl(
			bus,
			async () => fakeHost([]),
			root!,
			message => notices.push(message),
		);

		expect(stop).toBeUndefined();
		expect(published).toBeDefined();
		expect(currentTopicsControl()).toBeUndefined();
		expect(notices).toHaveLength(1);
		expect(notices[0]).toContain("injected publication failure");
		await expect(Bun.connect({ unix: moved, socket: { data() {} } })).rejects.toThrow();
		expect(fs.existsSync(path.dirname(published!.socketPath))).toBe(false);
	});
});
