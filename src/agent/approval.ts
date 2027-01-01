import { createHash } from "node:crypto";
import { revealInvisible, spoofWarnings } from "../sanitize.js";

// What the owner reads in an approval request. It goes to their Signal chat, so long payloads
// (a whole site's HTML, a page's markdown) are summarised instead of pasted in. The action
// that runs is the stored input, never this text; the hash shown with it ties the two together.

const FIELD_MAX = 300;

/** Hash of the exact stored action (tool and its input as stored), shown short in the approval. */
export function actionHash(tool: string, inputJson: string): string {
  return createHash("sha256").update(`${tool}\n${inputJson}`).digest("hex");
}

export function shortHash(hash: string): string {
  return hash.slice(0, 12);
}

/** Cut a value over the limit, saying how much was left out. */
export function clip(s: string, max = FIELD_MAX): string {
  return s.length <= max ? s : `${s.slice(0, max)}... (${s.length - max} more chars)`;
}

const chars = (n: number) => `${n.toLocaleString("en-US")} chars`;
const firstLine = (s: string) => clip(s.split("\n").find((l) => l.trim())?.trim() ?? "", 120);
const htmlTitle = (html: string) => /<title[^>]*>([^<]*)<\/title>/i.exec(html)?.[1]?.trim();

type SiteInput = { name: string; html?: string; files?: { path: string; text?: string; file_id?: string }[] };
type MailInput = { account: string; to: string[]; cc?: string[]; subject: string; body: string; reply_to_id?: string };

/** A site: its name, how many files and bytes, and the index page's title or first line. */
export function siteSummary(i: SiteInput): string {
  const files = [...(i.html !== undefined ? [{ path: "index.html", text: i.html }] : []), ...(i.files ?? [])];
  const bytes = files.reduce((n, f) => n + (f.text !== undefined ? Buffer.byteLength(f.text) : 0), 0);
  const made = files.filter((f) => f.file_id !== undefined).length;
  const index = files.find((f) => f.path === "index.html")?.text ?? "";
  const title = htmlTitle(index);
  return (
    `Site: ${i.name}\nFiles: ${files.length}, ${bytes.toLocaleString("en-US")} bytes of text` +
    (made ? ` plus ${made} file${made === 1 ? "" : "s"} from code execution` : "") +
    (title ? `\nTitle: ${clip(title, 120)}` : index ? `\nFirst line: ${firstLine(index)}` : "")
  );
}

/** A titled piece of writing: its title and how long it is. */
export function titledSummary(title: string, body: string): string {
  return `Title: ${clip(title, 200)}\nLength: ${chars(body.length)}`;
}

/** An email: who it goes to, the subject and the start of the body. */
export function mailSummary(i: MailInput): string {
  return (
    `From: ${i.account}\nTo: ${i.to.join(", ")}${i.cc?.length ? `\nCc: ${i.cc.join(", ")}` : ""}\nSubject: ${clip(i.subject, 200)}` +
    (i.reply_to_id ? `\nAs a reply to message ${i.reply_to_id}` : "") +
    `\n\n${clip(i.body)}`
  );
}

/**
 * The short description of a long-payload tool's content, or undefined for other tools.
 * site_publish, share_publish and mail_send use it in their approvals; the rest publish
 * without one today, and get the same short form if they ever ask.
 */
export function contentSummary(tool: string, input: unknown): string | undefined {
  const i = input as Record<string, unknown>;
  const s = (v: unknown) => (typeof v === "string" ? v : "");
  switch (tool) {
    case "site_publish":
      return siteSummary(input as SiteInput);
    case "page_publish":
    case "share_publish":
      return titledSummary(s(i.title), s(i.markdown));
    case "doc_create":
      return titledSummary(s(i.path), s(i.content));
    case "brief_publish":
      return titledSummary(s(i.title), s(i.html));
    case "report_publish":
      return titledSummary(s(i.title), JSON.stringify(i.sections ?? []));
    case "mail_send":
    case "mail_draft":
      return mailSummary(input as MailInput);
  }
  return undefined;
}

// A self-edit's brief is the change being asked for, and its approval promises all of it,
// so it isn't cut here (the self-edit pipeline has its own approval text and diff review).
const NOT_CLIPPED = new Set(["code_change_request", "code_ship", "code_revert"]);

function longStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") {
    if (v.length > FIELD_MAX) out.push(v);
  } else if (Array.isArray(v)) for (const x of v) longStrings(x, out);
  // "__" fields are pinned by code at approval time (e.g. calendar_update's __summary, the
  // approval text itself), not long payloads from the model: clipping them would cut the summary.
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!k.startsWith("__")) longStrings(x, out);
  return out;
}

/**
 * Cut every long input field where the summary quotes it, whole or as a prefix (a preview()
 * cut-off), to its first ~300 characters. Longest first, so a field that contains another
 * is cut as itself.
 */
export function clipFields(summary: string, input: unknown): string {
  let out = summary;
  for (const v of longStrings(input).sort((a, b) => b.length - a.length)) {
    const head = v.slice(0, FIELD_MAX + 1);
    let from = 0;
    for (let at = out.indexOf(head, from); at !== -1; at = out.indexOf(head, from)) {
      let n = head.length;
      while (n < v.length && at + n < out.length && out[at + n] === v[n]) n++;
      const cut = `${v.slice(0, FIELD_MAX)}... (${v.length - FIELD_MAX} more chars)`;
      out = out.slice(0, at) + cut + out.slice(at + n);
      from = at + cut.length;
    }
  }
  return out;
}

/** One part of what an approval covers, for its page: a short label, what Mormo says it does, and the exact text. */
export interface ApprovalPart {
  label: string;
  says?: string;
  text: string;
}

const UNITS: Record<string, string> = { time_s: "seconds", memory_mb: "memory, MB", cpus: "processors", disk_mb: "disk, MB", ref: "version" };

/**
 * Everything an approval's short text leaves out, from the stored input, which is what runs:
 * a trial's commands and limits, and for any other tool each field its summary doesn't show whole.
 */
export function approvalDetails(tool: string, input: unknown, summary: string): ApprovalPart[] {
  if (!input || typeof input !== "object") return [];
  const plain = (v: unknown): string =>
    typeof v === "boolean" ? (v ? "yes" : "no") : Array.isArray(v) && v.every((x) => typeof x !== "object") ? v.join("\n") : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v);
  const show = (v: unknown) => revealInvisible(plain(v));
  if (tool === "research_trial") {
    const i = input as { commands?: string[]; steps?: string[]; source?: Record<string, string>; network?: string; limits?: Record<string, number> };
    const commands = i.commands ?? [];
    // One line each or not at all: a list that doesn't match would explain the wrong command.
    const steps = i.steps?.length === commands.length ? i.steps : undefined;
    return [
      ...commands.map((c, n) => ({ label: `Command ${n + 1} of ${commands.length}`, ...(steps?.[n]?.trim() ? { says: revealInvisible(steps[n]!) } : {}), text: show(c) })),
      { label: "Source and limits", text: show([...Object.entries(i.source ?? {}), ["network", i.network ?? ""], ...Object.entries(i.limits ?? {})].map(([k, v]) => `${(UNITS[k!] ?? k!).padEnd(16)}${v}`)) },
    ];
  }
  return Object.entries(input).flatMap(([k, v]) => {
    if (k.startsWith("__") || v === undefined || v === null || v === "") return [];
    const text = show(v);
    return summary.includes(text) ? [] : [{ label: k.replaceAll("_", " "), text }];
  });
}

/** A web address in plain text, kept by split(). src/web/cards.js splits the same way. */
export const ADDRESS = /(\bhttps?:\/\/[^\s<>"'`()\[\]]+)/;

/**
 * The addresses in an approval's text that are Mormo's own (its pages, a site's preview), which can be
 * tapped. Any other stays text: it may come from a stranger, and it's there to be read.
 */
export function ownLinks(text: string, origins: Iterable<string>): string[] {
  const own = new Set(origins);
  return [...new Set(text.split(ADDRESS).filter((_, n) => n % 2).map((u) => u.replace(/[.,;:!?]+$/, "")))].filter((u) => {
    try {
      const x = new URL(u);
      return own.has(x.origin) && !x.username && !x.password;
    } catch {
      return false;
    }
  });
}

/**
 * An approval's text for somewhere that has the rest: its card links its page, and its page has it all.
 * So the action's hash and the links to the full text go; anything cut still says so.
 */
export function shortText(tool: string, text: string): string {
  const out = text
    .replace(/ Full text: https?:\/\/[^\s\]]+\/p\/[\w-]+\]/g, "]")
    .replace(/\n(?:Full text|Full index\.html|New text): https?:\/\/\S+\/p\/[\w-]+(?=\n|$)/g, "")
    .replace(/\nAction [0-9a-f]{12}$/, "");
  // How trials were worded up to 0.9: the commands, cut short, in the text itself.
  return tool === "research_trial" ? out.replace(/ Commands:\n1\. [\s\S]*$/, "") : out;
}

function allStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) allStrings(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!k.startsWith("__")) allStrings(x, out);
  return out;
}

const MAX_WARNINGS = 6;

/**
 * Lookalike warnings for an approval: invisible or bidi characters, mixed scripts, and
 * non-ASCII or punycode addresses, domains and ENS names, anywhere in what runs (the
 * stored input) or what the owner reads (the summary). Code decides this, so a recipient
 * like "pаypal.com" with a Cyrillic "а" is flagged however the model describes it.
 */
export function approvalWarnings(input: unknown, summary: string): string[] {
  const all = [...new Set([summary, ...allStrings(input)].flatMap((s) => spoofWarnings(s)))];
  if (all.length <= MAX_WARNINGS) return all;
  return [...all.slice(0, MAX_WARNINGS), `and ${all.length - MAX_WARNINGS} more`];
}

/**
 * The approval text the owner sees: the tool's summary with long fields cut, lookalike
 * warnings, and the action's short hash. Invisible and bidi characters are shown as
 * <U+XXXX> so they can't reorder or hide part of what the owner approves.
 */
export function approvalText(tool: string, input: unknown, summary: string): string {
  const text = revealInvisible(NOT_CLIPPED.has(tool) ? summary : clipFields(summary, input));
  const warnings = approvalWarnings(input, summary);
  const warn = warnings.length ? `\n⚠️ Check carefully, this may be a lookalike:\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
  return `${text}${warn}\nAction ${shortHash(actionHash(tool, JSON.stringify(input)))}`;
}
