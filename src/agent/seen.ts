import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
import { addressKey } from "../tools/browse.js";

// Which web addresses the model didn't make up. An address can carry data out ("evil.example/?d=..."),
// so once private data is in the conversation browse_page asks before opening one. But an address the
// owner typed, or one a search or a public page returned, was written by someone who can't see that
// data, so it opens without asking. Addresses in mail, calendars and notes don't count: opening those
// can confirm, unsubscribe or tell a sender the mail was read.

/** Tools whose results are public web content, so the addresses in them count. */
const WEB_SOURCES = new Set(["search_web", "browse_page", "news_headlines", "guardian_search", "water_conditions", "wikipedia", "company_filings"]);

/** Up to the first ")" that closes nothing (Markdown's), without the punctuation a sentence puts after an address. */
function trimmed(s: string): string {
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth < 0) {
      s = s.slice(0, i);
      break;
    }
  }
  return s.replace(/[.,;:!?*_\]}]+$/, "");
}

function* addresses(text: string, bare = false): Generator<string> {
  // A backslash ends one too: tool results are JSON.
  for (const m of text.matchAll(/https?:\/\/[^\s"'<>\\`|]+/gi)) yield trimmed(m[0]);
  if (bare) for (const m of text.matchAll(/(?<![\w@./-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/[^\s"'<>\\`|]*)?/gi)) yield `https://${trimmed(m[0])}`;
}

/** The addresses (as addressKey) in this conversation's web results, and in `words`: what the owner typed, or a standing task's instructions. */
export function seenAddresses(history: Beta.BetaMessageParam[], words: string): Set<string> {
  const seen = new Set<string>();
  const add = (text: string, bare = false) => {
    for (const a of addresses(text, bare)) {
      const k = addressKey(a);
      if (k) seen.add(k);
    }
  };
  add(words, true);
  const calls = new Map<string, Beta.BetaToolUseBlockParam>();
  for (const m of history) {
    if (typeof m.content === "string") continue;
    for (const b of m.content ?? []) {
      if (b.type === "tool_use") calls.set(b.id, b);
      // Anthropic's own search and fetch.
      else if (b.type === "web_search_tool_result" || b.type === "web_fetch_tool_result") add(JSON.stringify(b.content));
      else if (b.type === "tool_result") {
        const call = calls.get(b.tool_use_id);
        if (!call || !WEB_SOURCES.has(call.name) || b.is_error) continue;
        const text = typeof b.content === "string" ? b.content : (b.content ?? []).flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
        // Not opened, only waiting for the owner's yes, and it can quote the address it waits for.
        if (/^\{"status":"(?:already_)?awaiting_owner_approval"/.test(text)) continue;
        add(text);
        // Opened before, so opening it again (as a PDF, say) tells nobody anything new.
        if (call.name === "browse_page") add(String((call.input as { url?: unknown }).url ?? ""));
      }
    }
  }
  return seen;
}

/** The owner's own words in the message that started the turn: attachments come before them (Agent.ownerTurn). */
export function ownerWords(history: Beta.BetaMessageParam[]): string {
  const c = history.at(-1)?.content;
  if (typeof c === "string") return c;
  const last = c?.at(-1);
  return last?.type === "text" ? last.text : "";
}

/**
 * The owner's message exactly as they wrote it, for a research job (src/research-jobs.ts): without the
 * time Mormo's code puts above it, or its note on one that waited for the API (main.ts). Undefined when
 * they typed nothing and the text is only main.ts's stand-in for a voice note or a file.
 */
export function ownerMessage(history: Beta.BetaMessageParam[]): string | undefined {
  const s = ownerWords(history)
    .replace(/^\[[^\n]*\n/, "")
    .replace(/^\[sent [^\n]*, while Mormo couldn't reach the API\]\n/, "")
    .trim();
  return !s || /^\(sent an? (?:voice note; the transcript above is the message|attachment)\)$/.test(s) ? undefined : s;
}
