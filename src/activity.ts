import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, tx, type DB } from "./db.js";
import { escapeHtml, type Pages } from "./pages.js";
import type { ShipStatus } from "./selfedit.js";
import { formatLocal } from "./time.js";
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

export function queryActivity(db: DB, q: { since?: number; type?: string; text?: string; max?: number }): ActivityRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.since !== undefined) (where.push("at >= ?"), args.push(q.since));
  // "hotel" matches hotel_book and hotel_cancel; "mail_send" only itself.
  if (q.type) (where.push("(type = ? OR type LIKE ? ESCAPE '\\')"), args.push(q.type, `${q.type.replace(/[\\%_]/g, (c) => `\\${c}`)}\\_%`));
  if (q.text) (where.push("(summary LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')"), args.push(...Array(2).fill(`%${q.text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`)));
  const rows = db
    .prepare(`SELECT id, at, type, summary, outcome, detail, links FROM activity ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY at DESC, id DESC LIMIT ?`)
    .all(...args, q.max ?? 500) as (Omit<ActivityRow, "links"> & { links: string })[];
  return rows.map((r) => ({ ...r, links: JSON.parse(r.links) as LinkRef[] }));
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
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}a{color:#8ab4ff}.o{background:#2a2a2e}.o-completed{background:#0f3d22;color:#a6e9bc}.o-failed{background:#4a1418;color:#f5b7bd}}`;

/** The private review page: every entry, newest first. Everything in a row is escaped. */
export function activityPage(db: DB, pages: Signer, tz: string, max = 500): string {
  const rows = queryActivity(db, { max });
  const items = rows.map((r) => {
    const links = resolveLinks(pages, r.links).map((l) => `<a href="${escapeHtml(l.url)}" rel="noreferrer">${escapeHtml(l.label)}</a>`);
    return `<li><span class="meta">${escapeHtml(formatLocal(r.at, tz))}</span> <code>${escapeHtml(r.type)}</code> <span class="o o-${escapeHtml(r.outcome)}">${escapeHtml(r.outcome)}</span><br>${escapeHtml(r.summary)}${r.detail ? `<br><span class="meta">${escapeHtml(r.detail)}</span>` : ""}${links.length ? `<br>${links.join(" · ")}` : ""}</li>`;
  });
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>Activity</title><style>${CSS}</style></head><body>
<h1>Activity</h1><p class="meta">Everything you approved, denied or let expire, newest first${rows.length === max ? ` (latest ${max})` : ""}.</p>
${items.length ? `<ul>${items.join("")}</ul>` : "<p>Nothing yet.</p>"}</body></html>`;
}

/** Route for /activity on the tailnet pages server. Only the link Mormo signed opens it. */
export function activityRoute(db: DB, pages: Signer & Pick<Pages, "checkSigned">, tz: string) {
  return async (_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    if (/^\/activity\/?$/.test(url.pathname) && pages.checkSigned("/activity", url.searchParams.get("k"))) {
      res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(activityPage(db, pages, tz));
    } else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
