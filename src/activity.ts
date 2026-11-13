import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, tx, type DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import type { ShipStatus } from "./selfedit.js";
import { formatLocal, zonedToUtc } from "./time.js";
import { log } from "./log.js";

// The activity log: one row per owner-approval outcome (completed, failed, denied, expired),
// kept for good, so "what did we do last week" has an answer after pending_actions is pruned.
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
  outcome TEXT NOT NULL CHECK (outcome IN ('completed','failed','denied','expired')),
  detail TEXT,
  links TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS activity_at ON activity(at);
`;

export type Outcome = "completed" | "failed" | "denied" | "expired";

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
export function logApproval(db: DB, a: { tool: string; input: unknown; summary: string }, outcome: Outcome, at: number, extra: { out?: unknown; error?: string } = {}): void {
  try {
    recordActivity(db, {
      at,
      type: a.tool,
      summary: summarize(a.tool, a.input, a.summary, extra.out),
      outcome,
      detail: extra.error,
      links: outcome === "completed" ? linksFor(a.tool, a.input, extra.out) : linksFor(a.tool, a.input),
    });
  } catch (e) {
    log.warn("activity: couldn't record", { tool: a.tool, error: String(e) });
  }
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

export const OUTCOMES: readonly Outcome[] = ["completed", "failed", "denied", "expired"];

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

const CSS = `*{box-sizing:border-box}body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:60rem;margin:1rem auto;padding:0 .75rem;color:#1d1d1f;background:#fff;overflow-wrap:anywhere}
a{color:#0a58ca}h1{font-size:1.4rem}.meta{color:#888;font-size:.85rem}ul{list-style:none;padding:0}li{padding:.5rem 0;border-bottom:1px solid rgba(127,127,127,.2)}
.o{display:inline-block;padding:.05rem .5rem;border-radius:1rem;font-size:.8rem;background:#e7e7ea}.o-completed{background:#d1f0d9;color:#0f5132}.o-failed{background:#f8d7da;color:#842029}
code{font:13px ui-monospace,monospace}
form{display:grid;gap:.5rem;padding:.75rem;border:1px solid rgba(127,127,127,.3);border-radius:.5rem}fieldset{border:0;margin:0;padding:0}legend{font-weight:600;font-size:.9rem;padding:0}
label{white-space:nowrap;margin-right:.75rem}input[type=search]{width:100%;max-width:30rem;font:inherit;padding:.25rem .4rem}
.chip{display:inline-block;margin:.15rem .25rem .15rem 0;padding:.05rem .6rem;border-radius:1rem;background:#e7e7ea;text-decoration:none;color:inherit;font-size:.85rem}.chip:after{content:" ×"}
.pager{display:flex;gap:1rem;align-items:center}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}a{color:#8ab4ff}.o,.chip{background:#2a2a2e}.o-completed{background:#0f3d22;color:#a6e9bc}.o-failed{background:#4a1418;color:#f5b7bd}input,select,button{color-scheme:dark}}`;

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
  const sp = new URLSearchParams({ k });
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

const chip = (href: string, label: string) => `<a class="chip" href="${escapeHtml(href)}" title="Remove">${escapeHtml(label)}</a>`;
const checked = (on: boolean) => (on ? " checked" : "");

/**
 * The private review page: newest first, PAGE_SIZE to a page, filtered by the query string.
 * A plain GET form, no script; every value from the table or the URL is escaped, and the
 * signed key rides along in a hidden field and in every link so views can be bookmarked.
 */
export function activityPage(db: DB, pages: Signer, tz: string, sp: URLSearchParams = new URLSearchParams(), now = Date.now()): string {
  const k = sp.get("k") ?? "";
  const v = parseView(sp);
  const q = viewQuery(v, tz, now);
  const total = countActivity(db, q);
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(v.page, pageCount);
  const rows = queryActivity(db, { ...q, max: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE });
  const items = rows.map((r) => {
    const links = resolveLinks(pages, r.links).map((l) => `<a href="${escapeHtml(l.url)}" rel="noreferrer">${escapeHtml(l.label)}</a>`);
    return `<li><span class="meta">${escapeHtml(formatLocal(r.at, tz))}</span> <code>${escapeHtml(r.type)}</code> <span class="o o-${escapeHtml(r.outcome)}">${escapeHtml(r.outcome)}</span><br>${escapeHtml(r.summary)}${r.detail ? `<br><span class="meta">${escapeHtml(r.detail)}</span>` : ""}${links.length ? `<br>${links.join(" · ")}` : ""}</li>`;
  });

  // Each chip links to the same view without that one filter, back on page 1.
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
  const form = `<form method="get"><input type="hidden" name="k" value="${escapeHtml(k)}">
<div><input type="search" name="q" value="${escapeHtml(v.q)}" placeholder="Search summary, detail, type" aria-label="Search"> <label><input type="checkbox" name="terms" value="any"${checked(v.terms === "any")}> any word (or type OR)</label></div>
${types.length ? `<fieldset><legend>Type (any of)</legend>${types.map((t) => `<label><input type="checkbox" name="type" value="${escapeHtml(t)}"${checked(v.types.includes(t))}> <code>${escapeHtml(t)}</code></label>`).join(" ")}</fieldset>` : ""}
<fieldset><legend>Outcome (any of)</legend>${OUTCOMES.map((o) => `<label><input type="checkbox" name="outcome" value="${o}"${checked(v.outcomes.includes(o))}> ${o}</label>`).join(" ")}</fieldset>
<fieldset><legend>When</legend><label><select name="range" aria-label="Range"><option value=""${v.range ? "" : " selected"}>All time</option>${Object.entries(RANGES).map(([key, r]) => `<option value="${key}"${v.range === key ? " selected" : ""}>${r.label}</option>`).join("")}</select></label>
<label>from <input type="date" name="from" value="${escapeHtml(v.from)}"></label><label>to <input type="date" name="to" value="${escapeHtml(v.to)}"></label> <span class="meta">(dates win over the range)</span></fieldset>
<fieldset><legend>Combine filters</legend><label><input type="radio" name="match" value="all"${checked(v.match === "all")}> match all (AND)</label><label><input type="radio" name="match" value="any"${checked(v.match === "any")}> match any (OR)</label></fieldset>
<div><button type="submit">Apply</button> <a href="${escapeHtml(viewHref(k, parseView(new URLSearchParams())))}">Clear</a></div></form>`;

  const pager = pageCount > 1
    ? `<nav class="pager">${page > 1 ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page - 1 }))}" rel="prev">← Newer</a>` : "<span></span>"}<span class="meta">Page ${page} of ${pageCount}</span>${page < pageCount ? `<a href="${escapeHtml(viewHref(k, { ...v, page: page + 1 }))}" rel="next">Older →</a>` : ""}</nav>`
    : "";

  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Activity</title><style>${CSS}</style></head><body>
<h1>Activity</h1><p class="meta">Everything you approved, denied or let expire, newest first.</p>
${form}
${chips.length ? `<p>${chips.join("")}</p>` : ""}<p class="meta" id="count">${count}</p>
${items.length ? `<ul>${items.join("")}</ul>` : `<p>${chips.length ? "Nothing matches." : "Nothing yet."}</p>`}
${pager}</body></html>`;
}

/** Route for /activity on the tailnet pages server. Only the link Mormo signed opens it. */
export function activityRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string, now: () => number = Date.now) {
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (/^\/activity\/?$/.test(url.pathname) && pages.checkSigned("/activity", url.searchParams.get("k"))) {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(activityPage(db, pages, tz, url.searchParams, now()));
    } else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
