import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Config } from "../config.js";
import { log } from "../log.js";

// The writing half of docs/style-guide.md, for the system prompt: what Mormo follows whenever it
// composes something published (share_publish, page_publish, report_publish, brief_publish, a
// vault doc). The look itself is code (src/ui), so only the writing rules need saying. Kept
// short; the guide has the reasons and examples. test/style-guide.test.ts keeps the two in step.

export const PUBLISH_RULES = `## Published pages
Pages you publish (share_publish, page_publish, report_publish, brief_publish) and vault docs follow Mormo's style guide (docs/style-guide.md in Mormo's code). The look is applied for you: write plain markdown or plain HTML, never your own CSS or colors.
- Lead with what the reader needs first; be concise.
- The title shows once: don't repeat it as the first heading.
- Plain section names ("Stay", "Flights home"). No emoji, in headings or anywhere else.
- No status marks (✅ ⏳ ❌ ✔ ☐) and no "flown", "done" or "booked ✓" items on pages for other people: leave out what's past or cancelled that the reader already knows; show what's still ahead.
- Times are local, with the date ("Sat Dec 20, 07:05"); numbers, codes and times may be in \`code\`.
- Plain lists and tables; standard links.
Exempt: render_printout images and greenbar/telex wires keep their own look, and site_publish sites are their own.`;

// Pictographic emoji and the status marks the guide bans. Digits, # and * are Emoji too in
// Unicode's tables, so it's Extended_Pictographic, which leaves them out.
const EMOJI = /\p{Extended_Pictographic}/u;
const STATUS_MARK = /[✅⏳❌✔✓☑☐✗✘]/u;
const HEADING = /^ {0,3}#{1,6}[ \t]+(.*)$|<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gim;
const DONE_ITEM = /^\s*(?:[-*+]|\d+[.)])\s.*\((?:flown|done|completed|cancel(?:l)?ed)\)/im;

/**
 * Where a page's markdown or HTML breaks the guide's checkable writing rules: an emoji in a
 * heading, a status mark anywhere, a list item marked "(flown)" or "(done)". The eval's trip page
 * check uses it; the rules it can't check (concise, key info first) are the model's.
 */
export function styleProblems(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(HEADING)) {
    const h = m[1] ?? m[2] ?? "";
    if (EMOJI.test(h)) out.push(`emoji in heading: ${h.trim()}`);
  }
  if (STATUS_MARK.test(text)) out.push("status mark");
  if (DONE_ITEM.test(text)) out.push("past item marked flown/done");
  return out;
}

// Enough for a page of house rules; a bigger file is cut rather than crowding the prompt.
const MAX_INSTANCE_STYLE = 4000;

/**
 * This install's additions to the guide, from [style] file in config (relative to the vault, or
 * absolute), or "" without one. The owner's own file, so it goes in as written, like
 * owner_context. A missing file is logged and skipped: the repo's rules stand alone.
 */
export function instanceStyle(cfg: Pick<Config, "style" | "vault">): string {
  const file = cfg.style?.file?.trim();
  if (!file) return "";
  const path = isAbsolute(file) ? file : join(cfg.vault?.path ?? "", file);
  try {
    return readFileSync(path, "utf8").trim().slice(0, MAX_INSTANCE_STYLE);
  } catch (e) {
    log.warn("style: instance style file not read", { error: String(e) });
    return "";
  }
}

/** The prompt section: the repo's rules, then this install's additions when there are any. */
export function publishStyleSection(cfg: Pick<Config, "style" | "vault">): string {
  const own = instanceStyle(cfg);
  return own ? `${PUBLISH_RULES}\nThis install's additions (they extend the rules above):\n${own}` : PUBLISH_RULES;
}
