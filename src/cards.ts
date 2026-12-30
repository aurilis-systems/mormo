// The compact card every system message is sent as: a build result, a ship outcome, an alert,
// a task result, a reminder. The detail (builder notes, file lists, logs, an alert's full text)
// lives on a private page; the card says what happened and links there (docs/style-guide.md,
// "System messages").
//
// A card is written as light markdown in a fixed shape, so it travels through every channel as
// text like any reply: the app renders it (src/app-chat.ts shows the head as a card header),
// Signal and iMessage get it flattened by `plain` (src/markdown.ts), and a push names it by its
// title and status (src/push.ts). Approval requests are not cards of this kind: they stay the
// plain text their code writes (agent.ts approvalMessage), so what is approved is never reshaped.
//
//   **Title**
//   Kind #id · status
//   One or two plain sentences.
//   2026-12-30 02:15 UTC (21:15[-1] New York, local)
//   Commit `de8ab1158728…`        (verification fields: the app shows them short, copies them whole)
//   [Details link](https://…)      (alone on its line: the app shows it as a link card)

import type { OutKind } from "./channels/types.js";
import { formatTime } from "./time.js";

export interface CardField {
  label: string;
  /** Shown whole in Signal; the app shows a hash short and copies the full value on tap. */
  value: string;
}

export interface Card {
  title: string;
  /** What it is and its number: "Self-edit #57", "Alert #7", "Task #3". */
  kind: string;
  /** Where it stands, in a few words: "ready", "shipped", "failed", "waiting on you". */
  status: string;
  /** One or two plain sentences. */
  summary?: string;
  /** Light markdown kept as it is, line breaks included (a task's short result): never outside text unescaped by its writer. */
  body?: string;
  /** When it happened (UTC ms), in the owner's format. */
  at?: number;
  fields?: CardField[];
  /** The one private details page. */
  link?: { href: string; label: string };
  /** A last line the owner may need to act on ("Reply "ack" to silence it."). */
  action?: string;
}

/**
 * Markdown characters in text a card didn't write (a title, an alert's detail) stay text. A bare
 * URL is left alone: the parser takes it whole, so a backslash in it would end up in the link.
 */
export function esc(s: string): string {
  return s.replace(/https?:\/\/[^\s<>"']+|[\\`*_[\]]/g, (m) => (m.length > 1 ? m : `\\${m}`));
}

/** One line: cards are compact, and a newline inside a field would break the shape. */
const line = (s: string) => s.replace(/[\s\u0085]+/g, (w) => (/[\r\n\u2028\u2029\u0085]/.test(w) ? " " : w)).trim();

/** The card as the markdown every channel gets. */
export function cardText(c: Card, tz: string): string {
  const out = [`**${esc(line(c.title))}**`, `${esc(line(c.kind))} · ${esc(line(c.status))}`];
  if (c.summary?.trim()) out.push(esc(line(c.summary)));
  if (c.body?.trim()) out.push(c.body.trim());
  if (c.at !== undefined) out.push(formatTime(c.at, tz));
  // A backtick can't be in a field value: a hash or id never has one, and it would end the span.
  for (const f of c.fields ?? []) if (f.value.trim()) out.push(`${esc(line(f.label))} \`${line(f.value).replace(/`/g, "")}\``);
  if (c.action?.trim()) out.push(esc(line(c.action)));
  if (c.link) out.push(`[${esc(line(c.link.label)).replace(/[()]/g, "")}](${c.link.href})`);
  return out.join("\n");
}

/** A card's head, read back from its text: the title and status for a push, the header in the app. */
export interface CardHead {
  title: string;
  kind: string;
  status: string;
}

const unesc = (s: string) => s.replace(/\\([\\`*_[\]])/g, "$1");

/**
 * Whether a message of this kind may be a card. Only Mormo's code names these kinds when it
 * sends; a reply or a brief is the model's own text, so it is never read as a card however it looks.
 */
export function mayBeCard(kind: OutKind | null | undefined): boolean {
  return kind === "alert" || kind === "reminder" || kind === "task" || kind === "notice";
}

/** The head of a card message, or undefined if the text isn't one. Ask `mayBeCard` first. */
export function readCard(text: string): CardHead | undefined {
  const [first, second] = text.split("\n", 2);
  const t = /^\*\*(.+)\*\*$/.exec(first ?? "");
  const k = /^(.+?) · (.+)$/.exec(second ?? "");
  if (!t || !k) return undefined;
  return { title: unesc(t[1]!), kind: unesc(k[1]!), status: unesc(k[2]!) };
}

/** The card's text without its head: what the app renders under the header. */
export function cardBody(text: string): string {
  return text.split("\n").slice(2).join("\n");
}

/** "de8ab11…" for a git hash, "0x1234…abcd" for an address or tx hash: how the app shows a hash. */
export function shortHash(v: string): string {
  if (/^0x[0-9a-f]+$/i.test(v)) return v.length > 14 ? `${v.slice(0, 6)}…${v.slice(-4)}` : v;
  return v.length > 12 ? `${v.slice(0, 7)}…` : v;
}

/** Whether inline code is a hash the app should show short: long hex with 0x, or with a letter in it (all digits is an order or tracking number). */
export function isHash(v: string): boolean {
  return /^0x[0-9a-f]{16,}$/i.test(v) || (/^[0-9a-f]{16,}$/i.test(v) && /[a-f]/i.test(v));
}

// A period after one of these, or after a single letter ("J. Smith", "5 p.m."), doesn't end a sentence.
const ABBREV = /(?:^|[\s(."'])(?:\p{L}|St|Mr|Mrs|Ms|Dr|Prof|Jr|Sr|Inc|Ltd|Co|Corp|No|Nos|vs|etc|approx|dept|est|Ave|Blvd|Rd|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec)\.$/iu;

/**
 * Text for a card's summary: all of it when it fits, else its first sentence or two and "…", so
 * a cut always shows. What the owner must do goes in the card's `action`, which is never cut.
 */
export function firstSentences(text: string, max = 200): string {
  const t = line(text);
  if (t.length <= max) return t;
  let end = 0;
  let n = 0;
  for (const m of t.matchAll(/[.!?]+(?=\s)/g)) {
    const to = m.index + m[0].length;
    if (to > max - 2 || n === 2) break;
    if (ABBREV.test(t.slice(Math.max(0, to - 12), to))) continue;
    end = to;
    n++;
  }
  return end ? `${t.slice(0, end)} …` : `${t.slice(0, max - 1).trimEnd()}…`;
}
