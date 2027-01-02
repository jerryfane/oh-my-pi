/**
 * Disk-backed space for the bulky fields of session entries the model's context no longer holds.
 *
 * A session keeps its whole journal in memory, and compaction shrinks the model's context, never the
 * journal: the tool results, diffs and shell traces of a session that compacted hundreds of times add
 * up to gigabytes. {@link ColdStore.stow} moves one field of an entry (a message's `content`,
 * `details`, `providerPayload`) to an append-only spill file and leaves an accessor in its place.
 * Reading the field loads it back and keeps it, so every reader, and every in-place edit, sees the
 * entry as before; {@link readColdTransiently} lets a whole-journal serializer read stowed fields
 * without keeping them. A field stowed again unchanged reuses its spilled copy.
 *
 * Fields round-trip through JSON, as the session file stores them.
 *
 * The spill file is unlinked once open where the system allows it (POSIX), so a crash leaves nothing
 * behind; elsewhere it is removed when its store is closed or collected. {@link ColdStore.close}
 * detaches any remaining live stowed holders and releases the spill file immediately so archive splits
 * do not keep multi-hundred-MB unlinked spill files open until process exit.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { logger, readSeekableZstdRangeSync } from "@oh-my-pi/pi-utils";
import { isCompressedArchivePath } from "./session-archive";

/** Fields shorter than this, as JSON, stay in memory: their accessor would cost about as much. */
const MIN_STOW_CHARS = 2048;

/** Where a stowed field's JSON sits in its store's spill file. */
interface Slot {
	readonly store: ColdStore;
	readonly key: string;
	readonly offset: number;
	readonly bytes: number;
	/** Hash and length of the JSON, to tell a field stowed again unchanged. */
	readonly hash: number | bigint;
	readonly chars: number;
}

/** What a store knows about one holder's fields. */
interface ColdRecord {
	/** Fields stowed, kept after a load so a field stowed again unchanged reuses its copy. */
	slots: Slot[];
	/** Fields found too small or not serializable, which later passes skip without serializing them. */
	settled: string[];
}

/** A holder's {@link ColdRecord}; non-enumerable, so spreads and `Object.assign` copies do not take it along. */
const kCold = Symbol("coldStore.record");

interface ColdHolder {
	[kCold]?: ColdRecord;
}

/** Archive location for lazily rebinding fields whose persisted JSON matches the stowed value. */
export interface ColdArchiveSource {
	readonly resolvePath: () => string;
	readonly offset: number;
	readonly bytes: number;
	/** Slot keys verified byte-identical to the persisted archive line; any other key is materialized. */
	readonly losslessKeys: ReadonlySet<string>;
}

function recordOf(holder: object): ColdRecord {
	const tagged = holder as ColdHolder;
	let record = tagged[kCold];
	if (!record) {
		record = { slots: [], settled: [] };
		Object.defineProperty(holder, kCold, { value: record, configurable: true });
	}
	return record;
}

/** Nesting depth of {@link readColdTransiently}: while positive, loads leave fields stowed. */
let transientReads = 0;

function releaseSpillFile(fd: number, file: string | undefined): void {
	try {
		fs.closeSync(fd);
	} catch {
		// Already closed.
	}
	if (file) {
		try {
			fs.unlinkSync(file);
		} catch {
			// Already gone.
		}
	}
}

/** Closes (and, where it could not be unlinked while open, removes) the spill file of a collected store. */
const spillFiles = new FinalizationRegistry<{ fd: number; file: string | undefined }>(({ fd, file }) => {
	releaseSpillFile(fd, file);
});

/** Read exactly `bytes` at `offset` from `fd`, throwing on short read. */
function readExactly(fd: number, offset: number, bytes: number, label: string): Buffer {
	const data = Buffer.allocUnsafe(bytes);
	let read = 0;
	while (read < bytes) {
		const count = fs.readSync(fd, data, read, bytes - read, offset + read);
		if (count === 0) throw new Error(`${label} ended ${bytes - read} bytes short`);
		read += count;
	}
	return data;
}

/** Install a lazy getter/setter pair that materializes via {@link keep} outside transient reads. */
function installLazyAccessor(holder: object, key: string, enumerable: boolean | undefined, load: () => unknown): void {
	Object.defineProperty(holder, key, {
		get(this: object) {
			const loaded = load();
			if (transientReads === 0) keep(this, key, loaded);
			return loaded;
		},
		set(this: object, next: unknown) {
			keep(this, key, next);
		},
		enumerable,
		configurable: true,
	});
}

function readArchiveMessageField(resolvePath: () => string, offset: number, bytes: number, key: string): unknown {
	const archivePath = resolvePath();
	const fd = fs.openSync(archivePath, "r");
	try {
		const data = isCompressedArchivePath(archivePath)
			? readSeekableZstdRangeSync(fd, offset, bytes)
			: readExactly(fd, offset, bytes, `Archive segment "${archivePath}" field "${key}"`);
		const parsed = JSON.parse(data.toString("utf8")) as { message?: Record<string, unknown> };
		if (!parsed.message || typeof parsed.message !== "object" || !(key in parsed.message)) {
			throw new Error(`Archive segment "${archivePath}" is missing message field "${key}"`);
		}
		return parsed.message[key];
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Run `read` with stowed fields loaded for it alone: fields it reads stay stowed. For synchronous
 * whole-journal readers (serializing the session body, cloning every entry) that would otherwise
 * bring the whole history back into memory.
 */
export function readColdTransiently<T>(read: () => T): T {
	transientReads++;
	try {
		return read();
	} finally {
		transientReads--;
	}
}

/** Append-only spill file of one session's stowed fields; see the module docs. */
export class ColdStore {
	readonly #fd: number;
	readonly #file: string | undefined;
	/** Weak refs to every holder with a slot in this store, so {@link close} never leaves dangling getters. */
	readonly #holders = new Set<WeakRef<object>>();
	#size = 0;
	#failed = false;
	#closed = false;

	private constructor(fd: number, file: string | undefined) {
		this.#fd = fd;
		this.#file = file;
	}

	/**
	 * A store spilling into `dir` (the system temp dir on Windows, which cannot unlink an open file).
	 * `undefined`, logged, when the file cannot be created.
	 */
	static open(dir: string): ColdStore | undefined {
		const unlinkOpen = process.platform !== "win32";
		const file = path.join(unlinkOpen ? dir : os.tmpdir(), `.omp-cold-${process.pid}-${Bun.randomUUIDv7()}`);
		let fd: number;
		try {
			fd = fs.openSync(file, "wx+", 0o600);
		} catch (error) {
			logger.warn("Session cold store unavailable; history stays in memory", { file, error: String(error) });
			return undefined;
		}
		let unlinked = false;
		if (unlinkOpen) {
			try {
				fs.unlinkSync(file);
				unlinked = true;
			} catch {
				// Removed when the store is closed or collected instead.
			}
		}
		const retainedPath = unlinked ? undefined : file;
		const store = new ColdStore(fd, retainedPath);
		spillFiles.register(store, { fd, file: retainedPath }, store);
		return store;
	}

	/** Whether `holder` currently tracks any slot belonging to this store. */
	hasSlots(holder: object): boolean {
		const record = (holder as ColdHolder)[kCold];
		return record !== undefined && record.slots.some(slot => slot.store === this);
	}

	/**
	 * Identify which fields of `holder` stowed in this store have identical serialized JSON in
	 * the persisted JSONL `line` (safe to rebind lazily to the archive segment). Fields altered by
	 * persistence (e.g. externalized image/Cursor blobs or truncated >500k strings) are omitted so
	 * {@link releaseHolder} materializes their lossless original values instead.
	 */
	losslessPersistedKeys(holder: object, line: string | Uint8Array): Set<string> {
		const lossless = new Set<string>();
		const record = (holder as ColdHolder)[kCold];
		if (!record) return lossless;
		const relevant = record.slots.filter(slot => slot.store === this);
		if (relevant.length === 0) return lossless;
		let persistedMessage: Record<string, unknown> | undefined;
		try {
			const text = typeof line === "string" ? line : Buffer.from(line).toString("utf8");
			const parsed = JSON.parse(text) as { message?: Record<string, unknown> };
			if (parsed.message && typeof parsed.message === "object") persistedMessage = parsed.message;
		} catch {
			return lossless;
		}
		if (!persistedMessage) return lossless;
		for (const slot of relevant) {
			const desc = Object.getOwnPropertyDescriptor(holder, slot.key);
			if (!desc?.get) continue;
			if (!(slot.key in persistedMessage)) continue;
			try {
				const persistedJson = JSON.stringify(persistedMessage[slot.key]);
				if (
					persistedJson !== undefined &&
					persistedJson.length === slot.chars &&
					Bun.hash(persistedJson) === slot.hash
				) {
					lossless.add(slot.key);
				}
			} catch {
				// Not identical — materialize original from spill file.
			}
		}
		return lossless;
	}

	/**
	 * Release `holder` from this store: every still-stowed field listed in
	 * `archiveSource?.losslessKeys` is rebound to read lazily from `archiveSource`; any other
	 * still-stowed field is materialized from this spill file so the original value is never lost.
	 * Drops all slot references to this store.
	 */
	releaseHolder(holder: object, archiveSource?: ColdArchiveSource): void {
		const record = (holder as ColdHolder)[kCold];
		if (!record) return;
		let remaining: Slot[] | undefined;
		for (const slot of record.slots) {
			if (slot.store !== this) {
				remaining ??= [];
				remaining.push(slot);
				continue;
			}
			const desc = Object.getOwnPropertyDescriptor(holder, slot.key);
			if (!desc?.get) continue;
			if (archiveSource && archiveSource.losslessKeys.has(slot.key)) {
				const { resolvePath, offset, bytes } = archiveSource;
				const key = slot.key;
				installLazyAccessor(holder, key, desc.enumerable, () =>
					readArchiveMessageField(resolvePath, offset, bytes, key),
				);
			} else {
				keep(holder, slot.key, this.#read(slot));
			}
		}
		record.slots = remaining ?? [];
		if (record.slots.length === 0 && record.settled.length === 0) {
			delete (holder as ColdHolder)[kCold];
		}
	}

	/**
	 * Detach any remaining live stowed holders (e.g. kept tail entries, clones, or messages
	 * dropped earlier by `createBranchedSession`), then immediately close (and unlink if not
	 * unlinked on open) the spill file so the OS reclaims its disk blocks right away.
	 */
	close(): void {
		if (this.#closed) return;
		for (const ref of this.#holders) {
			const holder = ref.deref();
			if (holder) this.releaseHolder(holder);
		}
		this.#holders.clear();
		this.#closed = true;
		this.#failed = true;
		spillFiles.unregister(this);
		releaseSpillFile(this.#fd, this.#file);
	}

	/**
	 * Move `holder[key]` to the spill file, leaving an accessor that loads it back. No-op for a field that
	 * is absent, stowed already, small, or not JSON-serializable, and once a spill write has failed.
	 * Returns whether it moved the field, so the caller can drop caches derived from the old value.
	 */
	stow(holder: object, key: string): boolean {
		if (this.#failed || (holder as ColdHolder)[kCold]?.settled.includes(key)) return false;
		const descriptor = Object.getOwnPropertyDescriptor(holder, key);
		if (!descriptor || !("value" in descriptor) || !descriptor.configurable) return false;
		const value: unknown = descriptor.value;
		if (value === null || (typeof value !== "object" && typeof value !== "string")) return false;
		let json: string | undefined;
		try {
			json = JSON.stringify(value);
		} catch {
			json = undefined;
		}
		const record = recordOf(holder);
		if (json === undefined || json.length < MIN_STOW_CHARS) {
			record.settled.push(key);
			return false;
		}
		const hash = Bun.hash(json);
		const prior = record.slots.find(slot => slot.key === key);
		let slot = prior;
		if (!slot || slot.store !== this || slot.hash !== hash || slot.chars !== json.length) {
			const spilled = this.#append(json);
			if (!spilled) return false;
			slot = { store: this, key, offset: spilled.offset, bytes: spilled.bytes, hash, chars: json.length };
			if (prior) record.slots[record.slots.indexOf(prior)] = slot;
			else record.slots.push(slot);
		}
		const hadHolder = record.slots.some(existing => existing !== slot && existing.store === this);
		if (!hadHolder) this.#holders.add(new WeakRef(holder));
		const kept = slot;
		installLazyAccessor(holder, key, descriptor.enumerable, () => kept.store.#read(kept));
		return true;
	}

	#append(json: string): { offset: number; bytes: number } | undefined {
		const data = Buffer.from(json, "utf8");
		const offset = this.#size;
		try {
			let written = 0;
			while (written < data.length) {
				written += fs.writeSync(this.#fd, data, written, data.length - written, offset + written);
			}
		} catch (error) {
			this.#failed = true;
			logger.warn("Session cold store write failed; history stays in memory", { error: String(error) });
			return undefined;
		}
		this.#size += data.length;
		return { offset, bytes: data.length };
	}

	#read(slot: Slot): unknown {
		if (this.#closed) {
			throw new Error(`Session cold store was already closed before reading field "${slot.key}"`);
		}
		const data = readExactly(this.#fd, slot.offset, slot.bytes, `Session cold store field "${slot.key}"`);
		return JSON.parse(data.toString("utf8"));
	}
}

/** Turn a stowed field back into a plain data property holding `value`. */
function keep(holder: object, key: string, value: unknown): void {
	Object.defineProperty(holder, key, { value, writable: true, enumerable: true, configurable: true });
}
