import { escapeHtml as esc } from "../pages.js";
import { MONO, TOKENS, UI_CSS } from "./style.js";

// Render helpers for Mormo's private pages, one visual language after the brief design
// (docs/design-system.md). Each returns an HTML string.
//
// Escaping: a parameter named title, label or text is plain text and escaped here. Anything
// named html, meta, detail, error, cells or body is HTML the caller built, with every untrusted
// piece already passed through esc(). That split lets a row's meta hold a pill and a time.

export { esc };
export { UI_CSS, TOKENS, PHONE_MAX } from "./style.js";

export type Tone = "ok" | "warn" | "bad" | "idle" | "acc";

const OK = /^(ok|up|running|building|completed|shipped|ready|allow|done|healthy|downloading|seeding|active)$/;
const BAD = /^(error|erroring|failed|down|block|blocked|refused|rolled ?back|timed ?out|bad)$/;
const WARN = /^(warn|warning|degraded|paused|unknown|expired|denied|stale|stopped|shipping|queued|pending)$/;

/** The tone a state word reads as. Anything not listed is idle (muted). */
export function toneOf(state: string): Tone {
  const s = state.trim().toLowerCase().replace(/_/g, " ");
  if (OK.test(s)) return "ok";
  if (BAD.test(s)) return "bad";
  if (WARN.test(s)) return "warn";
  return "idle";
}

/** A status pill: a short mono word, colored by tone. */
export function pill(text: string, tone: Tone = toneOf(text)): string {
  return `<b class="pill ${tone}">${esc(text)}</b>`;
}

/** "01 LOOPS": the section label, numbered in accent. `extraHtml` sits at the right end (a link, a count). */
export function sectionHead(n: number, label: string, extraHtml = ""): string {
  return `<h2 class="sec"><span class="n">${String(n).padStart(2, "0")}</span>${esc(label)}${extraHtml ? `<span class="x">${extraHtml}</span>` : ""}</h2>`;
}

export interface RowItem {
  /** The title, left, cut to one line. HTML. */
  title: string;
  /** Mono meta, right: times, numbers, a pill. HTML; left out when empty. */
  meta?: string;
  /** One muted line below. HTML; left out when empty. */
  detail?: string;
  /** Only when there is one: a line below in --bad, wrapping. HTML. */
  error?: string;
  /** Let the detail wrap instead of cutting it to one line (a reason worth reading in full). */
  wrap?: boolean;
  /** The whole row becomes one tap target. */
  href?: string;
}

/** A compact list row: one line at phone width, with an optional line below. */
export function row(r: RowItem): string {
  const inner = `<span class="l"><span class="t">${r.title}</span>${r.meta ? `<span class="m">${r.meta}</span>` : ""}</span>${r.detail ? `<span class="d${r.wrap ? " wrap" : ""}">${r.detail}</span>` : ""}${r.error ? `<span class="d err">${r.error}</span>` : ""}`;
  return r.href ? `<a class="row" href="${esc(r.href)}">${inner}</a>` : `<div class="row">${inner}</div>`;
}

/** A list of rows, or the empty state when there are none. */
export function rows(items: RowItem[], emptyText = "none"): string {
  return items.length ? `<ul class="rows">${items.map((r) => `<li>${row(r)}</li>`).join("")}</ul>` : empty(emptyText);
}

/** Key-value rows: label left in mono, value right. Pairs with an empty value are left out. */
export function kv(pairs: [label: string, html: string | undefined | null | false][]): string {
  const shown = pairs.filter((p): p is [string, string] => !!p[1]);
  return shown.length ? `<dl class="kv">${shown.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>` : "";
}

/** A strip of big numbers with small labels under them. */
export function stats(items: { label: string; html: string }[]): string {
  return items.length ? `<div class="stats">${items.map((s) => `<div><b>${s.html}</b><span>${esc(s.label)}</span></div>`).join("")}</div>` : "";
}

export interface TableOpts {
  /** The free-text column: takes the rest of the width; on a phone it leads the row. Default 0. */
  wide?: number;
  /** Columns that drop to a full line of their own on a phone (a reason, an error). */
  full?: number[];
  /** Right-aligned (numbers). */
  right?: number[];
}

/**
 * A table on wide screens (column headers once, at the top), rows on a phone: the wide column
 * first, the rest as mono meta beside it, no labels. Empty cells are hidden on a phone, so leave
 * a missing value as "" rather than a dash. Cells are HTML.
 */
export function table(head: string[], cells: string[][], o: TableOpts = {}, emptyText = "none"): string {
  if (!cells.length) return empty(emptyText);
  const wide = o.wide ?? 0;
  const cls = (i: number) => [i === wide ? "w" : "", o.full?.includes(i) ? "x" : "", o.right?.includes(i) ? "r" : ""].filter(Boolean).join(" ");
  const td = (c: string, i: number) => (cls(i) ? `<td class="${cls(i)}">${c}</td>` : `<td>${c}</td>`);
  return `<table class="tbl"><thead><tr>${head.map((h, i) => `<th${o.right?.includes(i) ? ' class="r"' : ""}>${esc(h)}</th>`).join("")}</tr></thead><tbody>${cells.map((r) => `<tr>${r.map(td).join("")}</tr>`).join("")}</tbody></table>`;
}

/** The empty state: one short muted mono line. */
export function empty(text: string): string {
  return `<p class="empty">${esc(text)}</p>`;
}

/** The footer line: small mono links and notes, already HTML. */
export function footer(parts: string[]): string {
  const p = parts.filter(Boolean);
  return p.length ? `<footer class="foot">${p.map((x) => `<span>${x}</span>`).join("")}</footer>` : "";
}

export interface NavItem {
  key: string;
  label: string;
  path: string;
}

export interface PageOpts {
  /** The <title> and the <h1>. Text. */
  title: string;
  /** The top line reads "mormo · <kicker>". Text; defaults to the title, lowercased. */
  kicker?: string;
  /** Where "mormo" on the top line goes. Default "/", the app's home. */
  home?: string;
  /** Right end of the top line (a time, "paused"). HTML. */
  topRight?: string;
  /** The app's nav; only for pages behind an app session (signed in). */
  nav?: { items: readonly NavItem[]; current: string };
  /** A muted line under the title. HTML. */
  lede?: string;
  body: string;
  footer?: string;
  /** Meta-refresh every so many seconds (pages are script-free). */
  refresh?: number;
  /** A little page-specific CSS. Colors only as var(--…): the design-system test rejects hex. */
  css?: string;
  /** The <h1> when it differs from the <title>. Text. */
  h1?: string;
}

/** The page shell: the document head, the stylesheet, the nav when signed in, the top line, the title. */
export function page(o: PageOpts): string {
  const nav = o.nav
    ? `<nav class="nav" aria-label="sections"><div class="wrap">${o.nav.items.map((s) => `<a href="${esc(s.path)}"${s.key === o.nav!.current ? ' aria-current="page"' : ""}>${esc(s.label)}</a>`).join("")}</div></nav>`
    : "";
  const kicker = o.kicker ?? o.title.toLowerCase();
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow">${o.refresh ? `<meta http-equiv="refresh" content="${o.refresh}">` : ""}<title>${esc(o.title)}</title><style>${UI_CSS}${o.css ?? ""}</style></head>
<body>${nav}<div class="wrap"><div class="top"><span><a href="${esc(o.home ?? "/")}">mormo</a> · ${esc(kicker)}</span>${o.topRight ? `<span>${o.topRight}</span>` : ""}</div>
<h1>${esc(o.h1 ?? o.title)}</h1>${o.lede ? `<p class="lede">${o.lede}</p>` : ""}
${o.body}${o.footer ?? ""}</div></body></html>`;
}

/**
 * A small fixed link laid over a page that isn't ours (a model-written brief). Its style is
 * inline and complete, so the page's own CSS can't easily restyle or hide it.
 */
export function overlayLink(href: string, text: string): string {
  return `<a href="${esc(href)}" style="position:fixed;top:.5rem;left:.5rem;z-index:2147483647;padding:.2rem .6rem;border-radius:1rem;background:rgba(26,26,26,.85);color:${TOKENS.light.bg};font:12px/1.6 ${MONO.replaceAll('"', "'")};text-decoration:none;letter-spacing:.02em">${esc(text)}</a>`;
}

/** Relative time, "6s ago" or "in 10h", from the nearest unit. Empty for no time. */
export function ago(at: number | null | undefined, now: number): string {
  if (!at) return "";
  const d = Math.abs(at - now);
  const s = Math.round(d / 1000);
  const text = s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : s < 86400 * 2 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
  return at > now ? `in ${text}` : `${text} ago`;
}
