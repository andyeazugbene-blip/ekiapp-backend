/** A QR code for a web address: byte mode, medium error correction, versions 1 to 10 (up to 213 characters). */
const ECC_PER_BLOCK = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26];
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];
const ALIGNMENT = [[], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0, (_x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** Every square that can hold data in this version, in bits. */
function dataBits(version: number): number {
  const marks = version >= 2 ? Math.floor(version / 7) + 2 : 0;
  return (16 * version + 128) * version + 64 - (marks ? (25 * marks - 10) * marks - 55 : 0) - (version >= 7 ? 36 : 0);
}

function multiply(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) z = (z << 1) ^ ((z >>> 7) * 0x11d) ^ (((y >>> i) & 1) * x);
  return z;
}

function errorCorrection(data: number[], length: number): number[] {
  const divisor = Array.from({ length }, (_, i): number => (i === length - 1 ? 1 : 0));
  for (let i = 0, root = 1; i < length; i += 1, root = multiply(root, 2)) {
    for (let j = 0; j < length; j += 1) divisor[j] = multiply(divisor[j], root) ^ (divisor[j + 1] ?? 0);
  }
  const rest = divisor.map(() => 0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() ?? 0);
    rest.push(0);
    divisor.forEach((value, i) => { rest[i] ^= multiply(value, factor); });
  }
  return rest;
}

function codewords(text: string, version: number): number[] {
  const total = Math.floor(dataBits(version) / 8), blocks = BLOCKS[version], ecc = ECC_PER_BLOCK[version];
  const capacity = total - ecc * blocks;
  const bytes = [...Buffer.from(text, "utf8")];
  const bits: number[] = [];
  const add = (value: number, length: number) => { for (let i = length - 1; i >= 0; i -= 1) bits.push((value >>> i) & 1); };
  add(4, 4);
  add(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach((byte) => add(byte, 8));
  add(0, Math.min(4, capacity * 8 - bits.length));
  add(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) add(pad, 8);
  const data = Array.from({ length: capacity }, (_, i) => bits.slice(i * 8, i * 8 + 8).reduce<number>((sum, bit) => sum * 2 + bit, 0));

  // Shorter blocks come first, then all blocks are woven together.
  const short = blocks - (total % blocks), size = Math.floor(total / blocks) - ecc;
  let from = 0;
  const split = Array.from({ length: blocks }, (_, i) => { const part = data.slice(from, from + size + (i < short ? 0 : 1)); from += part.length; return part; });
  const checks = split.map((part) => errorCorrection(part, ecc));
  const out: number[] = [];
  for (let i = 0; i <= size; i += 1) for (const part of split) if (i < part.length) out.push(part[i]);
  for (let i = 0; i < ecc; i += 1) for (const part of checks) out.push(part[i]);
  return out;
}

/** How hard a pattern is to scan. Lower is better. */
function penalty(dark: boolean[][]): number {
  const size = dark.length;
  let score = 0, count = 0;
  const line = (at: (i: number) => boolean) => {
    let run = 0;
    for (let i = 0; i < size; i += 1) {
      run = i > 0 && at(i) === at(i - 1) ? run + 1 : 1;
      if (run === 5) score += 3; else if (run > 5) score += 1;
      if (i + 11 <= size) {
        const row = Array.from({ length: 11 }, (_, k) => (at(i + k) ? "1" : "0")).join("");
        if (row === "10111010000" || row === "00001011101") score += 40;
      }
    }
  };
  for (let i = 0; i < size; i += 1) {
    line((k) => dark[i][k]);
    line((k) => dark[k][i]);
    for (let k = 0; k < size; k += 1) {
      if (dark[i][k]) count += 1;
      if (i > 0 && k > 0 && dark[i][k] === dark[i - 1][k] && dark[i][k] === dark[i][k - 1] && dark[i][k] === dark[i - 1][k - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs(count * 20 - size * size * 10) / (size * size)) * 10;
}

/** Rows of squares, true where it is dark. */
export function qrSquares(text: string): boolean[][] {
  const length = Buffer.byteLength(text, "utf8");
  const version = ECC_PER_BLOCK.findIndex((ecc, v) => v > 0 && Math.floor(dataBits(v) / 8) - ecc * BLOCKS[v] >= length + (v < 10 ? 2 : 3));
  if (version < 1) throw new Error("This address is too long for a QR code");
  const size = version * 4 + 17;
  const base = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const fixed = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean) => { if (x >= 0 && y >= 0 && x < size && y < size) { base[y][x] = on; fixed[y][x] = true; } };

  for (let i = 0; i < size; i += 1) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy += 1) for (let dx = -4; dx <= 4; dx += 1) { const far = Math.max(Math.abs(dx), Math.abs(dy)); set(cx + dx, cy + dy, far !== 2 && far !== 4); }
  }
  const marks = ALIGNMENT[version], last = marks.length - 1;
  marks.forEach((cy, i) => marks.forEach((cx, j) => {
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy += 1) for (let dx = -2; dx <= 2; dx += 1) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) { const on = ((bits >>> i) & 1) === 1, a = size - 11 + (i % 3), b = Math.floor(i / 3); set(a, b, on); set(b, a, on); }
  }
  const format = (mask: number) => {
    let rest = mask;
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    for (let i = 0; i <= 5; i += 1) set(8, i, bit(i));
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8));
    for (let i = 9; i < 15; i += 1) set(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i += 1) set(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i += 1) set(8, size - 15 + i, bit(i));
    set(8, size - 8, true);
  };
  format(0);

  const words = codewords(text, version);
  let next = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step += 1) {
      for (let j = 0; j < 2; j += 1) {
        const x = right - j, y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (!fixed[y][x] && next < words.length * 8) { base[y][x] = ((words[next >>> 3] >>> (7 - (next & 7))) & 1) === 1; next += 1; }
      }
    }
  }

  let best: { squares: boolean[][]; score: number } | null = null;
  MASKS.forEach((mask, index) => {
    format(index);
    const squares = base.map((row, y) => row.map((on, x) => (fixed[y][x] ? on : on !== mask(x, y))));
    const score = penalty(squares);
    if (!best || score < best.score) best = { squares, score };
  });
  return best!.squares;
}

/** The dark squares as one drawing path, scaled to a box. */
export function qrPath(text: string, x: number, y: number, width: number): string {
  const squares = qrSquares(text), step = width / squares.length;
  return squares.flatMap((row, r) => row.flatMap((on, c) => (on ? [`M${(x + c * step).toFixed(2)} ${(y + r * step).toFixed(2)}h${(step + 0.3).toFixed(2)}v${(step + 0.3).toFixed(2)}h-${(step + 0.3).toFixed(2)}z`] : []))).join("");
}
