import type { IncomingMessage, ServerResponse } from "node:http";
import { createReadStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DB } from "./db.js";
import { escapeHtml } from "./pages.js";
import { dur } from "./fleet.js";
import { formatTime, localIso } from "./time.js";
import type { AppAuth } from "./app.js";
import type { AppFrame } from "./app-nav.js";
import { JobSchema, ReportSchema, REPORT_STATUSES, SPOOL, sourceLabel, type Job, type Report } from "./research-core.js";
import { RUNNER_FIX, SETUP_NOT_DONE, type Research, type RunnerStatus } from "./research.js";
import { aboutJob, type JobInfo, type ResearchJobs } from "./research-jobs.js";
import { sameSite } from "./app-page.js";
import { log } from "./log.js";
import * as ui from "./ui/index.js";

// The research page (docs/research-runner.md): research jobs (research-jobs.ts) with a cancel
// button, then the trials: the runner's state, every trial ever run, one trial's detail, and its
// artifacts as downloads. Cancel is the only thing it can change. Behind the app's owner session
// (AppAuth.requireSession: the private host and the owner's passkey or password; portal users
// never reach /ops/research, see PORTAL_PATHS).
//
// Everything a trial produced (output, request hosts, artifact names, the download URL, error
// text) is a stranger's text, so it's only ever escaped text: in <pre> or a table cell, never
// markdown, HTML or a link. Artifacts go out as attachments with nosniff and a sandboxing CSP,
// so a trial's HTML or SVG can never render on Mormo's origin.
//
// Job files and reports go after 30 days, but the list covers every job: research_jobs keeps
// each job's spec and outcome once seen, and is filled from the spool on every page load.

export const RESEARCH_PATH = "/ops/research";
export const PAGE_SIZE = 50;
/** Reload while anything is queued or running. Script-free: a meta refresh, as the ops page. */
export const RESEARCH_REFRESH_S = 10;
/** Output shown before "show more". */
const TAIL_CHARS = 4000;

export const RESEARCH_PAGE_SCHEMA = `
CREATE TABLE IF NOT EXISTS research_jobs (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  network TEXT NOT NULL,
  commands TEXT NOT NULL,
  limits TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT,
  started_at INTEGER,
  finished_at INTEGER,
  wall_ms INTEGER,
  peak_memory_bytes INTEGER
);
CREATE INDEX IF NOT EXISTS research_jobs_created ON research_jobs(created_at);
`;

interface JobRow {
  id: string;
  source: string;
  network: string;
  commands: string;
  limits: string;
  created_at: number;
  status: string | null;
  started_at: number | null;
  finished_at: number | null;
  wall_ms: number | null;
  peak_memory_bytes: number | null;
}

/** A job file Mormo itself can't read back: the worker can't run it either. */
export interface BadJobFile {
  name: string;
  why: string;
}

export interface ResearchPageDeps {
  db: DB;
  research: Research;
  tz: string;
  frame: Pick<AppFrame, "nav">;
  jobs?: Pick<ResearchJobs, "list" | "lines" | "cancel">;
  /** The owner cancelled a job here, for the chat's model to know. */
  cancelled?: (id: string) => void;
  /** The activity page with these query parameters. */
  activityLink?: (params: Record<string, string>) => string;
  now?: () => number;
}

/** The filters the list takes from its query string; owner-typed, so checked and capped. */
export interface ListView {
  status: string;
  q: string;
  page: number;
}

const LIST_STATUSES = ["queued", "running", ...REPORT_STATUSES] as const;

export function parseListView(sp: URLSearchParams): ListView {
  const status = (LIST_STATUSES as readonly string[]).includes(sp.get("status") ?? "") ? sp.get("status")! : "";
  return { status, q: (sp.get("q") ?? "").trim().slice(0, 100), page: Math.max(1, Math.min(1e6, Number.parseInt(sp.get("page") ?? "1", 10) || 1)) };
}

const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);

/** Why a file didn't read as a job, without quoting it (JSON.parse errors carry a snippet). */
function whyBad(err: unknown): string {
  const code = (err as NodeJS.ErrnoException)?.code;
  if (code) return `can't be read (${code})`;
  if (err instanceof SyntaxError) return "isn't valid JSON";
  return "doesn't match the job format";
}

export class ResearchPage {
  private now: () => number;

  constructor(private d: ResearchPageDeps) {
    d.db.exec(RESEARCH_PAGE_SCHEMA);
    this.now = d.now ?? Date.now;
  }

  /**
   * Record every job in the spool that isn't recorded yet, and the outcome of every recorded job
   * whose report has since appeared. Finished rows aren't read again. Returns the job files that
   * don't read as jobs.
   */
  sync(): BadJobFile[] {
    const { db, research } = this.d;
    const dir = join(research.spool, SPOOL.jobs);
    let files: string[];
    try {
      files = readdirSync(dir);
    } catch {
      return [];
    }
    const known = new Map((db.prepare("SELECT id, status FROM research_jobs").all() as { id: string; status: string | null }[]).map((r) => [r.id, r.status]));
    const bad: BadJobFile[] = [];
    const insert = db.prepare("INSERT OR IGNORE INTO research_jobs(id, source, network, commands, limits, created_at) VALUES(?, ?, ?, ?, ?, ?)");
    const finish = db.prepare("UPDATE research_jobs SET status = ?, started_at = ?, finished_at = ?, wall_ms = ?, peak_memory_bytes = ? WHERE id = ? AND status IS NULL");
    for (const f of files) {
      // Dot files are Mormo's half-written temp files (writeJobFile); the worker skips them too.
      if (f.startsWith(".") || !f.endsWith(".json")) continue;
      const m = /^([a-z0-9]{12})\.json$/.exec(f);
      if (!m) {
        bad.push({ name: f, why: "isn't named like a job" });
        continue;
      }
      const id = m[1]!;
      if (known.get(id)) continue;
      if (!known.has(id)) {
        try {
          const job = JobSchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
          if (job.id !== id) throw new TypeError("id mismatch");
          // A page Mormo read, not a trial.
          if (job.lane === "page") continue;
          insert.run(id, sourceLabel(job.source), job.network, JSON.stringify(job.commands), JSON.stringify(job.limits), job.created_at);
        } catch (e) {
          bad.push({ name: f, why: whyBad(e) });
          continue;
        }
      }
      const rep = this.report(id);
      if (rep) finish.run(rep.status, rep.started_at, rep.finished_at, rep.wall_ms, rep.peak_memory_bytes, id);
    }
    return bad;
  }

  private report(id: string): Report | undefined {
    try {
      const r = ReportSchema.parse(JSON.parse(readFileSync(join(this.d.research.spool, SPOOL.results, id, "report.json"), "utf8")));
      return r.id === id ? r : undefined;
    } catch {
      return undefined;
    }
  }

  /** The list's rows for a view, newest first, and the total behind them. */
  list(v: ListView, current: string | null): { rows: JobRow[]; total: number } {
    const where: string[] = [];
    const args: (string | number)[] = [];
    if (v.status === "running") (where.push("status IS NULL AND id = ?"), args.push(current ?? ""));
    else if (v.status === "queued") (where.push("status IS NULL AND id != ?"), args.push(current ?? ""));
    else if (v.status) (where.push("status = ?"), args.push(v.status));
    if (v.q) (where.push("source LIKE ? ESCAPE '\\'"), args.push(`%${likeEscape(v.q)}%`));
    const sql = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const total = (this.d.db.prepare(`SELECT COUNT(*) AS n FROM research_jobs ${sql}`).get(...args) as { n: number }).n;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(v.page, pages);
    const rows = this.d.db.prepare(`SELECT * FROM research_jobs ${sql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`).all(...args, PAGE_SIZE, (page - 1) * PAGE_SIZE) as unknown as JobRow[];
    return { rows, total };
  }

  /** A row's state in words: the report's status, or where an unfinished job stands. */
  private stateOf(r: JobRow, current: string | null): string {
    if (r.status) return r.status;
    if (r.id === current) return "running";
    const spool = this.d.research.spool;
    if (!existsSync(join(spool, SPOOL.jobs, `${r.id}.json`))) return "no report (files deleted)";
    if (existsSync(join(spool, SPOOL.results, r.id, "report.json"))) return "report unreadable";
    return "queued";
  }

  /**
   * The activity entry for the approval (or auto run) that queued a job. Entries name the job id
   * in their summary (activity.ts, summarize); older ones don't, so one research_trial entry
   * logged within two minutes of the job is taken, and only if it's the only one.
   */
  approval(id: string, createdAt: number): { at: number; outcome: string; summary: string; named: boolean } | undefined {
    const q = this.d.db.prepare("SELECT at, outcome, summary FROM activity WHERE type IN ('research_trial', 'browse_page') AND outcome IN ('completed', 'auto') AND summary LIKE ? ORDER BY at LIMIT 1");
    try {
      const named = q.get(`%${id}%`) as { at: number; outcome: string; summary: string } | undefined;
      if (named) return { ...named, named: true };
      const near = this.d.db
        .prepare("SELECT at, outcome, summary FROM activity WHERE type = 'research_trial' AND outcome IN ('completed', 'auto') AND at BETWEEN ? AND ? LIMIT 2")
        .all(createdAt - 5_000, createdAt + 120_000) as { at: number; outcome: string; summary: string }[];
      return near.length === 1 ? { ...near[0]!, named: false } : undefined;
    } catch {
      return undefined;
    }
  }

  /** Plain warning lines, each with its fix: what's wrong with the runner right now. */
  warnings(r: RunnerStatus, bad: BadJobFile[]): string[] {
    const out: string[] = [];
    const o = r.oldest_queued;
    // stuck() says why the oldest job isn't moving and the fix, covering a dead worker too.
    const stuck = o ? this.d.research.stuck(o.id, o.created_at, r) : null;
    if (!r.set_up) out.push(SETUP_NOT_DONE);
    else if (stuck) out.push(stuck);
    else if (r.heartbeat !== "alive") out.push(`${r.summary}. ${RUNNER_FIX}`);
    else if (r.failed_checks.length) out.push(r.summary);
    for (const b of bad.slice(0, 20))
      out.push(`Job file ${b.name} ${b.why}, so the worker can't run it either and research_report can't show it. Queue the trial again; the file can then be removed (sudo rm ${join(this.d.research.spool, SPOOL.jobs, b.name)}).`);
    return out;
  }

  // ── Pages ───────────────────────────────────────────────────────────────────

  listPage(sp: URLSearchParams): string {
    const { tz } = this.d;
    const now = this.now();
    const bad = this.sync();
    const r = this.d.research.runner();
    const v = parseListView(sp);
    const { rows, total } = this.list(v, r.current);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const page = Math.min(v.page, pages);
    const jobs = this.d.jobs?.list(15) ?? [];
    const active = r.queued > 0 || !!r.current || jobs.some((j) => j.status === "running");
    const refresh = active && sp.get("refresh") !== "0";

    const worker = r.heartbeat === "alive" ? (r.runs_jobs ? "up" : "up, but its setup checks fail") : "down";
    const runner = ui.kv([
      ["worker", worker],
      ["heartbeat", r.heartbeat_age_s === null ? "none" : `${e(ago(r.heartbeat_age_s * 1000))} ago`],
      ["now", r.current ? `running <a href="${e(jobHref(r.current))}"><code>${e(r.current)}</code></a>` : r.heartbeat === "alive" ? "idle" : "nothing (worker down)"],
      ["queue", `${r.queued} queued`],
      ["oldest queued", r.oldest_queued ? `<a href="${e(jobHref(r.oldest_queued.id))}"><code>${e(r.oldest_queued.id)}</code></a>, waiting ${e(ago(r.oldest_queued.age_s * 1000))}` : ""],
      ["version", r.version ? `<code>${e(r.version)}</code>` : ""],
    ]);
    const warn = this.warnings(r, bad)
      .map((w) => `<p class="err">${e(w)}</p>`)
      .join("");

    const href = (p: Partial<ListView>) => listHref({ ...v, ...p }, sp.get("refresh") === "0");
    const table = ui.table(
      ["job", "source", "network", "state", "queued", "finished", "time", "memory"],
      rows.map((x) => [
        `<a href="${e(jobHref(x.id))}"><code>${e(x.id)}</code></a>`,
        `<code>${e(x.source)}</code>`,
        e(x.network),
        e(this.stateOf(x, r.current)),
        e(formatTime(x.created_at, tz)),
        x.finished_at ? e(formatTime(x.finished_at, tz)) : "",
        x.wall_ms === null ? "" : e(duration(x.wall_ms)),
        x.peak_memory_bytes === null ? "" : e(mb(x.peak_memory_bytes)),
      ]),
      { right: [6, 7] },
      v.status || v.q ? "Nothing matches." : "No trials yet.",
    );
    // A plain GET form; the page's CSP allows form-action 'self' for it (headers below).
    const form = `<form method="get" class="filters"><label>status <select name="status"><option value="">any</option>${LIST_STATUSES.map((s) => `<option value="${s}"${v.status === s ? " selected" : ""}>${s.replace("_", " ")}</option>`).join("")}</select></label>
<label>source <input type="search" name="q" value="${e(v.q)}" placeholder="e.g. github:owner/repo or @1.2"></label> <button type="submit">Filter</button>${v.status || v.q ? ` <a href="${e(RESEARCH_PATH)}">clear</a>` : ""}</form>`;
    const first = total ? (page - 1) * PAGE_SIZE + 1 : 0;
    const count = `${total} job${total === 1 ? "" : "s"}${total > PAGE_SIZE ? `, showing ${first}–${first + rows.length - 1}` : ""}`;
    const pager =
      pages > 1
        ? ui.footer([
            page > 1 ? `<a href="${e(href({ page: page - 1 }))}" rel="prev">← Newer</a>` : "",
            `Page ${page} of ${pages}`,
            page < pages ? `<a href="${e(href({ page: page + 1 }))}" rel="next">Older →</a>` : "",
          ])
        : "";
    const toggle = !active ? "" : refresh ? `<a href="${e(listHref(v, true))}">pause</a>` : `<a href="${e(listHref(v, false))}">resume</a>`;
    return ui.page({
      title: "Research · Mormo",
      h1: "Research",
      nav: this.d.frame.nav("ops", "research"),
      lede: `${e(formatTime(now, tz))} · ${active ? (refresh ? `refreshes every ${RESEARCH_REFRESH_S}s while a job is queued or running` : "paused") : "nothing queued or running"}`,
      topRight: toggle,
      refresh: refresh ? RESEARCH_REFRESH_S : undefined,
      body: `${this.d.jobs ? ui.heading("Jobs") + this.jobsTable(jobs) : ""}${ui.heading("Trial runner")}${warn}${runner}${ui.heading("Trials", e(count))}${form}${table}`,
      footer: pager,
    });
  }

  private jobsTable(jobs: JobInfo[]): string {
    return ui.table(
      ["request", "state", "started", "cost", ""],
      jobs.map((j) => [
        j.report_id === null ? e(aboutJob(j)) : `<a href="/reports/${j.report_id}">${e(aboutJob(j))}</a>`,
        e(j.status === "running" ? j.step : j.reason ? `${j.status}: ${j.reason}` : j.status),
        e(formatTime(j.created_at, this.d.tz)),
        `$${j.cost.toFixed(2)}`,
        j.status === "running" ? `<form method="post" action="${RESEARCH_PATH}/jobs/${e(j.id)}/cancel"><button type="submit" class="btn">Cancel</button></form>` : "",
      ]),
      { right: [3] },
      "No research jobs yet. Ask for one in the chat, with a link or a topic.",
    );
  }

  /** One trial. Undefined when no job by that id was ever seen. */
  jobPage(id: string, sp: URLSearchParams): string | undefined {
    const { tz } = this.d;
    this.sync();
    const row = this.d.db.prepare("SELECT * FROM research_jobs WHERE id = ?").get(id) as JobRow | undefined;
    if (!row) return undefined;
    const r = this.d.research.runner();
    let view: ReturnType<Research["get"]> | undefined;
    try {
      view = this.d.research.get(id);
    } catch {
      view = undefined; // the job file is gone (30 days); the recorded row is what's left
    }
    const job: Pick<Job, "commands" | "network" | "limits"> = view?.job ?? { commands: JSON.parse(row.commands), network: row.network as Job["network"], limits: JSON.parse(row.limits) };
    const rep = view?.state === "done" ? view.report : undefined;
    const state = view?.state === "lost" ? "report unreadable" : this.stateOf(row, r.current);
    const active = !row.status && (state === "queued" || state === "running");
    const refresh = active && sp.get("refresh") !== "0";
    const at = (t: number | null | undefined) => (t ? e(formatTime(t, tz)) : "");

    const sec: string[] = [];
    const appr = this.approval(id, row.created_at);
    const apprHtml = appr
      ? `${e(appr.outcome === "auto" ? "ran without an approval (no private data in the conversation)" : "approved")} · ${at(appr.at)}${this.d.activityLink ? ` · <a href="${e(this.d.activityLink(appr.named ? { q: id } : { type: "research_trial", from: localIso(appr.at, tz).slice(0, 10), to: localIso(appr.at, tz).slice(0, 10) }))}">activity entry</a>` : ""}`
      : "no activity entry found";
    sec.push(
      ui.kv([
        ["source", `<code>${e(row.source)}</code>`],
        ["network", e(job.network)],
        ["state", e(state)],
        ["queued", at(row.created_at)],
        ["started", at(rep?.started_at ?? row.started_at)],
        ["finished", at(rep?.finished_at ?? row.finished_at)],
        ["duration", rep || row.wall_ms !== null ? e(duration(rep?.wall_ms ?? row.wall_ms!)) : ""],
        ["peak memory", (rep?.peak_memory_bytes ?? row.peak_memory_bytes) != null ? e(mb((rep?.peak_memory_bytes ?? row.peak_memory_bytes)!)) : ""],
        ["exit code", rep && rep.exit_code !== null ? e(rep.exit_code) : ""],
        ["signal", rep?.signal ? e(rep.signal) : ""],
        ["memory-cap kills", rep?.oom_kills ? e(rep.oom_kills) : ""],
        ["limits", e(`${job.limits.time_s} s, ${job.limits.memory_mb} MB, ${job.limits.cpus} CPU, ${job.limits.disk_mb} MB disk`)],
        ["approval", apprHtml],
      ]),
    );
    if (state === "queued") {
      const stuck = this.d.research.stuck(id, row.created_at, r);
      if (stuck) sec.unshift(`<p class="err">${e(stuck)}</p>`);
    }
    if (view?.state === "lost") sec.push(`<p class="err">${e(view.reason)}</p>`);

    sec.push(ui.heading("Commands"));
    sec.push(textBlock(job.commands.map((c, n) => `${n + 1}. ${c}`).join("\n"), "start"));
    if (rep) {
      sec.push(ui.table(["step", "exit code"], rep.steps.map((s) => [e(s.step), e(s.exit_code)]), { right: [0, 1] }, "no steps ran"));

      sec.push(ui.heading("Source"));
      sec.push(
        ui.kv([
          ["sha256", rep.source.sha256 ? `<code>${e(rep.source.sha256)}</code>` : "none"],
          ["published sha256", rep.source.published_sha256 ? `<code>${e(rep.source.published_sha256)}</code>` : ""],
          ["commit", rep.source.commit ? `<code>${e(rep.source.commit)}</code>` : ""],
          ["size", rep.source.bytes !== null ? e(mb(rep.source.bytes)) : ""],
        ]),
      );
      // From registry metadata: shown as text to copy, not a link.
      if (rep.source.url) sec.push(`<p class="meta">download URL</p>${textBlock(rep.source.url, "start")}`);

      const denied = rep.requests.filter((q) => !q.allowed).length;
      const dropped = rep.requests_dropped ? `, ${rep.requests_dropped} more not recorded` : "";
      sec.push(ui.heading("Outbound requests", e(`${rep.requests.length} recorded, ${denied} denied${dropped}`)));
      const reqTable = ui.table(
        ["host", "port", "address", "method", "", "reason", "out", "in"],
        rep.requests.map((q) => [`<code>${e(q.host)}</code>`, e(q.port), q.ip ? `<code>${e(q.ip)}</code>` : "", e(q.method), q.allowed ? "allowed" : `<span class="err">denied</span>`, q.reason ? e(q.reason) : "", e(q.bytes_out), e(q.bytes_in)]),
        { right: [1, 6, 7] },
        "none",
      );
      sec.push(rep.requests.length > 50 ? `<details><summary>show all ${rep.requests.length}</summary>${reqTable}</details>` : reqTable);

      if (rep.error) sec.push(ui.heading("Error"), textBlock(rep.error, "start"));
      sec.push(ui.heading("stdout", rep.output_truncated ? "cut by the worker: first and last 32 KB kept" : ""), textBlock(rep.stdout, "end"));
      sec.push(ui.heading("stderr"), textBlock(rep.stderr, "end"));

      sec.push(ui.heading("Artifacts", rep.artifacts_dropped ? e(`${rep.artifacts_dropped} dropped by the worker's caps`) : ""));
      sec.push(
        ui.table(
          ["file", "size", "sha256"],
          rep.artifacts.map((a) => [`<a href="${e(artifactHref(id, a.name))}" download>${e(a.name)}</a>`, e(mb(a.bytes)), `<code>${e(a.sha256)}</code>`]),
          { right: [1] },
          "none",
        ),
      );
    } else if (row.status) sec.push(ui.empty("The report and artifacts were deleted after 30 days; the fields above are what was recorded."));

    const toggle = !active ? "" : refresh ? `<a href="${e(jobHref(id))}?refresh=0">pause</a>` : `<a href="${e(jobHref(id))}">resume</a>`;
    return ui.page({
      title: `Research trial ${id} · Mormo`,
      h1: `Trial ${id}`,
      nav: this.d.frame.nav("ops", "research"),
      lede: `${e(formatTime(this.now(), tz))}${active ? (refresh ? ` · refreshes every ${RESEARCH_REFRESH_S}s` : " · paused") : ""}`,
      topRight: toggle,
      refresh: refresh ? RESEARCH_REFRESH_S : undefined,
      body: `<p class="meta"><a href="${e(RESEARCH_PATH)}">← research trials</a> · <code>${e(id)}</code></p>${sec.join("\n")}`,
    });
  }

  /** An artifact's path, only when the job's report lists it and it's a plain file inside its artifact dir. */
  artifactFile(id: string, name: string): { path: string; bytes: number } | undefined {
    let view;
    try {
      view = this.d.research.get(id);
    } catch {
      return undefined;
    }
    if (view.state !== "done" || !view.report.artifacts.some((a) => a.name === name)) return undefined;
    // The worker flattens names to one segment; checked again, since the report is the worker's file.
    if (!name || name === "." || name === ".." || /[/\\\0]/.test(name)) return undefined;
    const path = join(view.artifactDir, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile() || realpathSync(dirname(path)) !== realpathSync(view.artifactDir)) return undefined;
      return { path, bytes: st.size };
    } catch {
      return undefined;
    }
  }

  /**
   * Route for /ops/research on the tailnet pages server, behind the owner's app session. Register
   * it before /ops, whose route would take the path otherwise.
   */
  route(auth: Pick<AppAuth, "requireSession">) {
    const handler = auth.requireSession((req, res, url, headers) => {
      req.resume();
      const cancel = req.method === "POST" && /^\/ops\/research\/jobs\/([a-f0-9]{8})\/cancel$/.exec(url.pathname);
      if (cancel && this.d.jobs) {
        // The session cookie is SameSite=Lax; a request the browser says came from another site is refused too.
        if (!sameSite(req)) return void res.writeHead(403, headers).end("wrong origin\n");
        if (this.d.jobs.cancel(cancel[1]!)) this.d.cancelled?.(cancel[1]!);
        return void res.writeHead(303, { ...headers, Location: RESEARCH_PATH }).end();
      }
      if (req.method !== "GET") return void res.writeHead(405, { ...headers, Allow: "GET" }).end();
      const html = { ...headers, "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": (headers["Content-Security-Policy"] ?? "").replace("form-action 'none'", "form-action 'self'") };
      const rest = url.pathname.slice(RESEARCH_PATH.length);
      try {
        if (rest === "" || rest === "/") return void res.writeHead(200, html).end(this.listPage(url.searchParams));
        const job = /^\/([a-z0-9]{12})\/?$/.exec(rest);
        if (job) {
          const page = this.jobPage(job[1]!, url.searchParams);
          return void (page ? res.writeHead(200, html).end(page) : res.writeHead(404, headers).end("not found\n"));
        }
        const art = /^\/([a-z0-9]{12})\/artifacts\/([^/]+)$/.exec(rest);
        if (art) {
          let name: string;
          try {
            name = decodeURIComponent(art[2]!);
          } catch {
            return void res.writeHead(400, headers).end();
          }
          const f = this.artifactFile(art[1]!, name);
          if (!f) return void res.writeHead(404, headers).end("not found\n");
          res.writeHead(200, artifactHeaders(name, f.bytes));
          createReadStream(f.path)
            .on("error", (err) => {
              log.warn("research page: artifact read failed", { error: String(err) });
              res.destroy();
            })
            .pipe(res);
          return;
        }
        res.writeHead(404, headers).end("not found\n");
      } catch (err) {
        log.warn("research page: failed", { error: String(err) });
        if (res.headersSent) res.destroy();
        else res.writeHead(500, headers).end();
      }
    });
    return async (req: IncomingMessage, res: ServerResponse, url: URL, headers: Record<string, string>): Promise<boolean> => {
      // The prefix match would also take /ops/researchers; only this path and below are ours.
      if (url.pathname !== RESEARCH_PATH && !url.pathname.startsWith(`${RESEARCH_PATH}/`)) {
        req.resume();
        res.writeHead(404, headers).end("not found\n");
        return true;
      }
      await handler(req, res, url, headers);
      return true;
    };
  }

  /** For home and the ops page: each running job, then the runner's summary and the queue. */
  note(): string {
    const r = this.d.research.runner();
    const jobs = this.d.jobs?.lines() ?? [];
    return [...jobs, `${jobs.length ? "Trials: " : ""}${r.summary}${r.queued ? `; ${r.queued} queued` : ""}`.slice(0, 300)].join(" ");
  }
}

/**
 * Headers for an artifact: always a download, never rendered. octet-stream except a .pdf (so the
 * phone offers a viewer once it's saved); nosniff so nothing guesses HTML; a CSP sandbox in case
 * a browser opens it anyway, so it runs no script and has no origin.
 */
export function artifactHeaders(name: string, bytes: number): Record<string, string> {
  const ascii = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 150) || "artifact";
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return {
    "Content-Type": /\.pdf$/i.test(name) ? "application/pdf" : "application/octet-stream",
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`,
    "Content-Length": String(bytes),
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Robots-Tag": "noindex, nofollow",
  };
}

// ── Rendering helpers ─────────────────────────────────────────────────────────

const e = (v: unknown) => escapeHtml(String(v ?? ""));
const jobHref = (id: string) => `${RESEARCH_PATH}/${id}`;
const artifactHref = (id: string, name: string) => `${RESEARCH_PATH}/${id}/artifacts/${encodeURIComponent(name)}`;
const ago = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))}s` : dur(ms));
const duration = (ms: number) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : dur(ms));
const mb = (b: number) => (b < 1024 ** 2 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1024 ** 2).toFixed(1)} MB`);

function listHref(v: ListView, paused: boolean): string {
  const sp = new URLSearchParams();
  if (v.status) sp.set("status", v.status);
  if (v.q) sp.set("q", v.q);
  if (v.page > 1) sp.set("page", String(v.page));
  if (paused) sp.set("refresh", "0");
  const s = sp.toString();
  return s ? `${RESEARCH_PATH}?${s}` : RESEARCH_PATH;
}

/**
 * Untrusted text as escaped text in a <pre>, cut to TAIL_CHARS with the rest behind "show more"
 * (a <details>, so no script). `keep` says which end matters: an output's tail, a command's start.
 */
export function textBlock(s: string, keep: "start" | "end"): string {
  if (!s) return ui.empty("(empty)");
  if (s.length <= TAIL_CHARS) return `<pre>${e(s)}</pre>`;
  const part = keep === "end" ? `…${s.slice(-TAIL_CHARS)}` : `${s.slice(0, TAIL_CHARS)}…`;
  return `<pre>${e(part)}</pre><details><summary>show more (${s.length} characters)</summary><pre>${e(s)}</pre></details>`;
}
