/**
 * Standard Zstandard Seekable Format codec and strict validator.
 *
 * Implements the official Zstandard Seekable Format specification:
 *   - Zero or more independent standard zstd frames, each compressing up to
 *     {@link SEEKABLE_ZSTD_FRAME_BYTES} (1 MiB) of plain bytes.
 *   - A trailing Seek Table skippable frame:
 *       magic:      uint32 LE = 0x184D2A5E
 *       frameSize:  uint32 LE = numFrames * (checksumFlag ? 12 : 8) + 9
 *       entries[N]: { compressedSize: u32, decompressedSize: u32, [checksum: u32] }
 *       footer (9 bytes):
 *         numFrames:  uint32 LE
 *         descriptor: uint8  (bit 7 = checksumFlag, bits 6..2 reserved == 0)
 *         magic:      uint32 LE = 0x8F92EAB1
 *
 * Plain `zstd -d` decodes the exact original bytes because the seek table is a
 * standard zstd skippable frame. Readers strictly require a valid seek table
 * and reject frames whose declared or actual decompressed size exceeds
 * {@link SEEKABLE_ZSTD_MAX_FRAME_BYTES} (4 MiB).
 */
import * as fs from "node:fs";

/** Default uncompressed frame size (1 MiB), aligned with the shared archive contract. */
export const SEEKABLE_ZSTD_FRAME_BYTES = 1024 * 1024;
/** Maximum allowed uncompressed size per frame (4 MiB) to bound reader memory. */
export const SEEKABLE_ZSTD_MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** Standard Zstandard skippable frame magic for seek tables. */
export const SEEKABLE_ZSTD_SKIPPABLE_MAGIC = 0x184d2a5e;
/** Standard Zstandard seek table footer magic. */
export const SEEKABLE_ZSTD_FOOTER_MAGIC = 0x8f92eab1;

const SKIPPABLE_HEADER_BYTES = 8;
const SEEK_FOOTER_BYTES = 9;
const MIN_SEEKABLE_FILE_BYTES = SKIPPABLE_HEADER_BYTES + SEEK_FOOTER_BYTES;
const DESCRIPTOR_CHECKSUM_BIT = 0x80;
const DESCRIPTOR_RESERVED_MASK = 0x7c;
const MAX_SEEK_TABLE_BYTES = 64 * 1024 * 1024;

export class SeekableZstdError extends Error {
	readonly code = "ERR_SEEKABLE_ZSTD";

	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = "SeekableZstdError";
	}
}

export interface SeekableZstdFrameEntry {
	readonly index: number;
	readonly compressedOffset: number;
	readonly compressedSize: number;
	readonly decompressedOffset: number;
	readonly decompressedSize: number;
	readonly checksum?: number;
}

export interface SeekableZstdTable {
	readonly fileSize: number;
	readonly checksumFlag: boolean;
	readonly totalCompressedBytes: number;
	readonly totalDecompressedBytes: number;
	readonly frames: readonly SeekableZstdFrameEntry[];
}

export interface EncodeSeekableZstdOptions {
	/** Uncompressed bytes per independent frame (default: 1 MiB, max: 4 MiB). */
	frameSize?: number;
	/** Zstandard compression level (default: 3). */
	level?: number;
	/** Include low 32-bit XXH64 checksum per frame in the seek table (default: false). */
	checksums?: boolean;
}

function readExactSync(fd: number, offset: number, length: number, label: string): Buffer {
	const buf = Buffer.allocUnsafe(length);
	let read = 0;
	while (read < length) {
		const n = fs.readSync(fd, buf, read, length - read, offset + read);
		if (n === 0) {
			throw new SeekableZstdError(`${label} ended ${length - read} bytes short at offset ${offset + read}`);
		}
		read += n;
	}
	return buf;
}

function frameChecksum32(data: Uint8Array): number {
	return Number(Bun.hash.xxHash64(data) & 0xffffffffn) >>> 0;
}

/**
 * Parse and strictly validate the trailing Seek Table of an open seekable `.zst` fd.
 * Throws {@link SeekableZstdError} when the seek table is missing, malformed, has
 * reserved bits set, declares a frame > 4 MiB, or does not cover the exact compressed payload.
 */
export function readSeekableZstdTableSync(fd: number, knownFileSize?: number): SeekableZstdTable {
	const fileSize = knownFileSize ?? fs.fstatSync(fd).size;
	if (!Number.isSafeInteger(fileSize) || fileSize < MIN_SEEKABLE_FILE_BYTES) {
		throw new SeekableZstdError(`Seekable zstd file is too small (${fileSize} bytes) to contain a seek table`);
	}

	const footer = readExactSync(fd, fileSize - SEEK_FOOTER_BYTES, SEEK_FOOTER_BYTES, "Seekable zstd footer");
	const numFrames = footer.readUInt32LE(0);
	const descriptor = footer.readUInt8(4);
	const footerMagic = footer.readUInt32LE(5);

	if (footerMagic !== SEEKABLE_ZSTD_FOOTER_MAGIC) {
		throw new SeekableZstdError(
			`Missing seekable zstd seek table footer magic (got 0x${footerMagic.toString(16)}, expected 0x${SEEKABLE_ZSTD_FOOTER_MAGIC.toString(16)})`,
		);
	}
	if ((descriptor & DESCRIPTOR_RESERVED_MASK) !== 0) {
		throw new SeekableZstdError(
			`Invalid seekable zstd descriptor: reserved bits are non-zero (0x${descriptor.toString(16)})`,
		);
	}

	const checksumFlag = (descriptor & DESCRIPTOR_CHECKSUM_BIT) !== 0;
	const entryBytes = checksumFlag ? 12 : 8;
	const entriesSize = numFrames * entryBytes;
	const payloadSize = entriesSize + SEEK_FOOTER_BYTES;
	const skippableSize = SKIPPABLE_HEADER_BYTES + payloadSize;

	if (
		!Number.isSafeInteger(skippableSize) ||
		payloadSize > 0xffffffff ||
		skippableSize > MAX_SEEK_TABLE_BYTES ||
		skippableSize > fileSize
	) {
		throw new SeekableZstdError(
			`Seekable zstd table size (${skippableSize} bytes for ${numFrames} frames) is out of bounds for file size ${fileSize}`,
		);
	}

	const tableOffset = fileSize - skippableSize;
	const tableBuf = readExactSync(fd, tableOffset, SKIPPABLE_HEADER_BYTES + entriesSize, "Seekable zstd table");
	const skippableMagic = tableBuf.readUInt32LE(0);
	const declaredPayloadSize = tableBuf.readUInt32LE(4);
	if (skippableMagic !== SEEKABLE_ZSTD_SKIPPABLE_MAGIC) {
		throw new SeekableZstdError(
			`Invalid seekable zstd skippable frame magic (got 0x${skippableMagic.toString(16)}, expected 0x${SEEKABLE_ZSTD_SKIPPABLE_MAGIC.toString(16)})`,
		);
	}
	if (declaredPayloadSize !== payloadSize) {
		throw new SeekableZstdError(
			`Seekable zstd skippable frame size mismatch (declared ${declaredPayloadSize}, expected ${payloadSize})`,
		);
	}

	const frames: SeekableZstdFrameEntry[] = [];
	let compressedOffset = 0;
	let decompressedOffset = 0;
	let cursor = SKIPPABLE_HEADER_BYTES;
	for (let index = 0; index < numFrames; index++) {
		const compressedSize = tableBuf.readUInt32LE(cursor);
		const decompressedSize = tableBuf.readUInt32LE(cursor + 4);
		const checksum = checksumFlag ? tableBuf.readUInt32LE(cursor + 8) : undefined;
		cursor += entryBytes;

		if (decompressedSize > SEEKABLE_ZSTD_MAX_FRAME_BYTES) {
			throw new SeekableZstdError(
				`Seekable zstd frame ${index} declares ${decompressedSize} decompressed bytes, exceeding max ${SEEKABLE_ZSTD_MAX_FRAME_BYTES}`,
			);
		}
		if (compressedSize === 0 && decompressedSize > 0) {
			throw new SeekableZstdError(
				`Seekable zstd frame ${index} declares 0 compressed bytes for ${decompressedSize} decompressed bytes`,
			);
		}
		if (compressedOffset + compressedSize > tableOffset) {
			throw new SeekableZstdError(
				`Seekable zstd frame ${index} extends past seek table start (${compressedOffset + compressedSize} > ${tableOffset})`,
			);
		}

		frames.push({
			index,
			compressedOffset,
			compressedSize,
			decompressedOffset,
			decompressedSize,
			...(checksum !== undefined ? { checksum } : {}),
		});
		compressedOffset += compressedSize;
		decompressedOffset += decompressedSize;
	}

	if (compressedOffset !== tableOffset) {
		throw new SeekableZstdError(
			`Seekable zstd frames cover ${compressedOffset} bytes, expected ${tableOffset} bytes before seek table`,
		);
	}

	return {
		fileSize,
		checksumFlag,
		totalCompressedBytes: compressedOffset,
		totalDecompressedBytes: decompressedOffset,
		frames,
	};
}

/**
 * Decompress and verify a single frame by index from an open seekable `.zst` fd.
 */
export function decompressSeekableZstdFrameSync(fd: number, table: SeekableZstdTable, frameIndex: number): Buffer {
	const frame = table.frames[frameIndex];
	if (!frame) {
		throw new SeekableZstdError(`Seekable zstd frame index ${frameIndex} out of range (${table.frames.length})`);
	}
	if (frame.compressedSize === 0 && frame.decompressedSize === 0) {
		return Buffer.alloc(0);
	}
	const compressed = readExactSync(
		fd,
		frame.compressedOffset,
		frame.compressedSize,
		`Seekable zstd frame ${frameIndex}`,
	);
	let decoded: Uint8Array;
	try {
		decoded = Bun.zstdDecompressSync(compressed);
	} catch (err) {
		throw new SeekableZstdError(`Failed to decompress seekable zstd frame ${frameIndex}`, { cause: err });
	}
	if (decoded.byteLength !== frame.decompressedSize) {
		throw new SeekableZstdError(
			`Seekable zstd frame ${frameIndex} decompressed to ${decoded.byteLength} bytes, expected ${frame.decompressedSize}`,
		);
	}
	if (frame.checksum !== undefined) {
		const actual = frameChecksum32(decoded);
		if (actual !== frame.checksum) {
			throw new SeekableZstdError(
				`Seekable zstd frame ${frameIndex} checksum mismatch (got 0x${actual.toString(16)}, expected 0x${frame.checksum.toString(16)})`,
			);
		}
	}
	return Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength);
}

/** Binary-search the first frame whose decompressed span contains `offset`. */
function findFrameForOffset(frames: readonly SeekableZstdFrameEntry[], offset: number): number {
	let lo = 0;
	let hi = frames.length - 1;
	while (lo <= hi) {
		const mid = (lo + hi) >>> 1;
		const frame = frames[mid]!;
		const end = frame.decompressedOffset + frame.decompressedSize;
		if (offset < frame.decompressedOffset) {
			hi = mid - 1;
		} else if (offset >= end) {
			lo = mid + 1;
		} else {
			return mid;
		}
	}
	return -1;
}

/**
 * Read `[offset, offset + length)` plain-text bytes from an open seekable `.zst` fd,
 * decompressing only the intersecting 1 MiB frame(s). Handles reads spanning frame boundaries.
 */
export function readSeekableZstdRangeSync(
	fd: number,
	offset: number,
	length: number,
	knownTable?: SeekableZstdTable,
): Buffer {
	if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
		throw new SeekableZstdError(`Invalid seekable zstd read range: offset=${offset}, length=${length}`);
	}
	const table = knownTable ?? readSeekableZstdTableSync(fd);
	if (offset + length > table.totalDecompressedBytes) {
		throw new SeekableZstdError(
			`Seekable zstd range [${offset}, ${offset + length}) exceeds decompressed length ${table.totalDecompressedBytes}`,
		);
	}
	if (length === 0) return Buffer.alloc(0);

	const startIndex = findFrameForOffset(table.frames, offset);
	if (startIndex === -1) {
		throw new SeekableZstdError(`Seekable zstd offset ${offset} did not map to any frame`);
	}

	const out = Buffer.allocUnsafe(length);
	let written = 0;
	let cursor = offset;
	for (let idx = startIndex; written < length && idx < table.frames.length; idx++) {
		const frame = table.frames[idx]!;
		if (frame.decompressedSize === 0) continue;
		const decoded = decompressSeekableZstdFrameSync(fd, table, idx);
		const localStart = cursor - frame.decompressedOffset;
		const take = Math.min(length - written, frame.decompressedSize - localStart);
		decoded.copy(out, written, localStart, localStart + take);
		written += take;
		cursor += take;
	}
	if (written !== length) {
		throw new SeekableZstdError(`Seekable zstd range read ended ${length - written} bytes short`);
	}
	return out;
}

/**
 * Iterate every decompressed frame of an open seekable `.zst` fd sequentially in O(frameSize) memory.
 * Returning `false` from `visit` stops iteration early.
 */
export function forEachSeekableZstdFrameSync(
	fd: number,
	visit: (frame: Buffer, frameIndex: number, decompressedOffset: number) => void | boolean,
	knownFileSize?: number,
): SeekableZstdTable {
	const table = readSeekableZstdTableSync(fd, knownFileSize);
	for (let i = 0; i < table.frames.length; i++) {
		const frame = table.frames[i]!;
		const decoded = decompressSeekableZstdFrameSync(fd, table, i);
		if (visit(decoded, i, frame.decompressedOffset) === false) break;
	}
	return table;
}

/** Fully decompress a validated seekable `.zst` fd into a single Buffer. */
export function decompressSeekableZstdFdSync(fd: number, knownFileSize?: number): Buffer {
	const table = readSeekableZstdTableSync(fd, knownFileSize);
	if (table.totalDecompressedBytes === 0) return Buffer.alloc(0);
	const out = Buffer.allocUnsafe(table.totalDecompressedBytes);
	let offset = 0;
	for (let i = 0; i < table.frames.length; i++) {
		const decoded = decompressSeekableZstdFrameSync(fd, table, i);
		decoded.copy(out, offset);
		offset += decoded.byteLength;
	}
	return out;
}

/** Fully decompress a validated seekable `.zst` file into a single Buffer. */
export function decompressSeekableZstdFileSync(filePath: string): Buffer {
	const fd = fs.openSync(filePath, "r");
	try {
		return decompressSeekableZstdFdSync(fd);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Encode `input` into the standard Zstandard Seekable Format: independent frames
 * of `frameSize` plain bytes (default 1 MiB) followed by the standard seek table
 * skippable frame. Decodes identically with `zstd -d`.
 */
export function encodeSeekableZstd(input: Uint8Array, options: EncodeSeekableZstdOptions = {}): Buffer {
	const frameSize = options.frameSize ?? SEEKABLE_ZSTD_FRAME_BYTES;
	const level = options.level ?? 3;
	const checksums = options.checksums ?? false;
	if (!Number.isInteger(frameSize) || frameSize <= 0 || frameSize > SEEKABLE_ZSTD_MAX_FRAME_BYTES) {
		throw new SeekableZstdError(
			`Seekable zstd frameSize must be in 1..${SEEKABLE_ZSTD_MAX_FRAME_BYTES}, got ${frameSize}`,
		);
	}

	const chunks: Buffer[] = [];
	const entries: { compressedSize: number; decompressedSize: number; checksum?: number }[] = [];
	let totalCompressed = 0;

	for (let offset = 0; offset < input.byteLength; offset += frameSize) {
		const slice = input.subarray(offset, Math.min(offset + frameSize, input.byteLength));
		const compressed = Bun.zstdCompressSync(slice, { level });
		const buf = Buffer.from(compressed.buffer, compressed.byteOffset, compressed.byteLength);
		chunks.push(buf);
		totalCompressed += buf.byteLength;
		entries.push({
			compressedSize: buf.byteLength,
			decompressedSize: slice.byteLength,
			...(checksums ? { checksum: frameChecksum32(slice) } : {}),
		});
	}

	const entryBytes = checksums ? 12 : 8;
	const payloadSize = entries.length * entryBytes + SEEK_FOOTER_BYTES;
	const tableBuf = Buffer.allocUnsafe(SKIPPABLE_HEADER_BYTES + payloadSize);
	tableBuf.writeUInt32LE(SEEKABLE_ZSTD_SKIPPABLE_MAGIC, 0);
	tableBuf.writeUInt32LE(payloadSize, 4);

	let cursor = SKIPPABLE_HEADER_BYTES;
	for (const entry of entries) {
		tableBuf.writeUInt32LE(entry.compressedSize, cursor);
		tableBuf.writeUInt32LE(entry.decompressedSize, cursor + 4);
		if (checksums) {
			tableBuf.writeUInt32LE(entry.checksum ?? 0, cursor + 8);
		}
		cursor += entryBytes;
	}
	tableBuf.writeUInt32LE(entries.length, cursor);
	tableBuf.writeUInt8(checksums ? DESCRIPTOR_CHECKSUM_BIT : 0, cursor + 4);
	tableBuf.writeUInt32LE(SEEKABLE_ZSTD_FOOTER_MAGIC, cursor + 5);

	chunks.push(tableBuf);
	return Buffer.concat(chunks, totalCompressed + tableBuf.byteLength);
}
