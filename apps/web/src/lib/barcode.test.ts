import { describe, expect, it } from "vitest";
import { CELLS, decodeCells, encodeCells, latencyFrom, readStrip } from "./barcode";

describe("measurement barcode", () => {
  it("round-trips timestamps", () => {
    for (const ts of [0, 1, 1_765_000_000_123, 2 ** 40 - 1, 123_456_789]) {
      const cells = encodeCells(ts);
      expect(cells).toHaveLength(CELLS);
      expect(decodeCells(cells)).toBe(ts % 2 ** 40);
    }
  });

  it("rejects a flipped bit (checksum) and broken guards", () => {
    const cells = encodeCells(1_765_000_000_123);
    const flipped = [...cells];
    flipped[10] = flipped[10] ? 0 : 1;
    expect(decodeCells(flipped)).toBeNull();
    const guard = [...cells];
    guard[0] = 0;
    expect(decodeCells(guard)).toBeNull();
  });

  it("computes latency across the 2^40 wrap", () => {
    expect(latencyFrom(2 ** 40 - 100, 2 ** 40 + 150)).toBe(250);
    expect(latencyFrom(1000, 1250)).toBe(250);
  });

  it("reads cells back from pixels", () => {
    const ts = 1_765_000_000_999;
    const w = CELLS * 6;
    const h = 10;
    const data = new Uint8ClampedArray(w * h * 4);
    encodeCells(ts).forEach((c, i) => {
      for (let x = i * 6; x < i * 6 + 6; x++)
        for (let y = 0; y < h; y++) {
          const o = (y * w + x) * 4;
          data[o] = data[o + 1] = data[o + 2] = c ? 250 : 5;
          data[o + 3] = 255;
        }
    });
    expect(readStrip(data, w, h)).toBe(ts % 2 ** 40);
  });
});
