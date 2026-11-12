import { execFile } from "node:child_process";

// Printout-style images rendered on this machine: text laid out as SVG in Berkeley
// Mono (installed for the mormo user only), rasterised by rsvg-convert. Nothing is
// uploaded anywhere; the font stays on the owner's own machines.

export type PrintStyle = "greenbar" | "terminal" | "receipt";

const FONT = "Berkeley Mono";
const SIZE = 16;
const CHAR_W = SIZE * 0.6; // Berkeley Mono advance width
const MAX_LINES = 400;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Hard-wrap to a column width, keeping existing line breaks and indentation. */
export function wrap(text: string, cols: number): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\t/g, "    ").replace(/\r/g, "").split("\n")) {
    let line = raw;
    while (line.length > cols) {
      let cut = line.lastIndexOf(" ", cols);
      if (cut < cols * 0.5) cut = cols;
      out.push(line.slice(0, cut).trimEnd());
      line = line.slice(cut).replace(/^ /, "");
    }
    out.push(line);
  }
  return out.slice(0, MAX_LINES);
}

/** Small deterministic PRNG so the same text renders the same way. */
function rng(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return ((h ^= h >>> 16) >>> 0) / 4294967296;
  };
}

/** A light grey rule across part of a text row (chart gridlines). Rows count lines of text. */
export interface Rule {
  row: number;
  fromCol: number;
  toCol: number;
}

export function printoutSvg(text: string, style: PrintStyle, title?: string, rules: Rule[] = []): string {
  const cols = style === "receipt" ? 42 : 80;
  const body = wrap(title ? `${title}\n${"=".repeat(Math.min(cols, title.length))}\n\n${text}` : text, cols);
  const lh = style === "receipt" ? 22 : 24;
  const rand = rng(text);

  if (style === "terminal") {
    const pad = 36;
    const w = Math.ceil(cols * CHAR_W + pad * 2);
    const h = body.length * lh + pad * 2;
    const lines = body.map((l, i) => `<text x="${pad}" y="${pad + (i + 0.8) * lh}" xml:space="preserve">${esc(l)}</text>`).join("");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><filter id="glow" x="-5%" y="-5%" width="110%" height="110%"><feGaussianBlur stdDeviation="2.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
<radialGradient id="crt" cx="50%" cy="50%" r="75%"><stop offset="0" stop-color="#0b1a0e"/><stop offset="1" stop-color="#020503"/></radialGradient>
<pattern id="scan" width="4" height="4" patternUnits="userSpaceOnUse"><rect width="4" height="2" fill="#000" opacity=".22"/></pattern></defs>
<rect width="100%" height="100%" fill="url(#crt)"/>
<g font-family="${FONT}" font-size="${SIZE}" fill="#7dff9a" filter="url(#glow)">${lines}</g>
<rect width="100%" height="100%" fill="url(#scan)"/></svg>`;
  }

  if (style === "receipt") {
    const pad = 28;
    const w = Math.ceil(cols * CHAR_W + pad * 2);
    const h = body.length * lh + pad * 2 + 30;
    const lines = body
      .map((l, i) => `<text x="${pad}" y="${pad + 20 + (i + 0.8) * lh}" opacity="${(0.72 + rand() * 0.2).toFixed(2)}" xml:space="preserve">${esc(l)}</text>`)
      .join("");
    const teeth = Array.from({ length: Math.ceil(w / 12) }, (_, i) => `${i * 12},${h} ${i * 12 + 6},${h - 7} ${i * 12 + 12},${h}`).join(" ");
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<rect width="100%" height="100%" fill="#f6f3ec"/>
<g font-family="${FONT}" font-size="${SIZE - 1}" fill="#3a3a3a">${lines}</g>
<polygon points="0,${h} ${teeth} ${w},${h}" fill="#d9d4c7"/></svg>`;
  }

  // greenbar: 80-column continuous-form paper, bands every 3 lines, tractor holes, perforations.
  const margin = 70;
  const top = 50;
  const w = Math.ceil(cols * CHAR_W + margin * 2);
  const h = Math.max(top * 2 + body.length * lh, top * 2 + 18 * lh);
  const bands: string[] = [];
  for (let y = top, n = 0; y < h - top; y += lh * 3, n++) if (n % 2 === 0) bands.push(`<rect x="${margin - 16}" y="${y}" width="${w - margin * 2 + 32}" height="${lh * 3}" fill="#d7ecd6"/>`);
  const holes: string[] = [];
  for (let y = 24; y < h; y += 36) holes.push(`<circle cx="26" cy="${y}" r="8"/><circle cx="${w - 26}" cy="${y}" r="8"/>`);
  const lines = body
    .map((l, i) => {
      // Dot-matrix wobble: each line sits a little off and inks a little unevenly.
      const dx = (rand() - 0.5) * 0.8;
      const op = (0.78 + rand() * 0.18).toFixed(2);
      return `<text x="${(margin + dx).toFixed(2)}" y="${top + (i + 0.78) * lh}" opacity="${op}" xml:space="preserve">${esc(l)}</text>`;
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><filter id="ink" x="0" y="0" width="100%" height="100%"><feTurbulence type="fractalNoise" baseFrequency="1.6" numOctaves="1" seed="4" result="n"/>
<feDisplacementMap in="SourceGraphic" in2="n" scale="0.9"/><feGaussianBlur stdDeviation="0.28"/></filter></defs>
<rect width="100%" height="100%" fill="#fbfbf6"/>
${bands.join("")}
<line x1="52" y1="0" x2="52" y2="${h}" stroke="#c9c9c0" stroke-dasharray="3 4"/><line x1="${w - 52}" y1="0" x2="${w - 52}" y2="${h}" stroke="#c9c9c0" stroke-dasharray="3 4"/>
<g fill="#e9e9e2" stroke="#cfcfc5">${holes.join("")}</g>
<g stroke="#7d8a7d" stroke-width="1" opacity="0.32">${rules
    .map((r) => {
      const y = (top + (r.row + (title ? 3 : 0) + 0.52) * lh).toFixed(1);
      return `<line x1="${(margin + r.fromCol * CHAR_W).toFixed(1)}" y1="${y}" x2="${(margin + r.toCol * CHAR_W).toFixed(1)}" y2="${y}"/>`;
    })
    .join("")}</g>
<g font-family="${FONT}" font-size="${SIZE}" fill="#1f2a44" filter="url(#ink)">${lines}</g></svg>`;
}

/** SVG → PNG at 2x, via rsvg-convert (stdin to stdout, no shell). */
export function rasterize(svg: string, bin = "/usr/bin/rsvg-convert"): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(bin, ["-f", "png", "-z", "2"], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024, timeout: 30_000 }, (err, stdout) =>
      err ? reject(err) : resolve(stdout as Buffer),
    );
    child.stdin?.end(svg);
  });
}
