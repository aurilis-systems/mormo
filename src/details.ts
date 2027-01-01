// The private details pages behind system-message cards (src/cards.ts) that had none: an alert,
// an approval batch, a standing task. Self-edits already have theirs (/changes/<id>, src/changes.ts).
// On the pages server's tailnet, in the shared plain look (renderPage): by a signed link, or by the
// owner's app session, which gets the app's nav.
//
// What they show is stored text, and some of it came from outside (an alert's detail written
// from an email, a task's result written by the model after reading the web): it is fenced, so
// it reads as text and nothing in it renders as a link or markup. An approval page never shows
// the batch's code, so the page can't be used to approve anything.

import type { IncomingMessage, ServerResponse } from "node:http";
import type { DB } from "./db.js";
import type { Pages } from "./pages.js";
import { renderPage, wrapPage } from "./pages.js";
import { ADDRESS, approvalDetails, ownLinks, shortText } from "./agent/approval.js";
import * as ui from "./ui/index.js";
import { stateText, type BatchState } from "./agent/actions.js";
import { maskCodes } from "./cli.js";
import { formatTime } from "./time.js";
import { safeHref } from "./markdown.js";
import type { AppFrame } from "./app-nav.js";

type Signer = Pick<Pages, "signedLink" | "checkSigned">;

export const alertLink = (pages: Pick<Pages, "signedLink">, id: number) => pages.signedLink(`/alerts/${id}`);
export const approvalLink = (pages: Pick<Pages, "signedLink">, batch: number) => pages.signedLink(`/approvals/${batch}`);
export const taskLink = (pages: Pick<Pages, "signedLink">, id: number, run?: number) => pages.signedLink(`/tasks/${id}${run === undefined ? "" : `/runs/${run}`}`);

const fence = (s: string) => ["```", s.replaceAll("```", "ʼʼʼ"), "```"].join("\n");

/** Alert sources whose links Mormo's own code builds, never taken from mail or the web: these can be tapped. */
const LINKED = new Set(["wallets", "aave", "travel"]);

export interface DetailsDeps {
  db: DB;
  pages: Signer;
  tz: string;
  /** How a batch stands, open or closed (Actions.state). */
  batch: (n: number, now: number) => BatchState | undefined;
  now?: () => number;
  /** Origins whose addresses can be tapped on an approval's page. */
  own?: string[];
  app?: Pick<AppFrame, "session" | "nav">;
}

/** The nav and the way back, for a page opened in the app. */
type InApp = Pick<NonNullable<Parameters<typeof renderPage>[2]>, "nav" | "back">;

/** One alert: its title, severity and state, when, the full detail and its source link. */
export function alertPage(db: DB, id: number, tz: string, app: InApp = {}): string | undefined {
  const a = db.prepare("SELECT id, source, severity, title, detail, link, status, created_at, updated_at, sends FROM alerts WHERE id = ?").get(id) as
    | { id: number; source: string; severity: string; title: string; detail: string; link: string | null; status: string; created_at: number; updated_at: number; sends: number }
    | undefined;
  if (!a) return undefined;
  const href = a.link && LINKED.has(a.source) ? safeHref(a.link) : undefined;
  // The latest Investigate write-up (src/alerts/actions.ts): model text written after reading the
  // alert's mail or chain data, so it is fenced like the detail. No table yet, no write-up.
  let inv: { started_at: number; finished_at: number; verdict: string; summary: string | null; report: string | null } | undefined;
  try {
    inv = db.prepare("SELECT started_at, finished_at, verdict, summary, report FROM alert_investigations WHERE alert_id = ? AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1").get(id) as typeof inv;
  } catch {
    inv = undefined;
  }
  const md = [
    `- Severity: ${a.severity}`,
    // Only urgent ones wait on the owner; nothing closes the rest, so "open" would read as undone.
    `- Status: ${a.status === "open" && a.severity !== "urgent" && a.severity !== "critical" ? "for your information" : a.status}`,
    `- Source: ${a.source}`,
    `- Raised: ${formatTime(a.created_at, tz)}`,
    `- Updated: ${formatTime(a.updated_at, tz)}`,
    `- Sent: ${a.sends} time${a.sends === 1 ? "" : "s"}`,
    "",
    "**Title**",
    "",
    fence(a.title),
    "",
    "**Detail**",
    "",
    fence(a.detail || "(none)"),
    ...(a.link ? ["", "**Link**", "", ...(href ? [`[Open the source](<${href}>)`, ""] : []), fence(a.link)] : []),
    ...(inv
      ? ["", "**Investigation**", "", `- Verdict: ${inv.verdict}`, `- Started: ${formatTime(inv.started_at, tz)}`, `- Finished: ${formatTime(inv.finished_at, tz)}`, "- Read-only: nothing was acked or changed.", "", fence(inv.report?.trim() || inv.summary || "(no write-up)")]
      : []),
  ].join("\n");
  return renderPage(`Alert #${a.id}`, md, app);
}

// Nothing an approval covers may sit in a box that scrolls: what isn't seen isn't approved.
const APPROVAL_CSS = ".said{white-space:pre-wrap;overflow-wrap:anywhere}pre{max-height:none}";

/**
 * One approval batch: how it stands, each item's text, and below it everything the text leaves out, in
 * full, from the stored input that runs. Code left out. All of it is escaped; only Mormo's own addresses are links.
 */
export function approvalPage(s: BatchState, tz: string, app: InApp = {}, own: string[] = []): string {
  const e = ui.esc;
  const safe = (t: string) => e(maskCodes(t, [s.code]));
  const said = (t: string) => {
    const urls = new Set(ownLinks(t, own));
    // Every second piece is an address, as ownLinks finds them.
    const html = t.split(ADDRESS).map((x, n) => {
      const u = n % 2 ? x.replace(/[.,;:!?]+$/, "") : "";
      return u && urls.has(u) ? `<a href="${e(u)}">${safe(u)}</a>${safe(x.slice(u.length))}` : safe(x);
    });
    return `<p class="said">${html.join("")}</p>`;
  };
  const many = s.items.length > 1;
  const items = s.items.map((a) => {
    const text = shortText(a.tool, a.summary);
    const parts = approvalDetails(a.tool, a.input, text).map((p) => `<h3>${e(p.label)}</h3>${p.says ? `<p class="said">Mormo says: ${safe(p.says)}</p>` : ""}<pre>${safe(p.text)}</pre>`);
    return [
      many ? `<h2>${a.item} of ${s.items.length}</h2>` : "",
      said(text),
      a.note ? said(a.note) : "",
      ...parts,
      `<p class="meta">${[`<code>${e(a.tool)}</code>`, many && s.state !== "pending" ? e(a.status) : "", a.hash ? `action <code>${e(a.hash.slice(0, 12))}</code>` : ""].filter(Boolean).join(" · ")}</p>`,
    ].join("");
  });
  const state = `<p class="meta">${e(stateText(s, tz))}<br>asked ${e(formatTime(s.items[0]?.created_at ?? s.expires_at, tz))}</p>`;
  return wrapPage(`Approval ${s.batch}`, state + items.join(""), { ...app, css: APPROVAL_CSS });
}

/** One standing task: what it is, when it runs, and a result in full: the given run's, or the latest it sent. */
export function taskPage(db: DB, id: number, tz: string, run?: number, app: InApp = {}): string | undefined {
  const t = db.prepare("SELECT id, kind, title, schedule, next_run, last_run, last_result, failures, status FROM tasks WHERE id = ?").get(id) as
    | { id: number; kind: string; title: string; schedule: string; next_run: number; last_run: number | null; last_result: string | null; failures: number; status: string }
    | undefined;
  if (!t) return undefined;
  const sent = (run === undefined ? db.prepare("SELECT at, result FROM task_results WHERE task_id = ? ORDER BY id DESC LIMIT 1").get(id) : db.prepare("SELECT at, result FROM task_results WHERE task_id = ? AND id = ?").get(id, run)) as
    | { at: number; result: string }
    | undefined;
  if (run !== undefined && !sent) return undefined;
  const md = [
    `- Kind: ${t.kind}`,
    `- Status: ${t.status}${t.failures ? ` (${t.failures} failed run${t.failures === 1 ? "" : "s"} in a row)` : ""}`,
    `- Schedule: \`${t.schedule.replaceAll("`", "")}\``,
    `- Last run: ${t.last_run ? formatTime(t.last_run, tz) : "not yet"}`,
    `- Next run: ${t.status === "active" ? formatTime(t.next_run, tz) : "none"}`,
    "",
    "**Title**",
    "",
    fence(t.title),
    "",
    run === undefined ? "**Latest result**" : "**Result**",
    "",
    ...(sent ? [`From the run at ${formatTime(sent.at, tz)}.`, ""] : []),
    fence(sent?.result.trim() || t.last_result?.trim() || "(nothing yet)"),
  ].join("\n");
  return renderPage(`Task #${t.id}`, md, app);
}

const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** The route for /alerts/<id>, /approvals/<batch>, /tasks/<id> and /tasks/<id>/runs/<run>: a signed link, the owner's session, or a 404. */
export function detailsRoute(d: DetailsDeps) {
  const now = d.now ?? Date.now;
  return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
    const m = /^\/(alerts|approvals|tasks)\/(\d{1,15})(?:(?<=^\/tasks\/\d+)\/runs\/(\d{1,15}))?\/?$/.exec(url.pathname);
    const n = m ? Number(m[2]) : NaN;
    const run = m?.[3] === undefined ? undefined : Number(m[3]);
    let html: string | undefined;
    const mine = !!m && !!d.app?.session(req);
    if (m && (mine || d.pages.checkSigned(`/${m[1]}/${n}${run === undefined ? "" : `/runs/${run}`}`, url.searchParams.get("k")))) {
      const inApp = (section: "inbox" | "ops", tab: string, href: string): InApp => (mine ? { nav: d.app!.nav(section, tab), back: { href, label: `all ${m[1]}` } } : {});
      if (m[1] === "alerts") html = alertPage(d.db, n, d.tz, inApp("inbox", "alerts", "/app/inbox/alerts"));
      else if (m[1] === "tasks") html = taskPage(d.db, n, d.tz, run, inApp("ops", "schedule", "/app/ops/schedule"));
      else {
        const s = d.batch(n, now());
        html = s ? approvalPage(s, d.tz, inApp("inbox", "approvals", "/app/inbox/approvals"), d.own) : undefined;
      }
    }
    if (html) res.writeHead(200, { ...headers, "Content-Security-Policy": CSP, "X-DNS-Prefetch-Control": "off", "Content-Type": "text/html; charset=utf-8" }).end(html);
    else res.writeHead(404, headers).end("not found\n");
    return true;
  };
}
