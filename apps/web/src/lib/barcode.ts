/**
 * Measurement barcode, shared by the sender's test-pattern overlay (Rust: sender/src/pattern.rs), the CI publisher
 * and the viewer's diagnostics. Keep all three in sync.
 *
 * Layout (relative to the video frame, so it survives scaling):
 *   strip x ∈ [0, 0.5·W), y ∈ [0.955·H, 0.995·H), split into 52 equal cells, left to right:
 *   [white][black] 48 data cells [black][white]
 *   data = 40-bit timestamp in ms (mod 2^40), MSB first, then an 8-bit checksum (sum of the 5 timestamp bytes mod 256).
 *   white = 1, black = 0.
 */
export const CELLS = 52;
export const STRIP = { x0: 0, x1: 0.5, y0: 0.955, y1: 0.995 } as const;
const TS_BITS = 40;
const MOD = 2 ** TS_BITS;

export function checksum(ts: number): number {
  let sum = 0;
  let v = ts;
  for (let i = 0; i < 5; i++) {
    sum += v % 256;
    v = Math.floor(v / 256);
  }
  return sum % 256;
}

/** The 52 cell values (1 = white) for a timestamp. */
export function encodeCells(timestampMs: number): number[] {
  const ts = Math.floor(timestampMs) % MOD;
  const cells = [1, 0];
  for (let i = TS_BITS - 1; i >= 0; i--) cells.push(Math.floor(ts / 2 ** i) % 2);
  const sum = checksum(ts);
  for (let i = 7; i >= 0; i--) cells.push((sum >> i) & 1);
  cells.push(0, 1);
  return cells;
}

/** Decodes cell values; returns the timestamp (mod 2^40) or null if guards or checksum fail. */
export function decodeCells(cells: ArrayLike<number>): number | null {
  if (cells.length !== CELLS) return null;
  if (cells[0] !== 1 || cells[1] !== 0 || cells[50] !== 0 || cells[51] !== 1) return null;
  let ts = 0;
  for (let i = 0; i < TS_BITS; i++) ts = ts * 2 + cells[2 + i]!;
  let sum = 0;
  for (let i = 0; i < 8; i++) sum = sum * 2 + cells[2 + TS_BITS + i]!;
  return checksum(ts) === sum ? ts : null;
}

/** Latency from a decoded timestamp, handling the 2^40 wrap. */
export function latencyFrom(decoded: number, nowMs: number): number {
  const now = Math.floor(nowMs) % MOD;
  let d = now - decoded;
  if (d < -MOD / 2) d += MOD;
  return d;
}

/** Draws the strip for `timestampMs` onto a 2D context covering a w×h frame. */
export function drawBarcode(ctx: CanvasRenderingContext2D, w: number, h: number, timestampMs: number) {
  const cells = encodeCells(timestampMs);
  const x0 = STRIP.x0 * w;
  const cw = ((STRIP.x1 - STRIP.x0) * w) / CELLS;
  const y0 = STRIP.y0 * h;
  const ch = (STRIP.y1 - STRIP.y0) * h;
  cells.forEach((c, i) => {
    ctx.fillStyle = c ? "#fff" : "#000";
    ctx.fillRect(Math.floor(x0 + i * cw), Math.floor(y0), Math.ceil(cw), Math.ceil(ch));
  });
}

/** Reads the strip from RGBA pixels of exactly the strip area (width × height). */
export function readStrip(data: Uint8ClampedArray, width: number, height: number): number | null {
  const cells: number[] = Array.from({ length: CELLS }, () => 0);
  const cw = width / CELLS;
  const ys = [Math.floor(height * 0.35), Math.floor(height * 0.5), Math.floor(height * 0.65)];
  for (let i = 0; i < CELLS; i++) {
    const x = Math.min(width - 1, Math.floor((i + 0.5) * cw));
    let lum = 0;
    for (const y of ys) {
      const o = (y * width + x) * 4;
      lum += 0.299 * data[o]! + 0.587 * data[o + 1]! + 0.114 * data[o + 2]!;
    }
    cells[i] = lum / ys.length > 128 ? 1 : 0;
  }
  return decodeCells(cells);
}
