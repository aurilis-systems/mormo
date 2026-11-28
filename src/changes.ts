import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { kvGet, kvSet, type DB } from "./db.js";
import { escapeHtml, renderMarkdown, type Pages } from "./pages.js";
import { depChanges, JOBS, sensitiveFiles, type BuildResult, type SelfEdit, type ShipStatus } from "./selfedit.js";
import { formatLocal } from "./time.js";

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
    const timeline = times.filter(([label, t]) => label && t).map(([label, t]) => `<li><b>${escapeHtml(label)}</b> ${when(t)}</li>`).join("");

    const sens = sensitiveFiles(files.map((f) => f.path));
    const deps = depChanges(diff);
    const logLink = (name: LogName, text: string) => `<a href="/changes/${id}/log/${name}${q()}">${escapeHtml(text)}</a>`;
    const ev = r ? evalsText(r) : undefined;
    const checks = r && r.status !== "building" && r.status !== "no_change"
      ? `<ul><li>${logLink("typecheck", `typecheck ${r.typecheck ?? "not run"}`)}</li><li>${logLink("test", testsText(r, this.se.log(id, "test")))}</li><li>${logLink("eval", ev!.short)}${ev!.why ? ` <span class="meta">(${escapeHtml(ev!.why)})</span>` : ""}</li>${ship ? `<li>${logLink("ship-verify", "shipper's re-check")}</li>` : ""}</ul>`
      : "<p class=meta>Not built yet.</p>";
    const buildTime = startedAt && finishedAt && finishedAt >= startedAt ? `${Math.round((finishedAt - startedAt) / 60_000)} min` : "";

    const filesList = files.length
      ? `<ul class="files">${files.map((f, i) => `<li><a href="#f${i}">${escapeHtml(f.path)}</a>${f.change !== "modified" ? ` <span class="meta">${f.change}</span>` : ""} <span class="plus">+${f.added}</span> <span class="minus">−${f.removed}</span>${sens.includes(f.path) ? " ⚠️" : ""}</li>`).join("")}</ul>`
      : "";

    let budget = MAX_LINES;
    const sections = files.map((f, i) => {
      const body = budget >= f.lines.length ? (split ? splitRows(f.lines) : unifiedRows(f.lines)) : "";
      budget -= f.lines.length;
      return `<section class="file" id="f${i}"><h3>${escapeHtml(f.path)} <span class="plus">+${f.added}</span> <span class="minus">−${f.removed}</span></h3>${body ? `<div class="code"><table class="${split ? "split" : "unified"}">${body}</table></div>` : `<p class="meta">Too long to show here; see the <a href="/changes/${id}/diff${q()}">raw diff</a>.</p>`}</section>`;
    });

    const total = files.reduce((a, f) => [a[0]! + f.added, a[1]! + f.removed], [0, 0]);
    const body = [
      `<p><span class="stage s-${escapeHtml(stage.split(" ")[0]!)}">${escapeHtml(stage)}</span></p>`,
      sens.length ? `<p class="warn">⚠️ Touches safety-critical code: ${sens.map(escapeHtml).join(", ")}. Read these parts of the diff before approving.</p>` : "",
      deps.length ? `<p class="warn">⚠️ Adds or changes dependencies: ${deps.map(escapeHtml).join(", ")}.</p>` : "",
      `<ul class="times">${timeline}</ul>`,
      `<h2>Brief</h2><p class="meta">As you approved it.</p><div class="brief">${escapeHtml(meta.request ?? "")}</div>`,
      `<h2>Checks</h2><p class="meta">Builder-reported; the shipper re-runs them before deploying.</p>${checks}`,
      `<p>${r?.cost_usd !== undefined ? `Cost $${r.cost_usd.toFixed(2)}` : ""}${buildTime ? ` · build time ${buildTime}` : ""}${r?.diff_hash ? ` · diff sha256 <code>${escapeHtml(r.diff_hash.slice(0, 12))}…</code>` : ""}</p>`,
      ship || r?.commit
        ? `<h2>Outcome</h2><p>${r?.commit ? `Commit <code>${escapeHtml(r.commit.slice(0, 12))}</code>. ` : ""}${ship ? escapeHtml(`${ship.status.replace("_", " ")}: ${ship.detail ?? ""}`) : "Not shipped yet."}</p>`
        : "",
      files.length ? `<h2>Files</h2><p>${files.length} file${files.length === 1 ? "" : "s"}, <span class="plus">+${total[0]}</span> <span class="minus">−${total[1]}</span></p>${filesList}` : "",
      r?.summary ? `<h2>Builder's summary</h2><p class="meta">Written by the builder, unverified; the diff is what counts.</p><div class="summary">${renderMarkdown(r.summary.slice(0, 20_000))}</div>` : "",
      files.length
        ? `<h2>Diff</h2><p class="toggle">${split ? `<a href="${q()}">Unified</a> · <b>Split</b>` : `<b>Unified</b> · <a href="${q("&view=split")}">Split</a>`} · <a href="/changes/${id}/diff${q()}">Raw</a></p>${sections.join("")}`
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

  /** Every self-edit, newest first: one entry each, stacked rather than a table so it fits a phone. */
  index(): string {
    const queued = this.se.queued();
    const items = this.ids().map((id) => {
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
      const pills = [
        `<span class="stage s-${escapeHtml(build.split(" ")[0]!)}">build ${escapeHtml(build)}</span>`,
        `<span class="stage ${shipBad ? "s-ship" : `s-${ship.split(" ")[0]}`}">${shipBad ? `ship ${ship}` : ship}</span>`,
      ];
      return `<li><a href="${escapeHtml(rel(this.link(id)))}">#${id} ${escapeHtml(meta.title ?? "")}</a><br>${pills.join(" ")} <span class="meta">${details.join(" · ")}</span></li>`;
    });
    return shell("Self-edits", items.length ? `<p class="meta">Newest first; each links to its review page and diff.</p><ul class="index">${items.join("")}</ul>` : "<p>None yet.</p>");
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

// Phone first: the page never scrolls sideways (long words wrap); each file's code scrolls in its own box.
const CSS = `
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{font:16px/1.5 -apple-system,system-ui,sans-serif;max-width:72rem;margin:1rem auto;padding:0 .75rem;color:#1d1d1f;background:#fff;overflow-wrap:anywhere}
a{color:#0a58ca}h1{font-size:1.4rem}h2{font-size:1.15rem;margin-top:1.6rem}h3{font:600 .9rem ui-monospace,monospace;margin:0;padding:.5rem .6rem;background:rgba(127,127,127,.1)}
.meta{color:#888;font-size:.85rem}.warn{background:#fff3cd;color:#664d03;padding:.5rem .75rem;border-radius:6px}
.stage{display:inline-block;padding:.1rem .55rem;border-radius:1rem;font-size:.85rem;background:#e7e7ea}
.s-ready,.s-shipped{background:#d1f0d9;color:#0f5132}.s-failed,.s-refused,.s-rolled,.s-ship,.s-timed{background:#f8d7da;color:#842029}.s-building,.s-shipping,.s-queued{background:#dbe7ff;color:#084298}
.times{padding-left:1.1rem}.brief{white-space:pre-wrap;padding:.6rem .75rem;border-left:3px solid #888;background:rgba(127,127,127,.07)}
.summary pre{overflow-x:auto;max-width:100%}.summary{overflow-wrap:anywhere}
.plus{color:#1a7f37}.minus{color:#cf222e}.files,.index{padding-left:1.1rem}.files li{margin:.2rem 0}.index{list-style:none;padding:0}.index li{margin:0 0 .8rem}
.nav{display:flex;flex-wrap:wrap;gap:.3rem 1rem}.nav .pn{margin-left:auto}
.file{border:1px solid rgba(127,127,127,.3);border-radius:6px;margin:1rem 0;overflow:hidden}
.code{overflow-x:auto;-webkit-overflow-scrolling:touch}
.code table{border-collapse:collapse;min-width:100%;font:12px/1.45 ui-monospace,SFMono-Regular,Menlo,monospace}
.code td{padding:0 .5rem;white-space:pre;vertical-align:top;overflow-wrap:normal}
.code td.n{color:#888;text-align:right;user-select:none;-webkit-user-select:none;min-width:2.5rem;border-right:1px solid rgba(127,127,127,.2)}
tr.add,td.add{background:#e6ffec}tr.del,td.del{background:#ffebe9}td.empty{background:rgba(127,127,127,.06)}
tr.hunk td,tr.note td{color:#888;background:rgba(84,174,255,.1);padding:.15rem .5rem}
.split td.c{width:50%}
@media(prefers-color-scheme:dark){body{color:#e8e8ea;background:#121214}a{color:#8ab4ff}.warn{background:#3d3204;color:#ffe08a}
.stage{background:#2a2a2e}.s-ready,.s-shipped{background:#0f3d22;color:#a6e9bc}.s-failed,.s-refused,.s-rolled,.s-ship,.s-timed{background:#4a1418;color:#f5b7bd}.s-building,.s-shipping,.s-queued{background:#14284d;color:#a8c5ff}
tr.add,td.add{background:#12361f}tr.del,td.del{background:#3f1519}.plus{color:#56d364}.minus{color:#f85149}}`;

function shell(title: string, body: string, nav = ""): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow"><title>${escapeHtml(title)}</title><style>${CSS}</style></head><body>
${nav ? `<p class="meta nav">${nav}</p>` : ""}<h1>${escapeHtml(title)}</h1>
${body}</body></html>`;
}
