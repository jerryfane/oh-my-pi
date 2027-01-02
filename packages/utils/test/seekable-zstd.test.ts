import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	decompressSeekableZstdFileSync,
	encodeSeekableZstd,
	forEachSeekableZstdFrameSync,
	readSeekableZstdRangeSync,
	readSeekableZstdTableSync,
	SEEKABLE_ZSTD_FOOTER_MAGIC,
	SEEKABLE_ZSTD_MAX_FRAME_BYTES,
	SEEKABLE_ZSTD_SKIPPABLE_MAGIC,
	SeekableZstdError,
} from "../src/seekable-zstd";

function withTempFile(data: Uint8Array, fn: (filePath: string, fd: number) => void): void {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seekable-zstd-test-"));
	const filePath = path.join(dir, "sample.jsonl.zst");
	fs.writeFileSync(filePath, data);
	const fd = fs.openSync(filePath, "r");
	try {
		fn(filePath, fd);
	} finally {
		fs.closeSync(fd);
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

describe("seekable-zstd", () => {
	it("round-trips multi-frame data, reads across frame boundaries, and decodes identically via zstd -d", () => {
		const lines: string[] = [];
		for (let i = 0; i < 400; i++) {
			lines.push(JSON.stringify({ idx: i, payload: `invented-line-${i}-`.repeat(6) }));
		}
		const plain = Buffer.from(`${lines.join("\n")}\n`, "utf8");
		// Use small 4 KiB frames so lines and range reads cross multiple frame edges.
		const encoded = encodeSeekableZstd(plain, { frameSize: 4096, level: 3, checksums: true });

		withTempFile(encoded, (filePath, fd) => {
			const table = readSeekableZstdTableSync(fd);
			expect(table.checksumFlag).toBe(true);
			expect(table.frames.length).toBeGreaterThan(5);
			expect(table.totalDecompressedBytes).toBe(plain.byteLength);

			// Full decompression matches plain byte-for-byte.
			expect(decompressSeekableZstdFileSync(filePath).equals(plain)).toBe(true);

			// Streaming frame iteration matches plain byte-for-byte.
			const streamed: Buffer[] = [];
			forEachSeekableZstdFrameSync(fd, frame => {
				streamed.push(Buffer.from(frame));
			});
			expect(Buffer.concat(streamed).equals(plain)).toBe(true);

			// Range reads: start, middle, spanning 2 frames, spanning 3 frames, end, zero-length.
			const ranges: [number, number][] = [
				[0, 128],
				[4090, 200],
				[4095, 2],
				[4096, 4096],
				[3000, 9500],
				[plain.byteLength - 64, 64],
				[plain.byteLength, 0],
			];
			for (const [offset, len] of ranges) {
				const got = readSeekableZstdRangeSync(fd, offset, len, table);
				expect(got.equals(plain.subarray(offset, offset + len))).toBe(true);
			}

			// Out-of-bounds range read fails cleanly.
			expect(() => readSeekableZstdRangeSync(fd, plain.byteLength - 10, 20, table)).toThrow(SeekableZstdError);

			// Standard CLI `zstd -d` compatibility check (skippable seek table frame is transparent).
			if (Bun.which("zstd")) {
				const proc = Bun.spawnSync(["zstd", "-d", "-c", filePath], { stdout: "pipe", stderr: "pipe" });
				expect(proc.exitCode).toBe(0);
				expect(Buffer.from(proc.stdout).equals(plain)).toBe(true);
			}
		});
	});

	it("handles empty 0-byte input cleanly", () => {
		const encoded = encodeSeekableZstd(Buffer.alloc(0));
		withTempFile(encoded, (filePath, fd) => {
			const table = readSeekableZstdTableSync(fd);
			expect(table.frames).toHaveLength(0);
			expect(table.totalDecompressedBytes).toBe(0);
			expect(decompressSeekableZstdFileSync(filePath).byteLength).toBe(0);
			expect(readSeekableZstdRangeSync(fd, 0, 0, table).byteLength).toBe(0);
		});
	});

	it("rejects plain zstd without seek table, reserved descriptor bits, >4 MiB frames, corrupt blocks, and bad checksums", () => {
		const plain = Buffer.from("synthetic archive payload\n".repeat(300), "utf8");

		// 1. Plain single-frame zstd (no seek table): must be rejected per contract.
		const plainZst = Buffer.from(Bun.zstdCompressSync(plain));
		withTempFile(plainZst, (_p, fd) => {
			expect(() => readSeekableZstdTableSync(fd)).toThrow(SeekableZstdError);
		});

		// 2. Non-zero reserved bits in seek table descriptor.
		const badReserved = Buffer.from(encodeSeekableZstd(plain, { frameSize: 2048 }));
		badReserved[badReserved.byteLength - 5] = 0x04;
		withTempFile(badReserved, (_p, fd) => {
			expect(() => readSeekableZstdTableSync(fd)).toThrow(SeekableZstdError);
		});

		// 3. Declared decompressed frame size > 4 MiB (contract memory bound).
		const oversizedFrame = Buffer.alloc(17 + 8);
		oversizedFrame.writeUInt32LE(SEEKABLE_ZSTD_SKIPPABLE_MAGIC, 0);
		oversizedFrame.writeUInt32LE(17, 4); // 1 * 8 + 9
		oversizedFrame.writeUInt32LE(0, 8);
		oversizedFrame.writeUInt32LE(SEEKABLE_ZSTD_MAX_FRAME_BYTES + 1, 12);
		oversizedFrame.writeUInt32LE(1, 16);
		oversizedFrame.writeUInt8(0, 20);
		oversizedFrame.writeUInt32LE(SEEKABLE_ZSTD_FOOTER_MAGIC, 21);
		withTempFile(oversizedFrame, (_p, fd) => {
			expect(() => readSeekableZstdTableSync(fd)).toThrow(SeekableZstdError);
		});

		// 4. Corrupted compressed frame bytes.
		const corrupted = Buffer.from(encodeSeekableZstd(plain, { frameSize: 2048 }));
		corrupted[10] ^= 0xff;
		corrupted[11] ^= 0xaa;
		withTempFile(corrupted, (filePath, fd) => {
			const table = readSeekableZstdTableSync(fd);
			expect(table.frames.length).toBeGreaterThan(1);
			expect(() => decompressSeekableZstdFileSync(filePath)).toThrow(SeekableZstdError);
			expect(() => readSeekableZstdRangeSync(fd, 0, 32, table)).toThrow(SeekableZstdError);
		});

		// 5. Checksum mismatch when checksumFlag is set.
		const badChecksum = Buffer.from(encodeSeekableZstd(plain, { frameSize: 2048, checksums: true }));
		// Flip bit in first frame's checksum (starts right after 8-byte skippable header + 8 bytes of cSize/dSize).
		const tableStart = badChecksum.byteLength - (8 + Math.ceil(plain.byteLength / 2048) * 12 + 9);
		badChecksum[tableStart + 16] ^= 0x01;
		withTempFile(badChecksum, (filePath, _fd) => {
			try {
				decompressSeekableZstdFileSync(filePath);
				expect.unreachable("expected checksum mismatch");
			} catch (err) {
				expect(err).toBeInstanceOf(SeekableZstdError);
				expect((err as SeekableZstdError).code).toBe("ERR_SEEKABLE_ZSTD");
			}
		});
	});

	it("survives 300 seeded boundary round-trip and malformed-input fuzz cases", () => {
		let seed = 0x5eed_cafe;
		const nextU32 = (): number => {
			seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
			return seed;
		};
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "seekable-zstd-fuzz-"));
		const filePath = path.join(dir, "fuzz.jsonl.zst");
		try {
			// 150 seeded valid round-trip + boundary range reads across random frame sizes.
			for (let i = 0; i < 150; i++) {
				const len = i === 0 ? 0 : (nextU32() % 6000) + 1;
				const frameSize = 1 + (nextU32() % 1500);
				const checksums = (nextU32() & 1) === 1;
				const plain = Buffer.allocUnsafe(len);
				for (let j = 0; j < len; j++) plain[j] = nextU32() & 0xff;
				const encoded = encodeSeekableZstd(plain, { frameSize, level: 1, checksums });
				fs.writeFileSync(filePath, encoded);
				const fd = fs.openSync(filePath, "r");
				try {
					const table = readSeekableZstdTableSync(fd);
					expect(table.totalDecompressedBytes).toBe(len);
					if (len > 0) {
						const off = nextU32() % len;
						const rlen = nextU32() % (len - off + 1);
						const slice = readSeekableZstdRangeSync(fd, off, rlen, table);
						expect(slice.equals(plain.subarray(off, off + rlen))).toBe(true);
					}
				} finally {
					fs.closeSync(fd);
				}
			}

			// 150 seeded mutated/truncated/random buffers must never panic or throw non-SeekableZstdError.
			const base = encodeSeekableZstd(Buffer.from("fuzz-seed-payload\n".repeat(120)), {
				frameSize: 512,
				checksums: true,
			});
			for (let i = 0; i < 150; i++) {
				let mutated: Buffer;
				const mode = i % 3;
				if (mode === 0) {
					// Random truncation.
					const cut = nextU32() % Math.max(1, base.byteLength);
					mutated = base.subarray(0, cut);
				} else if (mode === 1) {
					// Bit flip at random offset in frame or seek table.
					mutated = Buffer.from(base);
					const pos = nextU32() % mutated.byteLength;
					mutated[pos] ^= 1 << (nextU32() % 8);
				} else {
					// Arbitrary random bytes.
					const rlen = nextU32() % 256;
					mutated = Buffer.allocUnsafe(rlen);
					for (let j = 0; j < rlen; j++) mutated[j] = nextU32() & 0xff;
				}
				fs.writeFileSync(filePath, mutated);
				try {
					decompressSeekableZstdFileSync(filePath);
				} catch (err) {
					expect(err).toBeInstanceOf(SeekableZstdError);
				}
			}
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});
