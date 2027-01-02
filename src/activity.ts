import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, tx, type DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import type { ShipStatus } from "./selfedit.js";
import { formatTime, zonedToUtc } from "./time.js";
import { log } from "./log.js";
import { SourceSchema, sourceLabel } from "./research-core.js";
import * as ui from "./ui/index.js";
import { APP_LINKS, type AppFrame } from "./app-nav.js";
import { fontFaceCss } from "./brief-font.js";

// The activity log: one row per owner-approval outcome (completed, failed, denied, expired),
// and one per write Mormo did without asking (auto: the owner asked for it in their own turn,
// or it was the next step of something they approved; docs/DESIGN.md), kept for good, so "what did we do last week" has an answer after pending_actions is pruned.
// Never holds an approval code or a secret value: rows are built from the tool name, its input
// and the approval text, which are written before a code exists, and links are picked from
// known fields only. Summaries can quote third-party text (a subject, a hotel name), so the
// tool wraps them as untrusted and the page escapes them.

export const ACTIVITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  type TEXT NOT NULL,
  summary TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed','failed','denied','expired','auto')),
  detail TEXT,
  links TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS activity_at ON activity(at);
`;

export type Outcome = "completed" | "failed" | "denied" | "expired" | "auto";

/**
 * Logs made before "auto" existed have a CHECK that refuses it, and SQLite can't change a
 * CHECK in place: copy the rows into a table with the current schema, in one transaction.
 */
export function migrateActivity(db: DB): void {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity'").get() as { sql: string } | undefined;
  if (!row || row.sql.includes("'auto'")) return;
  tx(db, () => {
    db.exec("ALTER TABLE activity RENAME TO activity_old; DROP INDEX IF EXISTS activity_at;");
    db.exec(ACTIVITY_SCHEMA);
    db.exec("INSERT INTO activity(id, at, type, summary, outcome, detail, links) SELECT id, at, type, summary, outcome, detail, links FROM activity_old; DROP TABLE activity_old;");
  });
}

/**
 * Stored references, not finished links: self-edit pages and vault docs need a signed link,
 * made when the entry is shown, so the signing key never ends up in the table.
 */
export interface LinkRef {
  label: string;
  change?: string;
  vault?: string;
  url?: string;
}

export interface ActivityEntry {
  at: number;
  type: string;
  summary: string;
  outcome: Outcome;
  detail?: string;
  links?: LinkRef[];
}

const oneLine = (s: string, max = 200) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined);
const httpUrl = (v: unknown) => (typeof v === "string" && /^https:\/\//.test(v) ? v : undefined);

/** A short line for the log, from the tool's input; the approval text's first line otherwise. */
export function summarize(tool: string, input: unknown, approval: string, out?: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const o = (out && typeof out === "object" ? out : {}) as Record<string, unknown>;
  switch (tool) {
    case "mail_send":
      return oneLine(`Email from ${str(i.account) ?? "?"} to ${Array.isArray(i.to) ? i.to.join(", ") : "?"}: "${str(i.subject) ?? ""}"`);
    case "calendar_create":
      return oneLine(`Event "${str(i.title) ?? ""}" on ${str(i.calendar) ?? "?"}, ${str(i.start) ?? ""}${Array.isArray(i.attendees) && i.attendees.length ? `, invites to ${i.attendees.join(", ")}` : ""}`);
    case "code_change_request":
      return oneLine(`Self-edit${str(o.id) ? ` #${str(o.id)}` : ""}: ${str(i.title) ?? ""}`);
    case "code_ship":
      return `Ship self-edit #${str(i.id) ?? "?"}`;
    case "code_revert":
      return `Revert self-edit #${str(i.id) ?? "?"}${str(o.id) ? ` (revert build #${str(o.id)})` : ""}`;
    // The label only: the value is never in the input, the approval or the result.
    case "secret_reveal":
      return oneLine(`Reveal stored value ${str(i.label) ?? "?"} (one-time link)`);
    case "secret_delete":
      return oneLine(`Delete stored value ${str(i.label) ?? "?"}`);
    // Writes that run without an approval have no approval text to fall back on.
    case "note_save":
      return oneLine(`Note saved: "${str(i.text) ?? ""}"`);
    case "note_delete":
      return oneLine(`Note #${str(i.id) ?? "?"} deleted${str(o.text) ? `: "${str(o.text)}"` : ""}`);
    case "file_delete":
      return `Delete file #${str(i.id) ?? "?"} the owner sent`;
    case "reminder_create":
      return oneLine(`Reminder for ${str(o.due_local) ?? str(i.due) ?? "?"}: "${str(i.text) ?? ""}"${str(i.repeat) ? ` (${str(i.repeat)})` : ""}`);
    case "reminder_cancel":
      return `Reminder #${str(i.id) ?? "?"} cancelled`;
    case "reminder_snooze":
      return oneLine(`Reminder #${str(i.id) ?? "?"} snoozed until ${str(o.snoozed_until_local) ?? str(i.until) ?? str(i.preset) ?? "?"}${o.calendar_event === "moved" ? "; its calendar event moved" : ""}`);
    case "agenda_add":
      return oneLine(`Agenda item${str(o.id) ? ` #${str(o.id)}` : ""}: ${str(i.title) ?? ""}`);
    case "agenda_close":
      return `Agenda item #${str(i.id) ?? "?"} ${str(i.status) ?? "closed"}`;
    case "agenda_snooze":
      return oneLine(`Agenda item #${str(i.id) ?? "?"} snoozed until ${str(o.snoozed_until) ?? str(i.until) ?? "?"}`);
    case "task_create":
      return oneLine(`Standing task${str(o.id) ? ` #${str(o.id)}` : ""}: ${str(i.title) ?? ""}`);
    case "watch_create":
      return oneLine(`Watch${str(o.id) ? ` #${str(o.id)}` : ""}: ${str(o.title) ?? str(i.type) ?? ""}`);
    case "task_cancel":
      return `Task #${str(i.id) ?? "?"} cancelled`;
    case "brief_theme":
      return `Brief theme set to ${str(i.theme) ?? "?"}`;
    // The job id, so the research page (src/research-page.ts) can find the entry that queued a job.
    case "research_trial": {
      const src = SourceSchema.safeParse(i.source);
      return oneLine(`Research trial${str(o.id) ? ` ${str(o.id)}` : ""}: ${src.success ? sourceLabel(src.data) : "?"}, network ${str(i.network) ?? "fetch"}`);
    }
    case "research_start":
      return `Research job${str(o.id) ? ` ${str(o.id)}` : ""} started`;
    case "research_cancel":
      return `Research job ${str(i.id) ?? "?"} cancelled`;
    case "browse_page":
      return oneLine(`Browser${str(o.id) ? ` ${str(o.id)}` : ""}: ${str(i.as) ?? "text"} of ${str(i.url) ?? "?"}`);
    case "mode_set":
      return oneLine(`Mode set to ${str(i.mode) ?? "?"}${typeof i.hours === "number" ? (i.hours ? ` for ${i.hours} h` : " until changed") : ""}`);
  }
  const first = approval.split("\n").find((l) => l.trim()) ?? tool;
  return oneLine(first);
}

/** Links to what the action made or touched, from fields the tools are known to return. */
export function linksFor(tool: string, input: unknown, out?: unknown): LinkRef[] {
  const i = (input ?? {}) as Record<string, unknown>;
  const o = (out && typeof out === "object" ? out : {}) as Record<string, unknown>;
  const links: LinkRef[] = [];
  if (tool === "code_change_request" && str(o.id)) links.push({ label: `self-edit #${str(o.id)}`, change: str(o.id) });
  if ((tool === "code_ship" || tool === "code_revert") && str(i.id)) links.push({ label: `self-edit #${str(i.id)}`, change: str(i.id) });
  if (tool === "code_revert" && str(o.id)) links.push({ label: `revert #${str(o.id)}`, change: str(o.id) });
  // Secret tools return nothing worth linking, and their one-time links must never be kept.
  if (tool.startsWith("secret_")) return links;
  if (tool === "calendar_create" && httpUrl(o.created)) links.push({ label: "event", url: httpUrl(o.created) });
  if (str(o.vault_path)) links.push({ label: "vault doc", vault: str(o.vault_path) });
  if (httpUrl(o.url)) links.push({ label: "published", url: httpUrl(o.url) });
  if (Array.isArray(o.files)) for (const f of o.files.slice(0, 20)) if (httpUrl((f as { url?: unknown })?.url)) links.push({ label: str((f as { name?: unknown }).name) ?? "file", url: httpUrl((f as { url: unknown }).url) });
  return links;
}

export function recordActivity(db: DB, e: ActivityEntry): void {
  db.prepare("INSERT INTO activity(at, type, summary, outcome, detail, links) VALUES(?, ?, ?, ?, ?, ?)").run(
    e.at,
    e.type,
    oneLine(e.summary, 300),
    e.outcome,
    e.detail ? oneLine(e.detail, 300) : null,
    JSON.stringify(e.links ?? []),
  );
}

/** Log one approval outcome. Never throws: a logging fault mustn't break an approval. */
export function logApproval(db: DB, a: { tool: string; input: unknown; summary: string }, outcome: Outcome, at: number, extra: { out?: unknown; error?: string; detail?: string } = {}): void {
  try {
    recordActivity(db, {
      at,
      type: a.tool,
      summary: summarize(a.tool, a.input, a.summary, extra.out),
      outcome,
      detail: extra.error ?? extra.detail,
      links: outcome === "completed" || outcome === "auto" ? linksFor(a.tool, a.input, extra.out) : linksFor(a.tool, a.input),
    });
  } catch (e) {
    log.warn("activity: couldn't record", { tool: a.tool, error: String(e) });
  }
}

/**
 * Log a write that ran without an approval, with what started the turn as its detail. A tool's
 * pinned __summary (calendar_update's, calendar_delete's) is the approval text it would have shown.
 */
export function logAuto(db: DB, tool: string, input: unknown, kind: string, at: number, out?: unknown): void {
  const pinned = (input as { __summary?: unknown } | undefined)?.__summary;
  const detail = kind === "owner" ? "no approval needed: the owner asked" : kind === "app" ? "no approval needed: the owner set it in the app" : kind === "approval" ? "no approval needed: next step after an approval" : `no approval needed (${kind} turn)`;
  logApproval(db, { tool, input, summary: typeof pinned === "string" ? pinned : "" }, "auto", at, { out, detail });
}

// The builder and shipper write times in seconds, Mormo in milliseconds.
const ms = (t: number) => (t < 1e12 ? t * 1000 : t);

const FROM_STATUS: Record<string, Outcome> = { done: "completed", failed: "failed", declined: "denied", expired: "expired" };
const SELF_EDIT_TOOLS = new Set(["code_change_request", "code_revert", "code_ship"]);

/**
 * Once, on first start with the log: past self-edits from the self-edit records (their
 * approvals are older than pending_actions keeps), then the resolved approvals still in
 * pending_actions. Approved self-edit actions come from the self-edit records only, so
 * they aren't counted twice; their denials and expiries come from pending_actions.
 */
export function backfillActivity(db: DB, shipped: (id: string) => ShipStatus | undefined = () => undefined): number {
  if (kvGet(db, "activity.backfilled")) return 0;
  // All or nothing, so a fault part-way doesn't leave entries the next start writes again.
  return tx(db, () => backfill(db, shipped));
}

function backfill(db: DB, shipped: (id: string) => ShipStatus | undefined): number {
  let n = 0;
  const jobs = (db.prepare("SELECT key, value FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string; value: string }[])
    .map((r) => ({ id: r.key.slice(13), meta: JSON.parse(r.value) as { title?: string; queued_at?: number } }))
    .filter((j) => /^\d+$/.test(j.id))
    .sort((a, b) => Number(a.id) - Number(b.id));
  for (const j of jobs) {
    const title = j.meta.title ?? "";
    const revertOf = /^Revert self-edit #(\d+)$/.exec(title)?.[1];
    if (j.meta.queued_at) {
      recordActivity(db, revertOf
        ? { at: j.meta.queued_at, type: "code_revert", summary: `Revert self-edit #${revertOf} (revert build #${j.id})`, outcome: "completed", links: [{ label: `self-edit #${revertOf}`, change: revertOf }, { label: `revert #${j.id}`, change: j.id }] }
        : { at: j.meta.queued_at, type: "code_change_request", summary: `Self-edit #${j.id}: ${title}`, outcome: "completed", links: [{ label: `self-edit #${j.id}`, change: j.id }] });
      n++;
    }
    const s = shipped(j.id);
    if (s) {
      recordActivity(db, { at: ms(s.at), type: "code_ship", summary: `Ship self-edit #${j.id}: ${title}`, outcome: "completed", detail: `${s.status.replace("_", " ")}${s.status === "shipped" ? "" : `: ${(s.detail ?? "").split("\n")[0]}`}`, links: [{ label: `self-edit #${j.id}`, change: j.id }] });
      n++;
    }
  }
  const rows = db.prepare("SELECT tool, input, summary, created_at, expires_at, status FROM pending_actions WHERE status <> 'pending' ORDER BY created_at").all() as { tool: string; input: string; summary: string; created_at: number; expires_at: number; status: string }[];
  for (const r of rows) {
    const outcome = FROM_STATUS[r.status];
    if (!outcome || (outcome === "completed" && SELF_EDIT_TOOLS.has(r.tool))) continue;
    let input: unknown = {};
    try {
      input = JSON.parse(r.input);
    } catch {}
    // When it was resolved isn't on record; expiry is exact, the rest happened within the 30 minutes.
    logApproval(db, { tool: r.tool, input, summary: r.summary }, outcome, outcome === "expired" ? r.expires_at : r.created_at);
    n++;
  }
  kvSet(db, "activity.backfilled", String(Date.now()));
  return n;
}

export interface ActivityRow {
  id: number;
  at: number;
  type: string;
  summary: string;
  outcome: Outcome;
  detail: string | null;
  links: LinkRef[];
}

export interface ActivityQuery {
  /** A window, from since (inclusive) to until (exclusive). It always applies, whatever `match` is. */
  since?: number;
  until?: number;
  /** Tool names or prefixes, any of: "hotel" matches hotel_book and hotel_cancel; "mail_send" only itself. */
  types?: string[];
  outcomes?: Outcome[];
  /** Words or phrases, each matched in the summary, detail or type. */
  terms?: string[];
  /** Any term matches, rather than every term. */
  anyTerm?: boolean;
  /** How the active filters (types, outcomes, search) combine: every one, or any one. */
  match?: "all" | "any";
  max?: number;
  offset?: number;
}

export const OUTCOMES: readonly Outcome[] = ["completed", "failed", "denied", "expired", "auto"];

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/**
 * Search text to terms: words, or "quoted phrases"; a bare OR anywhere means any term matches.
 * Capped, so a pasted paragraph can't build a huge query.
 */
export function parseTerms(text: string): { terms: string[]; anyTerm: boolean } {
  const terms: string[] = [];
  let anyTerm = false;
  for (const m of text.matchAll(/"([^"]*)"|(\S+)/g)) {
    if (m[2] === "OR") anyTerm = true;
    else {
      const t = (m[1] ?? m[2] ?? "").trim();
      if (t && terms.length < 10) terms.push(t.slice(0, 100));
    }
  }
  return { terms, anyTerm };
}

function whereFor(q: ActivityQuery): { sql: string; args: (string | number)[] } {
  const window: string[] = [];
  const args: (string | number)[] = [];
  if (q.since !== undefined) (window.push("at >= ?"), args.push(q.since));
  if (q.until !== undefined) (window.push("at < ?"), args.push(q.until));
  const filters: string[] = [];
  const types = (q.types ?? []).filter(Boolean);
  if (types.length) {
    filters.push(`(${types.map(() => "type = ? OR type LIKE ? ESCAPE '\\'").join(" OR ")})`);
    for (const t of types) args.push(t, `${likeEscape(t)}\\_%`);
  }
  const outcomes = (q.outcomes ?? []).filter((o) => OUTCOMES.includes(o));
  if (outcomes.length) (filters.push(`outcome IN (${outcomes.map(() => "?").join(",")})`), args.push(...outcomes));
  const terms = (q.terms ?? []).filter(Boolean);
  if (terms.length) {
    const one = "(summary LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\')";
    filters.push(`(${terms.map(() => one).join(q.anyTerm ? " OR " : " AND ")})`);
    for (const t of terms) args.push(...Array<string>(3).fill(`%${likeEscape(t)}%`));
  }
  const parts = [...window, ...(filters.length ? [`(${filters.join(q.match === "any" ? " OR " : " AND ")})`] : [])];
  return { sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "", args };
}

export function queryActivity(db: DB, q: ActivityQuery): ActivityRow[] {
  const { sql, args } = whereFor(q);
  const rows = db
    .prepare(`SELECT id, at, type, summary, outcome, detail, links FROM activity ${sql} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...args, q.max ?? 500, q.offset ?? 0) as (Omit<ActivityRow, "links"> & { links: string })[];
  return rows.map((r) => ({ ...r, links: JSON.parse(r.links) as LinkRef[] }));
}

/** How many entries match, ignoring max and offset: the total behind a page. */
export function countActivity(db: DB, q: ActivityQuery): number {
  const { sql, args } = whereFor(q);
  return (db.prepare(`SELECT COUNT(*) AS n FROM activity ${sql}`).get(...args) as { n: number }).n;
}

/** Every type on record, for the page's type filter. */
export function activityTypes(db: DB): string[] {
  return (db.prepare("SELECT DISTINCT type FROM activity ORDER BY type").all() as { type: string }[]).map((r) => r.type);
}

type Signer = Pick<Pages, "signedLink" | "vaultLink">;

/** Finished links for one entry. */
export function resolveLinks(pages: Signer, links: LinkRef[]): { label: string; url: string }[] {
  return links.flatMap((l) => {
    if (l.change && /^\d+$/.test(l.change)) return [{ label: l.label, url: pages.signedLink(`/changes/${l.change}`) }];
    if (l.vault) return [{ label: l.label, url: pages.vaultLink(l.vault) }];
    if (l.url && /^https:\/\//.test(l.url)) return [{ label: l.label, url: l.url }];
    return [];
  });
}

export function activityLink(pages: Pick<Pages, "signedLink">): string {
  return pages.signedLink("/activity");
}

export const PAGE_SIZE = 50;

const RANGES: Record<string, { label: string; ms: number }> = {
  "24h": { label: "Last 24 hours", ms: 86400_000 },
  "7d": { label: "Last 7 days", ms: 7 * 86400_000 },
  "30d": { label: "Last 30 days", ms: 30 * 86400_000 },
};

/** What the page shows, as read from its query string. Everything here is owner-typed or from a link, so it's checked and capped. */
export interface ActivityView {
  q: string;
  /** Search terms: every one (all) or any one (any). The word OR in q also means any. */
  terms: "all" | "any";
  types: string[];
  outcomes: Outcome[];
  /** A preset window ("24h", "7d", "30d") or "" for all time; from/to win over it. */
  range: string;
  /** Local dates, YYYY-MM-DD, both inclusive. */
  from: string;
  to: string;
  match: "all" | "any";
  page: number;
}

const isDate = (s: string | null): s is string => !!s && /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s);

export function parseView(sp: URLSearchParams): ActivityView {
  const outcomes = sp.getAll("outcome").filter((o): o is Outcome => (OUTCOMES as readonly string[]).includes(o));
  return {
    q: (sp.get("q") ?? "").slice(0, 200).trim(),
    terms: sp.get("terms") === "any" ? "any" : "all",
    types: [...new Set(sp.getAll("type").map((t) => t.trim().slice(0, 60)).filter(Boolean))].slice(0, 20),
    outcomes: [...new Set(outcomes)],
    range: Object.hasOwn(RANGES, sp.get("range") ?? "") ? sp.get("range")! : "",
    from: isDate(sp.get("from")) ? sp.get("from")! : "",
    to: isDate(sp.get("to")) ? sp.get("to")! : "",
    match: sp.get("match") === "any" ? "any" : "all",
    page: Math.max(1, Math.min(1e6, Number.parseInt(sp.get("page") ?? "1", 10) || 1)),
  };
}

const localDay = (d: string, tz: string, plusDays = 0) => {
  const [y, m, day] = d.split("-").map(Number);
  return zonedToUtc(y!, m!, day! + plusDays, 0, 0, tz);
};

/** The view as a query; the date range is a window that applies whatever `match` is. */
export function viewQuery(v: ActivityView, tz: string, now: number): ActivityQuery {
  const parsed = parseTerms(v.q);
  const since = v.from ? localDay(v.from, tz) : !v.to && v.range ? now - RANGES[v.range]!.ms : undefined;
  return {
    since,
    until: v.to ? localDay(v.to, tz, 1) : undefined,
    types: v.types,
    outcomes: v.outcomes,
    terms: parsed.terms,
    anyTerm: v.terms === "any" || parsed.anyTerm,
    match: v.match,
  };
}

/** The page's URL for a view, keeping the signed key so the link still opens. Defaults are left out. */
function viewHref(k: string, v: ActivityView): string {
  const sp = new URLSearchParams(k ? { k } : {});
  if (v.q) sp.set("q", v.q);
  if (v.terms === "any") sp.set("terms", "any");
  for (const t of v.types) sp.append("type", t);
  for (const o of v.outcomes) sp.append("outcome", o);
  if (v.range) sp.set("range", v.range);
  if (v.from) sp.set("from", v.from);
  if (v.to) sp.set("to", v.to);
  if (v.match === "any") sp.set("match", "any");
  if (v.page > 1) sp.set("page", String(v.page));
  // Relative to the page itself, so it works whatever path the pages server sits under.
  return `?${sp}`;
}

/** An active filter as a link that removes it; the × says so where a tooltip can't (a phone). */
const chip = (href: string, label: string): ui.LinkItem => ({ label: `${label} ×`, href, title: "Remove" });
const checked = (on: boolean) => (on ? " checked" : "");

/**
 * The private review page: newest first, PAGE_SIZE to a page, filtered by the query string.
 * A plain GET form, no script; every value from the table or the URL is escaped, and the
 * signed key rides along in a hidden field and in every link so views can be bookmarked.
 */
export function activityPage(db: DB, pages: Signer, tz: string, sp: URLSearchParams = new URLSearchParams(), now = Date.now(), nav?: ui.PageOpts["nav"]): string {
  // In the app (with a nav) the session is the key, so none rides along.
  const k = nav ? "" : (sp.get("k") ?? "");
  const v = parseView(sp);
  const q = viewQuery(v, tz, now);
  const total = countActivity(db, q);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(v.page, pageCount);
  const rows = queryActivity(db, { ...q, max: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
  // One item each: the summary, then the outcome and type, then when, any detail and the entry's
  // links on the line below.
  const items = rows.map((r): ui.RowItem => {
    const links = resolveLinks(pages, r.links).map((l) => `<a href="${escapeHtml(l.url)}" rel="noreferrer">${escapeHtml(l.label)}</a>`);
    return {
      title: escapeHtml(r.summary),
      meta: `${escapeHtml(r.outcome)} · <code>${escapeHtml(r.type)}</code>`,
      detail: [escapeHtml(formatTime(r.at, tz)), r.detail ? escapeHtml(r.detail) : "", links.join(" · ")].filter(Boolean).join(" · "),
    };
  });

  // Each filter links to the same view without that one filter, back on page 1.
  const base = { ...v, page: 1 };
  const chips = [
    ...(v.q ? [chip(viewHref(k, { ...base, q: "", terms: "all" }), `Search: ${v.q}${q.anyTerm && (q.terms?.length ?? 0) > 1 ? " (any word)" : ""}`)] : []),
    ...v.types.map((t) => chip(viewHref(k, { ...base, types: v.types.filter((x) => x !== t) }), `Type: ${t}`)),
    ...v.outcomes.map((o) => chip(viewHref(k, { ...base, outcomes: v.outcomes.filter((x) => x !== o) }), `Outcome: ${o}`)),
    ...(v.range && !v.from && !v.to ? [chip(viewHref(k, { ...base, range: "" }), RANGES[v.range]!.label)] : []),
    ...(v.from ? [chip(viewHref(k, { ...base, from: "" }), `From ${v.from}`)] : []),
    ...(v.to ? [chip(viewHref(k, { ...base, to: "" }), `To ${v.to}`)] : []),
  ];
  const active = (v.q ? 1 : 0) + (v.types.length ? 1 : 0) + (v.outcomes.length ? 1 : 0);
  const matchNote = active > 1 ? (v.match === "any" ? ", matching any filter" : ", matching all filters") : "";
  const first = total ? (page - 1) * PAGE_SIZE + 1 : 0;
  const count = `${total} ${total === 1 ? "entry" : "entries"}${matchNote}${total > PAGE_SIZE ? `, showing ${first}–${first + rows.length - 1}` : ""}`;

  // The type list is every type on record, plus any typed into the URL (a prefix like "hotel").
  const types = [...new Set([...activityTypes(db), ...v.types])].sort();
  const form = `<form class="filters" method="get">${k ? `<input type="hidden" name="k" value="${escapeHtml(k)}">` : ""}
<div><input type="search" name="q" value="${escapeHtml(v.q)}" placeholder="Search summary, detail, type" aria-label="Search"> <label><input type="checkbox" name="terms" value="any"${checked(v.terms === "any")}> any word (or type OR)</label></div>
${types.length ? `<fieldset><legend>Type (any of)</legend>${types.map((t) => `<label><input type="checkbox" name="type" value="${escapeHtml(t)}"${checked(v.types.includes(t))}> <code>${escapeHtml(t)}</code></label>`).join(" ")}</fieldset>` : ""}
<fieldset><legend>Outcome (any of)</legend>${OUTCOMES.map((o) => `<label><input type="checkbox" name="outcome" value="${o}"${checked(v.outcomes.includes(o))}> ${o}</label>`).join(" ")}</fieldset>
<fieldset><legend>When</legend><label><select name="range" aria-label="Range"><option value=""${v.range ? "" : " selected"}>All time</option>${Object.entries(RANGES).map(([key, r]) => `<option value="${key}"${v.range === key ? " selected" : ""}>${r.label}</option>`).join("")}</select></label>
<label>from <input type="date" name="from" value="${escapeHtml(v.from)}"></label><label>to <input type="date" name="to" value="${escapeHtml(v.to)}"></label> <span class="meta">(dates win over the range)</span></fieldset>
<fieldset><legend>Combine filters</legend><label><input type="radio" name="match" value="all"${checked(v.match === "all")}> match all (AND)</label><label><input type="radio" name="match" value="any"${checked(v.match === "any")}> match any (OR)</label></fieldset>
<div><button type="submit">Apply</button> <a href="${escapeHtml(viewHref(k, parseView(new URLSearchParams())))}">Clear</a></div></form>`;

  const pager = pageCount > 1
    ? ui.footer([
        page > 1 ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page - 1 }))}" rel="prev">← Newer</a>` : "",
        `Page ${page} of ${pageCount}`,
        page < pageCount ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page + 1 }))}" rel="next">Older →</a>` : "",
      ])
    : "";

  return ui.page({
    title: "Activity",
    kicker: "activity",
    nav,
    css: nav ? fontFaceCss() : "",
    lede: "Every action and how it went: what you approved, denied or let expire, and what Mormo did because you asked (auto).",
    body: `<details${chips.length && !nav ? " open" : ""}><summary>filters</summary>${form}</details>
${chips.length ? `<p>Filtered by: ${ui.links(chips)}</p>` : ""}<p class="meta" id="count">${count}</p>
${ui.rows(items, chips.length ? "Nothing matches." : "Nothing yet.")}`,
    footer: pager,
  });
}

/** Route for /activity on the tailnet pages server: the link Mormo signed, or the owner's app session, which gets the app's nav. */
export function activityRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string, now: () => number = Date.now, app?: Pick<AppFrame, "session" | "nav">) {
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (/^\/activity\/?$/.test(url.pathname) && app?.session(req)) {
      const plain = { ...APP_LINKS, vaultLink: (p: string) => pages.vaultLink(p) };
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(activityPage(db, plain, tz, url.searchParams, now(), app.nav("ops", "activity")));
    } else if (/^\/activity\/?$/.test(url.pathname) && pages.checkSigned("/activity", url.searchParams.get("k"))) {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(activityPage(db, pages, tz, url.searchParams, now()));
    } else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
