// A minimal QR code encoder for the deposit address, so the dashboard needs no dependency and
// no third-party image service (which would learn the address). Fixed to what it's used for:
// version 4 (33x33), error correction L, byte mode, mask 0. That holds up to 78 bytes, plenty
// for "ethereum:0x...". Any mask is valid QR; mask choice only tunes scanning.

const SIZE = 33;
const DATA_CODEWORDS = 80;
const ECC_CODEWORDS = 20;

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

export function reedSolomon(data: number[], degree: number): number[] {
  const div: number[] = Array(degree).fill(0);
  div[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      div[j] = gfMul(div[j]!, root);
      if (j + 1 < degree) div[j]! ^= div[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  const res: number[] = Array(degree).fill(0);
  for (const b of data) {
    const factor = b ^ res.shift()!;
    res.push(0);
    div.forEach((c, i) => (res[i]! ^= gfMul(c, factor)));
  }
  return res;
}

/** The module grid, true = dark, [y][x]. */
export function qrMatrix(text: string): boolean[][] {
  const bytes = [...Buffer.from(text, "utf8")];
  if (bytes.length > DATA_CODEWORDS - 2) throw new Error("too long for this QR encoder");
  const bits: number[] = [];
  const put = (v: number, n: number) => {
    for (let i = n - 1; i >= 0; i--) bits.push((v >>> i) & 1);
  };
  put(0b0100, 4);
  put(bytes.length, 8);
  for (const b of bytes) put(b, 8);
  put(0, Math.min(4, DATA_CODEWORDS * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data: number[] = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < DATA_CODEWORDS; pad ^= 0xec ^ 0x11) data.push(pad);
  const all = [...data, ...reedSolomon(data, ECC_CODEWORDS)];

  const m: boolean[][] = Array.from({ length: SIZE }, () => Array(SIZE).fill(false));
  const fn: boolean[][] = Array.from({ length: SIZE }, () => Array(SIZE).fill(false));
  const set = (x: number, y: number, dark: boolean) => {
    m[y]![x] = dark;
    fn[y]![x] = true;
  };
  for (let i = 0; i < SIZE; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++)
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy;
        if (x < 0 || y < 0 || x >= SIZE || y >= SIZE) continue;
        const d = Math.max(Math.abs(dx), Math.abs(dy));
        set(x, y, d !== 2 && d !== 4);
      }
  }
  for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(26 + dx, 26 + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);

  // Format: ECC level L (01), mask 0, BCH(15,5), XOR mask.
  const fmtData = (0b01 << 3) | 0;
  let rem = fmtData;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const fmt = ((fmtData << 10) | rem) ^ 0x5412;
  const bit = (i: number) => ((fmt >>> i) & 1) === 1;
  for (let i = 0; i <= 5; i++) set(8, i, bit(i));
  set(8, 7, bit(6));
  set(8, 8, bit(7));
  set(7, 8, bit(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) set(SIZE - 1 - i, 8, bit(i));
  for (let i = 8; i < 15; i++) set(8, SIZE - 15 + i, bit(i));
  set(8, SIZE - 8, true);

  let i = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < SIZE; vert++)
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? SIZE - 1 - vert : vert;
        if (fn[y]![x] || i >= all.length * 8) continue;
        m[y]![x] = ((all[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
        i++;
      }
  }
  for (let y = 0; y < SIZE; y++) for (let x = 0; x < SIZE; x++) if (!fn[y]![x] && (x + y) % 2 === 0) m[y]![x] = !m[y]![x];
  return m;
}

export function qrSvg(text: string, scale = 6): string {
  const m = qrMatrix(text);
  const q = 4;
  const n = (SIZE + 2 * q) * scale;
  let path = "";
  m.forEach((row, y) => row.forEach((d, x) => d && (path += `M${(x + q) * scale},${(y + q) * scale}h${scale}v${scale}h-${scale}z`)));
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}"><rect width="100%" height="100%" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
