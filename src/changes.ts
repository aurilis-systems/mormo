import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, type DB } from "./db.js";
import { escapeHtml, renderMarkdown, type Pages } from "./pages.js";
import { depChanges, JOBS, sensitiveFiles, type BuildResult, type SelfEdit, type ShipStatus } from "./selfedit.js";
import { formatLocal } from "./time.js";
import * as ui from "./ui/index.js";

// Review pages for self-edits, at a stable private link per edit (/changes/<id>) on the tailnet
// pages server. Each page is rendered from the job files when it's opened, so the same link
// shows the edit as it moves through queued → building → ready → shipping → shipped. Everything
// the builder wrote (summary, diff, file names, logs) is untrusted: escaped, never run, and
// the pages' CSP blocks scripts anyway. No JS: the unified/split toggle is a link.

/**
 * A build still "building" after this long is marked failed (timed out) and the owner told. The
 * builder gives up at 45 minutes; the margin is for its last checks and the poll.
 */
export const BUILD_TIMEOUT_MS = 60 * 60_000;

/**
 * Whether watch() marked a build timed out. A builder that died never writes a final result,
 * so its result file says "building" forever: every page that shows builds asks this too.
 */
export const timedOut = (db: DB, id: string | number): boolean => !!kvGet(db, `selfedit.timed_out.${id}`);
/** Diff lines rendered per page; past that, files are listed with a link to the raw diff. */
const MAX_LINES = 15_000;
const LOGS = ["typecheck", "test", "eval", "ship-verify"] as const;
type LogName = (typeof LOGS)[number];

// The builder and shipper write times in seconds, Mormo in milliseconds.
const ms = (t: number | undefined) => (t === undefined ? undefined : t < 1e12 ? t * 1000 : t);

export interface DiffLine {
  kind: "ctx" | "add" | "del" | "hunk" | "note";
  text: string;
  old?: number;
  new?: number;
}

export interface DiffFile {
  path: string;
  change: "added" | "deleted" | "modified";
  added: number;
  removed: number;
  lines: DiffLine[];
}

/**
 * Split a git diff into files and numbered lines. Hunk lengths come from the @@ headers, so a
 * removed line that happens to read "--- x" or "diff --git" is still just a removed line.
 */
export function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let f: DiffFile | undefined;
  let oldN = 0;
  let newN = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of diff.split("\n")) {
    if (f && (oldLeft > 0 || newLeft > 0)) {
      const c = line[0];
      if (c === "+") {
        f.lines.push({ kind: "add", text: line.slice(1), new: newN++ });
        f.added++;
        newLeft--;
      } else if (c === "-") {
        f.lines.push({ kind: "del", text: line.slice(1), old: oldN++ });
        f.removed++;
        oldLeft--;
      } else if (c === "\\") {
        f.lines.push({ kind: "note", text: line });
      } else {
        f.lines.push({ kind: "ctx", text: line.slice(1), old: oldN++, new: newN++ });
        oldLeft--;
        newLeft--;
      }
      continue;
    }
    const head = /^diff --git a\/(\S+) b\/(\S+)$/.exec(line);
    if (head) {
      f = { path: head[2]!, change: "modified", added: 0, removed: 0, lines: [] };
      files.push(f);
      continue;
    }
    if (!f) continue;
    if (line.startsWith("new file mode")) f.change = "added";
    else if (line.startsWith("deleted file mode")) f.change = "deleted";
    else if (line[0] === "\\") f.lines.push({ kind: "note", text: line });
    const h = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (h) {
      oldN = Number(h[1]);
      oldLeft = h[2] === undefined ? 1 : Number(h[2]);
      newN = Number(h[3]);
      newLeft = h[4] === undefined ? 1 : Number(h[4]);
      f.lines.push({ kind: "hunk", text: line });
    }
  }
  return files;
}

/** Where an edit is, in the owner's words. */
export function stageOf(r: BuildResult | undefined, ship: ShipStatus | undefined, approved: boolean, queued: boolean, timedOut: boolean): string {
  if (ship) return { shipped: "shipped", rolled_back: "rolled back", failed: "ship failed", refused: "ship refused" }[ship.status];
  if (r?.status === "ready") return approved ? "shipping" : "ready";
  if (r?.status === "building") return timedOut ? "failed (timed out)" : "building";
  if (r) return { failed: "failed", refused: "refused", no_change: "no change" }[r.status];
  return queued ? "queued" : "unknown";
}

/** "tests 90/90": passed from the result, the total from the test log's own count. */
export function testsText(r: BuildResult, testLog: string): string {
  const total = [...testLog.matchAll(/^(?:# |ℹ )tests (\d+)/gm)].pop()?.[1];
  if (r.tests_passed && total) return `tests ${r.tests_passed}/${total}`;
  if (r.tests_passed) return `tests ${r.tests} (${r.tests_passed} passed)`;
  return `tests ${r.tests ?? "not run"}`;
}

/** The behaviour suite in a few words, and why it didn't run when it didn't. */
export function evalsText(r: BuildResult): { short: string; why?: string } {
  if (r.evals === "pass") return { short: "behaviour suite passed" };
  if (r.evals === "fail") return { short: "behaviour suite failed" };
  if (!r.evals) return { short: "behaviour suite not run", why: "the build stopped before the checks" };
  const why = r.typecheck === "fail" || r.tests === "fail" ? "the typecheck or tests failed first" : "nothing under src/agent or src/tools changed";
  return { short: "behaviour suite not run", why };
}

/** The one line sent when a build finishes. Never the builder's summary: that's on the page. */
export function buildNotice(r: BuildResult, title: string, testLog: string): string {
  const name = `#${r.id} ${title}`.trim();
  if (r.status === "no_change") return `${name}: the builder made no changes.`;
  if (r.status === "refused") return `${name} was refused: it touched protected files (${(r.forbidden ?? []).join(", ").slice(0, 200)}).`;
  const checks = `${r.typecheck === "fail" ? "typecheck failed, " : ""}${testsText(r, testLog)}, ${evalsText(r).short}`;
  if (r.status === "ready") return `${name} is ready: ${checks}`;
  return `${name} failed${r.stage ? ` at ${r.stage}` : ""}: ${checks}`;
}

/** The one line sent with a ship outcome. The shipper's detail is trimmed to its first line. */
export function shipNotice(s: ShipStatus, title: string): string {
  const icon = s.status === "shipped" ? "✅" : s.status === "rolled_back" ? "↩️" : "⚠️";
  const detail = s.status === "shipped" ? "" : (s.detail ?? "").split("\n")[0]!.trim().slice(0, 140);
  return `${icon} #${s.id} ${title}`.trim() + ` ${s.status.replace("_", " ")}${detail ? `: ${detail}` : "."}`;
}

/**
 * The edit a rebuild replaces, from its title: "Rebuild #25 on main", "Retry #14: …", "Rebase
 * audit #35 on main". That's how rebuilds are named, and nothing else records the link.
 */
export function rebuildOf(title: string): string | undefined {
  return /^(?:rebuild|retry|redo|rebase)\b[^#:]{0,40}#(\d+)\b/i.exec(title.trim())?.[1];
}

/** The build on its own, without the ship stage folded in (the index shows both). */
export function buildStatus(r: BuildResult | undefined, queued: boolean, timedOut: boolean): string {
  if (r?.status === "building") return timedOut ? "timed out" : "building";
  if (r) return r.status.replace("_", " ");
  return queued ? "queued" : "unknown";
}

/** What shipping did: the shipper's outcome, or where it stands without one. */
export function shipOutcome(ship: ShipStatus | undefined, approved: boolean): string {
  if (ship) return { shipped: "shipped", rolled_back: "rolled back", failed: "failed", refused: "refused" }[ship.status];
  return approved ? "shipping" : "not shipped";
}

// Links within the pages server go out as paths: the page is already on the right host.
const rel = (url: string) => url.replace(/^https?:\/\/[^/]+/, "");

export class Changes {
  constructor(
    private se: SelfEdit,
    private db: DB,
    private pages: Pick<Pages, "signedLink" | "checkSigned">,
    private tz: string,
    private dir = JOBS,
  ) {}

  link(id: string): string {
    return this.pages.signedLink(`/changes/${id}`);
  }

  indexLink(): string {
    return this.pages.signedLink("/changes");
  }

  private meta(id: string): { title?: string; request?: string; queued_at?: number } {
    try {
      return JSON.parse(kvGet(this.db, `selfedit.job.${id}`) ?? "{}");
    } catch {
      return {};
    }
  }

  /** Every self-edit Mormo queued, newest first. */
  ids(): string[] {
    return (this.db.prepare("SELECT key FROM kv WHERE key LIKE 'selfedit.job.%'").all() as { key: string }[]).map((r) => r.key.slice(13)).filter((id) => /^\d+$/.test(id)).sort((a, b) => Number(b) - Number(a));
  }

  // Written by Mormo itself when the owner approves (SelfEdit.approve), so read directly.
  private approvedAt(id: string): number | undefined {
    const f = join(this.dir, "approved", `${id}.json`);
    if (!existsSync(f)) return undefined;
    try {
      return (JSON.parse(readFileSync(f, "utf8")) as { approved_at?: number }).approved_at;
    } catch {
      return undefined;
    }
  }

  stage(id: string): string {
    return stageOf(this.se.result(id), this.se.shipped(id), this.approvedAt(id) !== undefined, this.se.queued().includes(id), !!kvGet(this.db, `selfedit.timed_out.${id}`));
  }

  /**
   * Called on each poll: note when a build is first seen building (the builder's final result
   * doesn't keep its start time), and mark builds stuck past the timeout. Returns the newly
   * timed-out ones, once each. Mormo can't stop the builder (another user); a build that does
   * finish later still reports normally.
   */
  watch(now: number): string[] {
    const out: string[] = [];
    for (const id of this.ids().slice(0, 30)) {
      const r = this.se.result(id);
      if (r?.status !== "building") continue;
      const startedKey = `selfedit.started.${id}`;
      if (!kvGet(this.db, startedKey)) kvSet(this.db, startedKey, String(ms(r.started_at) ?? now));
      const started = Number(kvGet(this.db, startedKey));
      if (now - started > BUILD_TIMEOUT_MS && !kvGet(this.db, `selfedit.timed_out.${id}`)) {
        kvSet(this.db, `selfedit.timed_out.${id}`, String(now));
        out.push(id);
      }
    }
    return out;
  }

  timeoutNotice(id: string): string {
    return `⏱️ #${id} ${this.meta(id).title ?? ""}`.trim() + ` timed out: still building after ${BUILD_TIMEOUT_MS / 60_000} minutes, marked failed.`;
  }

  /** The review page for one edit. */
  page(id: string, k: string, split = false): string {
    const meta = this.meta(id);
    const r = this.se.result(id);
    const ship = this.se.shipped(id);
    const approvedAt = this.approvedAt(id);
    const stage = this.stage(id);
    const diff = r && r.status !== "building" ? this.se.diff(id) : "";
    const files = parseDiff(diff);
    const q = (extra = "") => `?k=${encodeURIComponent(k)}${extra}`;
    const when = (t: number | undefined) => (t ? escapeHtml(formatLocal(t, this.tz)) : "");
    const startedAt = ms(r?.started_at) ?? (Number(kvGet(this.db, `selfedit.started.${id}`)) || undefined);
    const finishedAt = ms(r?.finished_at);
    const timedOutAt = Number(kvGet(this.db, `selfedit.timed_out.${id}`)) || undefined;

    const times: [string, number | undefined][] = [
      ["queued", meta.queued_at],
      ["building", startedAt],
      ...(timedOutAt && r?.status === "building" ? ([["timed out", timedOutAt]] as [string, number][]) : []),
      [r?.status === "ready" ? "ready" : (r?.status ?? "").replace("_", " "), r && r.status !== "building" ? finishedAt : undefined],
      ["shipping", ms(approvedAt)],
      [ship ? ship.status.replace("_", " ") : "", ms(ship?.at)],
    ];
    const timeline = ui.kv(times.filter(([label, t]) => label && t).map(([label, t]) => [label, when(t)]));

    const sens = sensitiveFiles(files.map((f) => f.path));
    const deps = depChanges(diff);
    const logRow = (name: LogName, text: string, detail?: string): ui.RowItem => ({ title: escapeHtml(text), meta: "log →", detail, href: `/changes/${id}/log/${name}${q()}` });
    const ev = r ? evalsText(r) : undefined;
    const checks = r && r.status !== "building" && r.status !== "no_change"
      ? ui.rows([
          logRow("typecheck", `typecheck ${r.typecheck ?? "not run"}`),
          logRow("test", testsText(r, this.se.log(id, "test"))),
          logRow("eval", ev!.short, ev!.why ? escapeHtml(ev!.why) : undefined),
          ...(ship ? [logRow("ship-verify", "shipper's re-check")] : []),
        ])
      : ui.empty("Not built yet.");
    const buildTime = startedAt && finishedAt && finishedAt >= startedAt ? `${Math.round((finishedAt - startedAt) / 60_000)} min` : "";

    const plusMinus = (a: number, d: number) => `<span class="plus">+${a}</span> <span class="minus">−${d}</span>`;
    const filesList = ui.rows(
      files.map((f, i) => ({ title: `${sens.includes(f.path) ? "⚠️ " : ""}${escapeHtml(f.path)}`, meta: `${f.change !== "modified" ? `${f.change} ` : ""}${plusMinus(f.added, f.removed)}`, href: `#f${i}` })),
    );

    let budget = MAX_LINES;
    const sections = files.map((f, i) => {
      const body = budget >= f.lines.length ? (split ? splitRows(f.lines) : unifiedRows(f.lines)) : "";
      budget -= f.lines.length;
      return `<section class="file" id="f${i}"><h3>${escapeHtml(f.path)} ${plusMinus(f.added, f.removed)}</h3>${body ? `<div class="code"><table class="${split ? "split" : "unified"}">${body}</table></div>` : `<p class="meta">Too long to show here; see the <a href="/changes/${id}/diff${q()}">raw diff</a>.</p>`}</section>`;
    });

    const total = files.reduce((a, f) => [a[0]! + f.added, a[1]! + f.removed], [0, 0]);
    let n = 0;
    const sec = (label: string, html: string, extra = "") => ui.sectionHead(++n, label, extra) + html;
    const body = [
      `<p>${stagePill(stage)}</p>`,
      sens.length ? `<p class="flag">⚠️ Touches safety-critical code: ${sens.map(escapeHtml).join(", ")}. Read these parts of the diff before approving.</p>` : "",
      deps.length ? `<p class="flag">⚠️ Adds or changes dependencies: ${deps.map(escapeHtml).join(", ")}.</p>` : "",
      timeline,
      sec("Brief", `<p class="meta">As you approved it.</p><div class="brief">${escapeHtml(meta.request ?? "")}</div>`),
      sec(
        "Checks",
        `<p class="meta">Builder-reported; the shipper re-runs them before deploying.</p>${checks}${ui.kv([
          ["cost", r?.cost_usd !== undefined ? `$${r.cost_usd.toFixed(2)}` : ""],
          ["build time", buildTime],
          ["diff sha256", r?.diff_hash ? `<code>${escapeHtml(r.diff_hash.slice(0, 12))}…</code>` : ""],
        ])}`,
      ),
      ship || r?.commit
        ? sec("Outcome", ui.kv([["commit", r?.commit ? `<code>${escapeHtml(r.commit.slice(0, 12))}</code>` : ""], ["ship", ship ? escapeHtml(`${ship.status.replace("_", " ")}: ${ship.detail ?? ""}`) : "Not shipped yet."]]))
        : "",
      files.length ? sec("Files", filesList, `${files.length} file${files.length === 1 ? "" : "s"} ${plusMinus(total[0]!, total[1]!)}`) : "",
      r?.summary ? sec("Builder's summary", `<p class="meta">Written by the builder, unverified; the diff is what counts.</p><div class="summary">${renderMarkdown(r.summary.slice(0, 20_000))}</div>`) : "",
      files.length
        ? sec("Diff", `<p class="chips">${split ? `<a class="chip" href="${q()}">unified</a><a class="chip" aria-current="page">split</a>` : `<a class="chip" aria-current="page">unified</a><a class="chip" href="${q("&view=split")}">split</a>`}<a class="chip" href="/changes/${id}/diff${q()}">raw</a></p>${sections.join("")}`)
        : "",
    ];
    return shell(`#${id} ${meta.title ?? ""}`.trim(), body.filter(Boolean).join("\n"), this.nav(id));
  }

  /** "#25", linked to its page when Mormo knows that edit. */
  private ref(id: string, text = `#${id}`): string {
    return this.meta(id).title !== undefined ? `<a href="${escapeHtml(rel(this.link(id)))}">${escapeHtml(text)}</a>` : escapeHtml(text);
  }

  /** Top of a review page: back to the index, the edit it rebuilds, and the older and newer edits. */
  private nav(id: string): string {
    const ids = this.ids();
    const i = ids.indexOf(id);
    // ids() is newest first, so the older edit comes after this one.
    const older = i >= 0 ? ids[i + 1] : undefined;
    const newer = i > 0 ? ids[i - 1] : undefined;
    const of = rebuildOf(this.meta(id).title ?? "");
    return [
      `<a href="${escapeHtml(rel(this.indexLink()))}">← all self-edits</a>`,
      of ? `<span>rebuilds ${this.ref(of)}</span>` : "",
      older || newer ? `<span class="pn">${older ? this.ref(older, `‹ #${older}`) : ""}${older && newer ? " · " : ""}${newer ? this.ref(newer, `#${newer} ›`) : ""}</span>` : "",
    ]
      .filter(Boolean)
      .join(" ");
  }

  /**
   * Every self-edit, newest first: one row each, the title linked to its review page, build and
   * ship as pills, and the queued date, cost and the edit it rebuilds on the line below.
   */
  index(): string {
    const queued = this.se.queued();
    const items = this.ids().map((id): ui.RowItem => {
      const meta = this.meta(id);
      const r = this.se.result(id);
      const build = buildStatus(r, queued.includes(id), !!kvGet(this.db, `selfedit.timed_out.${id}`));
      const ship = shipOutcome(this.se.shipped(id), this.approvedAt(id) !== undefined);
      const shipBad = ship === "failed" || ship === "refused";
      const of = rebuildOf(meta.title ?? "");
      const details = [
        meta.queued_at ? escapeHtml(formatLocal(meta.queued_at, this.tz)) : "",
        r?.cost_usd !== undefined ? `$${r.cost_usd.toFixed(2)}` : "",
        of ? `rebuilds ${this.ref(of)}` : "",
      ].filter(Boolean);
      // The title is the link rather than the whole row: the detail line can hold a link of its own.
      return {
        title: `<a href="${escapeHtml(rel(this.link(id)))}">#${id} ${escapeHtml(meta.title ?? "")}</a>`,
        meta: `${ui.pill(`build ${build}`, ui.toneOf(build.split(" ")[0]!))} ${shipBad ? ui.pill(`ship ${ship}`, "bad") : ui.pill(ship)}`,
        detail: details.join(" · "),
      };
    });
    return shell("Self-edits", `<p class="meta">Newest first; each links to its review page and diff.</p>${ui.rows(items, "None yet.")}`);
  }

  /** Route for /changes on the tailnet pages server. Every path needs a link Mormo signed. */
  async handle(_req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> {
    const k = url.searchParams.get("k");
    const html = (s: string) => res.writeHead(200, { ...headers, "Content-Type": "text/html; charset=utf-8" }).end(s);
    const text = (s: string) => res.writeHead(200, { ...headers, "Content-Type": "text/plain; charset=utf-8" }).end(s);
    if (/^\/changes\/?$/.test(url.pathname) && this.pages.checkSigned("/changes", k)) {
      html(this.index());
      return true;
    }
    const m = /^\/changes\/(\d+)(?:\/(diff|log\/([a-z-]+)))?$/.exec(url.pathname);
    if (m && this.pages.checkSigned(`/changes/${m[1]}`, k) && this.meta(m[1]!).title !== undefined) {
      const id = m[1]!;
      if (!m[2]) html(this.page(id, k!, url.searchParams.get("view") === "split"));
      else if (m[2] === "diff") text(this.se.diff(id));
      else if ((LOGS as readonly string[]).includes(m[3]!)) text(this.se.log(id, m[3] as LogName) || "(empty)\n");
      else res.writeHead(404, headers).end("not found\n");
      return true;
    }
    res.writeHead(404, headers).end("not found\n");
    return true;
  }
}

const num = (n: number | undefined) => (n === undefined ? "<td class=n></td>" : `<td class=n>${n}</td>`);
const code = (l: DiffLine | undefined) => (l ? `<td class="c ${l.kind}">${escapeHtml(l.text)}</td>` : `<td class="c empty"></td>`);

function unifiedRows(lines: DiffLine[]): string {
  return lines
    .map((l) => (l.kind === "hunk" || l.kind === "note" ? `<tr class="${l.kind}"><td colspan=3>${escapeHtml(l.text)}</td></tr>` : `<tr class="${l.kind}">${num(l.old)}${num(l.new)}<td class="c">${escapeHtml(l.text)}</td></tr>`))
    .join("");
}

/** Side by side: removed lines on the left, paired with the added lines that replace them. */
function splitRows(lines: DiffLine[]): string {
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const l = lines[i]!;
    if (l.kind === "hunk" || l.kind === "note") {
      out.push(`<tr class="${l.kind}"><td colspan=4>${escapeHtml(l.text)}</td></tr>`);
      i++;
    } else if (l.kind === "ctx") {
      out.push(`<tr>${num(l.old)}${code(l)}${num(l.new)}${code(l)}</tr>`);
      i++;
    } else {
      const dels: DiffLine[] = [];
      const adds: DiffLine[] = [];
      while (lines[i]?.kind === "del") dels.push(lines[i++]!);
      while (lines[i]?.kind === "add") adds.push(lines[i++]!);
      for (let j = 0; j < Math.max(dels.length, adds.length); j++) out.push(`<tr>${num(dels[j]?.old)}${code(dels[j])}${num(adds[j]?.new)}${code(adds[j])}</tr>`);
    }
  }
  return out.join("");
}

/** The edit's stage as a pill; "rolled back" and the like read from their first word. */
function stagePill(stage: string): string {
  return ui.pill(stage, ui.toneOf(stage) === "idle" ? ui.toneOf(stage.split(" ")[0]!) : ui.toneOf(stage));
}

// What only these pages need, on top of src/ui: the diff boxes and the edit's own nav. Colors are
// the design tokens only. The page never scrolls sideways (long words wrap); each file's code
// scrolls in its own box, the one place a long line stays whole.
const CSS = `
.edits-nav{display:flex;flex-wrap:wrap;align-items:center;gap:0 16px;margin:0}.edits-nav a{display:inline-flex;align-items:center;min-height:44px}.edits-nav .pn{margin-left:auto}
.flag{margin:10px 0;padding:8px 12px;border-left:2px solid var(--warn);color:var(--ink)}
.brief{white-space:pre-wrap;padding:8px 12px;border-left:2px solid var(--rule)}
.summary{overflow-wrap:anywhere}.summary pre{overflow-x:auto}.summary h1,.summary h2,.summary h3{font-size:16px;margin:16px 0 4px}
.plus{color:var(--ok)}.minus{color:var(--bad)}
.file{border:1px solid var(--rule);border-radius:4px;margin:16px 0;overflow:hidden}
.file h3{font:500 12px var(--mono);margin:0;padding:10px;background:var(--card);border-bottom:1px solid var(--rule)}
.code{overflow-x:auto;-webkit-overflow-scrolling:touch}
.code table{border-collapse:collapse;min-width:100%;font:12px/1.45 var(--mono)}
.code td{padding:0 8px;white-space:pre;vertical-align:top;overflow-wrap:normal}
.code td.n{color:var(--mute);text-align:right;user-select:none;-webkit-user-select:none;min-width:2.5rem;border-right:1px solid var(--rule)}
tr.add,td.add{background:color-mix(in srgb,var(--ok) 14%,transparent)}tr.del,td.del{background:color-mix(in srgb,var(--bad) 14%,transparent)}td.empty{background:var(--card)}
tr.hunk td,tr.note td{color:var(--mute);background:var(--card);padding:2px 8px}
.split td.c{width:50%}`;

function shell(title: string, body: string, nav = ""): string {
  return ui.page({ title, kicker: "self-edits", css: CSS, body: `${nav ? `<p class="meta edits-nav">${nav}</p>` : ""}${body}` });
}
