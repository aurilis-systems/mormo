import type { DB } from "./db.js";
import * as ui from "./ui/index.js";
import type { AppChat, ApprovalView } from "./app-chat.js";
import { LOUD, type Nav } from "./app-nav.js";
import { appPage, OUT, type AppPageOut } from "./app-page.js";
import type { AppPrefs } from "./app-prefs.js";
import { formatTime } from "./time.js";

// The inbox: what waits on the owner, in one place that nothing said in the chat can bury. The
// first tab has the live cards with their buttons (src/web/inbox.js, the same cards and routes as
// the chat's); the other two are the record, every approval and every alert, each linking its page.

const PAGE = 40;
const e = ui.esc;

export function inboxPage(nav: Nav, prefs?: AppPrefs): AppPageOut {
  const box = (id: string, title: string) => `<div id="${id}" hidden><h2>${title}</h2><div class="list"></div></div>`;
  return appPage({
    title: "Inbox",
    nav,
    prefs,
    body: `${OUT}<p id="clear" class="meta" hidden>Nothing is waiting on you.</p>
${box("approvals", "Approvals")}${box("alerts", "Alerts")}${box("reminders", "Reminders")}${box("closed", "Just closed")}`,
    scripts: ["markdown.js", "cards.js", "inbox.js"],
    styles: ["markdown.css", "cards.css"],
  });
}

const pageOf = (sp: URLSearchParams) => Math.max(1, Math.min(1e5, Number.parseInt(sp.get("page") ?? "1", 10) || 1));

function pager(page: number, more: boolean, href: (page: number) => string): string {
  return page > 1 || more ? ui.footer([page > 1 ? `<a href="${e(href(page - 1))}">← newer</a>` : "", `page ${page}`, more ? `<a href="${e(href(page + 1))}">older →</a>` : ""]) : "";
}

const TONE: Record<ApprovalView["state"], string> = { pending: "st-warn", approved: "st-ok", denied: "", expired: "" };

/** Every approval ever asked for, newest first: what it was and how it went. */
export function approvalsPage(chat: Pick<AppChat, "closedApprovals" | "approvals">, sp: URLSearchParams, nav: Nav): AppPageOut {
  const page = pageOf(sp);
  const list = chat.closedApprovals(PAGE + 1, (page - 1) * PAGE);
  const rows = [...(page === 1 ? chat.approvals() : []), ...list.slice(0, PAGE)].map((a) => {
    const failed = a.items.filter((i) => i.outcome === "failed").length;
    return {
      title: e(a.title),
      href: `/approvals/${a.batch}`,
      detail: `<span class="${TONE[a.state]}">${e(a.status)}</span>`,
      error: failed ? `${failed === a.items.length ? "it" : `${failed} of ${a.items.length}`} failed when it ran` : undefined,
    };
  });
  return appPage({ title: "Approvals", nav, lede: "Everything Mormo has asked you, newest first.", body: ui.rows(rows, "Nothing yet."), footer: pager(page, list.length > PAGE, (n) => `/app/inbox/approvals${n > 1 ? `?page=${n}` : ""}`) });
}

/** Every alert, newest first. "Open" means something only for urgent and critical ones: the rest are news, and nothing closes them. */
export function alertsPage(db: DB, tz: string, sp: URLSearchParams, nav: Nav, now: number): AppPageOut {
  const page = pageOf(sp);
  const sev = ["urgent", "notify", "info"].includes(sp.get("show") ?? "") ? sp.get("show")! : "";
  const source = (sp.get("source") ?? "").slice(0, 60);
  const where = [sev === "urgent" ? "severity IN ('urgent','critical')" : sev ? "severity = :sev" : "", source ? "source = :source" : ""].filter(Boolean).join(" AND ") || "1";
  const args = { ...(sev && sev !== "urgent" ? { sev } : {}), ...(source ? { source } : {}) };
  const found = db
    .prepare(`SELECT id, source, severity, title, status, created_at, snoozed_until, (${LOUD}) AS loud FROM alerts WHERE ${where} ORDER BY id DESC LIMIT ${PAGE + 1} OFFSET ${(page - 1) * PAGE}`)
    .all(args) as { id: number; source: string; severity: string; title: string; status: string; created_at: number; snoozed_until: number | null; loud: number }[];
  const sources = db.prepare("SELECT source, COUNT(*) AS n FROM alerts GROUP BY source ORDER BY n DESC, source LIMIT 40").all() as { source: string; n: number }[];
  const href = (o: { show?: string; source?: string; page?: number }) => {
    const p = new URLSearchParams();
    const s = o.show ?? sev;
    const f = o.source ?? source;
    if (s) p.set("show", s);
    if (f) p.set("source", f);
    if (o.page && o.page > 1) p.set("page", String(o.page));
    return `/app/inbox/alerts${p.size ? `?${p}` : ""}`;
  };
  const rows = found.slice(0, PAGE).map((a) => {
    const urgent = a.severity === "urgent" || a.severity === "critical";
    const state = a.status === "acked" ? "acknowledged" : a.status === "resolved" ? "resolved" : a.snoozed_until ? "snoozed" : a.loud ? "open" : "";
    return {
      title: e(a.title),
      href: `/alerts/${a.id}`,
      detail: [urgent ? `<span class="${a.loud ? "err" : "st-warn"}">${e(a.severity)}</span>` : "", state, e(a.source), now - a.created_at < 86400_000 ? ui.ago(a.created_at, now) : e(formatTime(a.created_at, tz))].filter(Boolean).join(" · "),
    };
  });
  const filters = `<p>${ui.links([
    { label: "all", href: href({ show: "" }), current: !sev },
    { label: "urgent and critical", href: href({ show: "urgent" }), current: sev === "urgent" },
    { label: "notify", href: href({ show: "notify" }), current: sev === "notify" },
    { label: "info", href: href({ show: "info" }), current: sev === "info" },
  ])}</p><details${source ? " open" : ""}><summary>by source</summary><p>${ui.links([{ label: "every source", href: href({ source: "" }), current: !source }, ...sources.map((s) => ({ label: `${s.source} (${s.n})`, href: href({ source: s.source }), current: s.source === source }))])}</p></details>`;
  return appPage({ title: "Alerts", nav, lede: "Everything Mormo has raised, newest first.", body: filters + ui.rows(rows, "Nothing matches."), footer: pager(page, found.length > PAGE, (n) => href({ page: n })) });
}
