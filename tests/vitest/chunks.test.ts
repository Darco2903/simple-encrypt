import { randomBytes } from "crypto";
import { Readable, Transform } from "stream";
import { describe, expect, it } from "vitest";
import { AES_256_CTR, EncryptKey } from "../../src/index.js";
import { FixedChunkTransform } from "../../src/utils/FixedChunkTransform.js";

const MB = 1024 * 1024;
/** Read sizes, like createReadStream's highWaterMark: smaller than, equal to, larger than and not aligned with 1 MB. */
const READ_SIZES = [64 * 1024, MB, 4 * MB, 700_001];

/** Splits `data` into pieces of `size` bytes, like a stream reading it. */
function split(data: Buffer, size: number): Buffer[] {
    const pieces: Buffer[] = [];
    for (let i = 0; i < data.length; i += size) pieces.push(data.subarray(i, i + size));
    return pieces;
}

/** Streams `pieces` through `transforms` and returns each output chunk as it came out. */
async function run(pieces: Buffer[], ...transforms: Transform[]): Promise<Buffer[]> {
    let stream: Readable = Readable.from(pieces);
    for (const transform of transforms) stream = stream.pipe(transform);
    const out: Buffer[] = [];
    // "data" events give the chunks one by one; async iteration could merge them.
    await new Promise<void>((resolve, reject) => {
        stream.on("data", (chunk: Buffer) => out.push(chunk)).on("end", resolve).on("error", reject);
    });
    return out;
}

// Two full 1 MB chunks and a partial one.
const plain = randomBytes(2 * MB + MB / 2 + 123);
const se = new AES_256_CTR(EncryptKey.generate());
const encrypted = se.encrypt(plain);

describe("FixedChunkTransform", () => {
    it("should emit chunks of exactly chunkSize, then the rest", async () => {
        for (const size of READ_SIZES) {
            const out = await run(split(plain, size), new FixedChunkTransform(MB));
            expect(
                out.map((chunk) => chunk.length),
                `read size ${size}`,
            ).toEqual([MB, MB, plain.length - 2 * MB]);
            expect(Buffer.concat(out).equals(plain), `read size ${size}`).toBe(true);
        }
    });

    it("should pass large input chunks on without copying them", async () => {
        const input = randomBytes(3 * MB);
        const out = await run([input], new FixedChunkTransform(MB));
        expect(out).toHaveLength(3);
        for (const chunk of out) expect(chunk.buffer).toBe(input.buffer);
    });
});

describe("AES_256_CTR streams across 1 MB chunks", () => {
    it("should decipher like decrypt(), whatever the read size", async () => {
        for (const size of READ_SIZES) {
            const out = await run(split(encrypted, size), se.fixedChunkTransform, se.decipher);
            expect(Buffer.concat(out).equals(plain), `read size ${size}`).toBe(true);
        }
    });

    it("should cipher like encrypt(), whatever the read size", async () => {
        for (const size of READ_SIZES) {
            const out = await run(split(plain, size), se.fixedChunkTransform, se.cipher);
            expect(Buffer.concat(out).equals(encrypted), `read size ${size}`).toBe(true);
        }
    });

    /** [start, end) ranges: inside a chunk, across a chunk boundary, spanning chunks, whole file, end of file. */
    const RANGES: [number, number][] = [
        [0, 10],
        [MB - 10, MB + 10],
        [MB + MB / 2, 2 * MB + 7],
        [0, plain.length],
        [plain.length - 5, plain.length],
    ];

    it("should return exactly the requested bytes with decipherRange", async () => {
        for (const [start, end] of RANGES) {
            for (const size of READ_SIZES) {
                const { transform, readStart } = se.decipherRange(start, end);
                // What createReadStream(file, { start: readStart, end: end - 1 }) reads.
                const out = await run(split(encrypted.subarray(readStart, end), size), se.fixedChunkTransform, transform);
                expect(Buffer.concat(out).equals(plain.subarray(start, end)), `[${start}, ${end}) read size ${size}`).toBe(
                    true,
                );
            }
        }
    });

    it("should return exactly the requested bytes with cipherRange", async () => {
        for (const [start, end] of RANGES) {
            for (const size of READ_SIZES) {
                const { transform, readStart } = se.cipherRange(start, end);
                const out = await run(split(plain.subarray(readStart, end), size), se.fixedChunkTransform, transform);
                expect(
                    Buffer.concat(out).equals(encrypted.subarray(start, end)),
                    `[${start}, ${end}) read size ${size}`,
                ).toBe(true);
            }
        }
    });
});
