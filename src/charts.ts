import type { Rule } from "./render.js";
import { formatLocal } from "./time.js";
import type { Report } from "./report-template.js";

// The house price chart, as worked out with the owner (2026-11-12): a greenbar wire printout
// with an old dot-matrix plot. One "*" per period close, ":" filling in bigger moves between
// neighbours (dots needn't touch, so row spacing doesn't matter), a plain ASCII axis, and
// light grey rules across the plot at round price levels. ZCZC/NNNN framing, SUMMARY and
// SOURCE sections, uppercase.

export interface Bar {
  t: number; // ms
  c: number; // close
  h?: number;
  l?: number;
}

const PLOT_W = 64;
const PLOT_H = 16;
const LABEL_W = 9;

/** Round step for gridlines: 1, 2 or 5 × a power of ten, giving 3–6 lines. */
export function niceStep(range: number, lines = 4): number {
  const raw = range / lines;
  const p = 10 ** Math.floor(Math.log10(raw));
  for (const m of [1, 2, 5, 10]) if (m * p >= raw) return m * p;
  return 10 * p;
}

export function fmtPrice(v: number): string {
  if (v >= 1000) return v.toLocaleString("en-US", { maximumFractionDigits: 0 });
  if (v >= 1) return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v.toPrecision(3);
}

/** Resample to one close per column (the last bar in each time slot). */
function columns(bars: Bar[], width: number): (number | undefined)[] {
  const t0 = bars[0]!.t;
  const t1 = bars[bars.length - 1]!.t;
  const span = Math.max(1, t1 - t0);
  const cols: (number | undefined)[] = Array(width).fill(undefined);
  for (const b of bars) cols[Math.min(width - 1, Math.floor(((b.t - t0) / span) * width))] = b.c;
  return cols;
}

export function plot(bars: Bar[], tz: string, width = PLOT_W, height = PLOT_H): { lines: string[]; rules: Rule[] } {
  const cols = columns(bars, width);
  const vals = bars.map((b) => b.c);
  let lo = Math.min(...vals);
  let hi = Math.max(...vals);
  if (hi === lo) (hi += Math.abs(hi) * 0.01 || 1), (lo -= Math.abs(lo) * 0.01 || 1);
  const step = niceStep(hi - lo);
  const rowOf = (v: number) => Math.round(((hi - v) / (hi - lo)) * (height - 1));
  const grid: string[][] = Array.from({ length: height }, () => Array(width).fill(" "));
  let prev: number | undefined;
  for (let x = 0; x < width; x++) {
    const v = cols[x];
    if (v === undefined) continue;
    const r = rowOf(v);
    if (prev !== undefined && Math.abs(r - prev) > 1) {
      const [a, b] = r > prev ? [prev + 1, r - 1] : [r + 1, prev - 1];
      for (let y = a; y <= b; y++) grid[y]![x] = ":";
    }
    grid[y(r)]![x] = "*";
    prev = r;
  }
  function y(r: number) {
    return Math.max(0, Math.min(height - 1, r));
  }
  // Gridline rows at round levels, labelled on the axis.
  const levels = new Map<number, number>();
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) levels.set(rowOf(v), v);
  const lines: string[] = [];
  const rules: Rule[] = [];
  for (let r = 0; r < height; r++) {
    const level = levels.get(r);
    const label = level !== undefined ? fmtPrice(level).padStart(LABEL_W - 2) + " +" : " ".repeat(LABEL_W - 1) + "|";
    lines.push(`${label}${grid[r]!.join("")}`.trimEnd());
    if (level !== undefined) rules.push({ row: r, fromCol: LABEL_W, toCol: LABEL_W + width });
  }
  lines.push(" ".repeat(LABEL_W - 1) + "+" + "-".repeat(width));
  // Four time labels along the bottom.
  const t0 = bars[0]!.t;
  const t1 = bars[bars.length - 1]!.t;
  const longSpan = t1 - t0 > 4 * 86400_000;
  const axis = Array(LABEL_W + width + 12).fill(" ");
  for (let k = 0; k < 4; k++) {
    const t = t0 + ((t1 - t0) * k) / 3;
    const s = (longSpan
      ? new Date(t).toLocaleDateString("en-US", { timeZone: tz, month: "short", day: "numeric" })
      : new Date(t).toLocaleString("en-US", { timeZone: tz, weekday: "short", hour: "numeric" })
    ).toUpperCase();
    const pos = Math.min(LABEL_W + width - s.length, Math.max(LABEL_W, LABEL_W + Math.round((width * k) / 3) - Math.floor(s.length / 2)));
    for (let i = 0; i < s.length; i++) axis[pos + i] = s[i]!;
  }
  lines.push(axis.join("").trimEnd());
  return { lines, rules };
}

export interface ChartSpec {
  symbol: string;
  name?: string;
  rangeLabel: string; // e.g. "48H", "1Y"
  bars: Bar[];
  source: string;
  tz: string;
  now: number;
  notes?: string[];
}

/**
 * The same chart as a report page in the shared template: a line plot of every close, then the
 * numbers, notes and source. What price_chart publishes unless the owner asked for the printout.
 */
export function chartReport(s: ChartSpec): Report {
  const first = s.bars[0]!;
  const last = s.bars[s.bars.length - 1]!;
  const hi = Math.max(...s.bars.map((b) => b.h ?? b.c));
  const lo = Math.min(...s.bars.map((b) => b.l ?? b.c));
  const chg = ((last.c - first.c) / first.c) * 100;
  const pct = `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
  const long = last.t - first.t > 4 * 86400_000;
  const x = (t: number) =>
    long
      ? new Date(t).toLocaleDateString("en-US", { timeZone: s.tz, month: "short", day: "numeric", ...(last.t - first.t > 300 * 86400_000 ? { year: "2-digit" } : {}) })
      : new Date(t).toLocaleString("en-US", { timeZone: s.tz, weekday: "short", hour: "numeric", minute: "2-digit" });
  const sym = s.symbol.toUpperCase();
  return {
    kind: "chart",
    title: `${sym} ${s.rangeLabel}${s.name ? `: ${s.name}` : ""}`,
    headline: `${sym} is ${chg >= 0 ? "up" : "down"} ${Math.abs(chg).toFixed(2)}% over ${s.rangeLabel}, last ${fmtPrice(last.c)}.`,
    sections: [
      { title: `${sym} ${s.rangeLabel}`, chart: { label: sym, unit: "USD", points: s.bars.map((b) => ({ x: x(b.t), y: b.c })) } },
      {
        title: "Numbers",
        rows: [
          { label: "Last", value: fmtPrice(last.c), note: formatLocal(last.t, s.tz) },
          { label: `${s.rangeLabel} change`, value: pct },
          { label: "High", value: fmtPrice(hi) },
          { label: "Low", value: fmtPrice(lo) },
        ],
      },
      ...(s.notes?.length ? [{ title: "Notes", items: s.notes.map((text) => ({ text })) }] : []),
      { title: "Source", text: `${s.source}. ${s.bars.length} closes plotted.` },
    ],
  };
}

/** The whole printout: header, summary, plot, notes, source. Returns text and rule rows. */
export function chartPrintout(s: ChartSpec): { text: string; rules: Rule[] } {
  const first = s.bars[0]!;
  const last = s.bars[s.bars.length - 1]!;
  const highs = s.bars.map((b) => b.h ?? b.c);
  const lows = s.bars.map((b) => b.l ?? b.c);
  const hi = Math.max(...highs);
  const lo = Math.min(...lows);
  const hiBar = s.bars[highs.indexOf(hi)]!;
  const loBar = s.bars[lows.indexOf(lo)]!;
  const chg = ((last.c - first.c) / first.c) * 100;
  const week = last.t - first.t <= 7 * 86400_000;
  const when = (t: number) =>
    new Date(t)
      .toLocaleString("en-US", week ? { timeZone: s.tz, weekday: "short", hour: "numeric", minute: "2-digit" } : { timeZone: s.tz, month: "short", day: "numeric", year: "numeric" })
      .replace(",", "")
      .toUpperCase();
  const stamp = new Date(s.now);
  const dtg = `${String(stamp.getUTCDate()).padStart(2, "0")}${String(stamp.getUTCHours()).padStart(2, "0")}${String(stamp.getUTCMinutes()).padStart(2, "0")}Z ${stamp.toLocaleString("en-US", { month: "short", timeZone: "UTC" }).toUpperCase()} ${String(stamp.getUTCFullYear()).slice(2)}`;
  const title = `MORMO WIRE // ${s.symbol.toUpperCase()} ${s.rangeLabel}`;
  const head = [`ZCZC MMW${String(stamp.getUTCHours() * 60 + stamp.getUTCMinutes()).padStart(4, "0")} MKT ${dtg}`, title, formatLocal(s.now, s.tz).toUpperCase(), ""];
  const summary = [
    "--- SUMMARY " + "-".repeat(66),
    // Kept under 80 columns: a wrapped line would push the gridlines off their price levels.
    `* LAST ${fmtPrice(last.c)}   ${s.rangeLabel} CHANGE ${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`.slice(0, 78),
    `* HIGH ${fmtPrice(hi)} (${when(hiBar.t)})   LOW ${fmtPrice(lo)} (${when(loBar.t)})`.slice(0, 78),
    ...(s.name ? [`* ${s.name.toUpperCase()}`.slice(0, 78)] : []),
    "",
  ];
  const { lines, rules } = plot(s.bars, s.tz);
  const plotStart = head.length + summary.length;
  const tail = [
    "",
    ...(s.notes?.length ? ["--- NOTES " + "-".repeat(68), ...s.notes.map((n) => `* ${n.toUpperCase()}`), ""] : []),
    "--- SOURCE " + "-".repeat(67),
    `* ${s.source.toUpperCase()}`.slice(0, 78),
    `* ONE * PER CLOSE (${s.bars.length} BARS), ':' FILLS BIG MOVES, HIGH/LOW INTRABAR`,
    "",
    "NNNN",
  ];
  const text = [...head, ...summary, ...lines, ...tail].join("\n");
  return { text, rules: rules.map((r) => ({ ...r, row: r.row + plotStart })) };
}
