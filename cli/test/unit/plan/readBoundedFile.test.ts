import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { asBytes } from "../../../src/plan/bytes";
import { readBoundedFile } from "../../../src/plan/dispositions";

const LIMIT = 16;
const folders: Array<string> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe("readBoundedFile", () => {
  it("reads at most one byte past the limit of a zero-size file that gives more bytes", () => {
    const folder = fs.mkdtempSync(join(tmpdir(), "read-bounded-"));
    folders.push(folder);
    const path = join(folder, "source");
    fs.writeFileSync(path, "");
    // A file that reports size 0 yet keeps giving bytes, as a file under /proc does: each read fills its request. The
    // spy is the boundary of the reader, so it sees how many bytes the reader asks for, and a request past the limit
    // plus one byte throws instead of reading on.
    const requests: Array<number> = [];
    vi.spyOn(fs, "readSync").mockImplementation((...args: Array<unknown>): number => {
      const [, buffer, offset, length] = args;
      if (!ArrayBuffer.isView(buffer) || typeof offset !== "number" || typeof length !== "number") {
        throw new Error("readSync called without a buffer, an offset, and a length");
      }
      requests.push(length);
      if (requests.reduce((total, request) => total + request, 0) > LIMIT + 1) {
        throw new Error("asked past limit + 1");
      }
      new Uint8Array(buffer.buffer, buffer.byteOffset + offset, length).fill("x".charCodeAt(0));
      return length;
    });
    expect(() => readBoundedFile("source", asBytes(path), LIMIT)).toThrow(
      `source holds more than the ${LIMIT} bytes that the gate reads`,
    );
    expect(requests.reduce((total, request) => total + request, 0)).toBe(LIMIT + 1);
  });
});
