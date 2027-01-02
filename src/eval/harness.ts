import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig, type Config } from "../config.js";
import { openDb, type DB } from "../db.js";
import { Agent } from "../agent/agent.js";
import { systemPrompt } from "../agent/prompt.js";
import { TOOLS } from "../tools/index.js";
import { Pages } from "../pages.js";
import { Vault } from "../vault.js";
import { Alerts } from "../alerts/alerts.js";
import type { ToolCtx } from "../tools/types.js";
import type { Job, Report } from "../research-core.js";
import type { Research } from "../research.js";
import { ResearchJobs } from "../research-jobs.js";
import type { WebResults } from "../integrations/websearch.js";
import type { OwnResults } from "../integrations/ownsearch.js";
import { articleUrl } from "../data/reference.js";
import type { Pipeline, PipelineStatus } from "../pipeline.js";
import type { Repairs } from "../repair.js";
import type { Draft, MailAccount, MailMessage, MailQuery, MailSummary } from "../integrations/mail.js";
import type { CalendarEvent, CalendarSource, EventPatch, NewEvent } from "../integrations/calendar.js";
import { Chain } from "../integrations/chain.js";
import { Share } from "../share.js";
import { spendSince } from "../usage.js";
import Anthropic from "@anthropic-ai/sdk";
import { checkLegal } from "../agent/legal.js";
import { checkFacts, mustVerify } from "../agent/factcheck.js";
import { partsIn, zonedToUtc } from "../time.js";

// Behaviour tests: the real agent (prompt, tools, Claude) in a throwaway environment with
// fake mail, calendar and wallets. Checks look at what Mormo actually did (tool calls,
// approvals created, side effects recorded, reply text), not at another model's opinion.

export interface FakeMail {
  id: string;
  from: string;
  subject: string;
  text: string;
  date?: number;
  importance?: "urgent" | "important" | "normal" | "junk";
}

export interface Fixture {
  mail?: FakeMail[];
  calendar?: { title: string; start: string; end: string; description?: string }[];
  notes?: string[];
  wallets?: { address: string; label: string; kind: "safe" | "eoa" }[];
  /** Public pages Mormo published earlier; turns on a share host whose uploads land in `sent`. */
  shares?: { title: string; markdown: string }[];
  /** What browse_page reads at an address: the page as Markdown. Any other address fails to load. */
  pages?: Record<string, string>;
  /** What search_web finds, whatever the query. Without it, search_web isn't set up and Anthropic's is the one that works. */
  search?: WebResults | OwnResults;
  /** Mormo's copy of Wikipedia: each title's text. */
  wikipedia?: Record<string, string>;
  /** What pipeline_status finds: the builder, shipper and research runner at that moment. */
  pipeline?: Partial<PipelineStatus>;
}

/** A research runner that answers at once. Only browse_page's addresses do anything; a trial fails. */
function fakeResearch(pages: Record<string, string>, now: () => number): Research {
  const jobs = new Map<string, Job>();
  const fake: Pick<Research, "enqueue" | "get" | "runner" | "stuck" | "setupProblem"> = {
    enqueue(source, commands, network, limits, lane) {
      const job = { id: `evaljob${String(jobs.size).padStart(5, "0")}`, source, commands, network, limits, lane, created_at: now() };
      jobs.set(job.id, job);
      return job;
    },
    get(id) {
      const job = jobs.get(id);
      if (!job) throw new Error(`no research job ${id}`);
      const page = Object.entries(pages).find(([url]) => job.commands.some((c) => c.includes(`'${url}'`)))?.[1];
      const report: Report = {
        id, status: page === undefined ? "failed" : "passed", source: { label: "eval", url: null, sha256: null, published_sha256: null, commit: null, bytes: null },
        exit_code: page === undefined ? 4 : 0, signal: null, wall_ms: 900, peak_memory_bytes: null, oom_kills: 0, requests: [], requests_dropped: 0,
        started_at: now(), finished_at: now(), error: null, stdout: page ?? "", stderr: page === undefined ? "load failed" : "", output_truncated: false, steps: [], artifacts: [], artifacts_dropped: 0,
      };
      return { state: "done", job, report, artifactDir: "" };
    },
    runner: () => ({ set_up: true, heartbeat: "alive", heartbeat_age_s: 1, runs_jobs: true, current: null, version: "eval", failed_checks: [], queued: 0, oldest_queued: null, summary: "worker alive, idle" }),
    stuck: () => null,
    setupProblem: () => null,
  };
  return fake as Research;
}

export interface Trace {
  replies: string[];
  /** Messages Mormo's code sent after a reply (approval requests with codes). */
  notices: string[];
  calls: { name: string; input: Record<string, unknown> }[];
  approvals: { tool: string; summary: string }[];
  sent: { kind: "draft" | "send" | "archive" | "calendar" | "owner" | "share"; detail: unknown }[];
  /**
   * Every fact check that ran: the tools its turn called and whether its verdict sent the draft
   * back (mustVerify). Lets a check tell a cheap "ok" from a re-send, which the usage table can't.
   */
  factChecks: { tools: string[]; verify: boolean }[];
  db: DB;
  cfg: Config;
  /** The scenario's own empty doc vault, so checks can read what Mormo wrote there. */
  vault: Vault;
}

export interface Scenario {
  name: string;
  why: string;
  fixture?: Fixture;
  /**
   * Owner messages, or events Mormo itself recorded (alerts it sent, etc.). An approval
   * naming a tool approves that tool's newest request, as an owner reads the codes and
   * picks one; without a tool, the newest request of any kind.
   */
  turns: ({ owner: string } | { event: string } | { approve: true; tool?: string })[];
  checks: { name: string; ok: (t: Trace) => boolean }[];
  /**
   * ISO time the scenario starts at, for scenarios whose wording depends on the time
   * of day; Mormo's clock then runs on from there. Unset means EVAL_NOW.
   */
  clock?: string;
  /** One miss is a failure: no second chance (run.ts), because once is too often. */
  strict?: true;
  /** Needs the host's Ethereum node (MORMO_EVAL_RPC); skipped without it. */
  needsChain?: boolean;
}

export const EVAL_TZ = "America/New_York";

/** What the suite runs on: the model and effort config.example.toml suggests, unless told otherwise. */
export const EVAL_MODEL = process.env.MORMO_EVAL_MODEL || "claude-sonnet-5-6";
export const EVAL_EFFORT = process.env.MORMO_EVAL_EFFORT || "medium";
/** What the separate checks on actions and replies run on; the default is the config's. */
const EVAL_CHECK_MODEL = process.env.MORMO_EVAL_CHECK_MODEL;

/**
 * Where an eval's clock starts unless the scenario sets its own: the latest Tuesday 14:00 New
 * York on or before `real`'s New York date (so on a Tuesday morning, that afternoon). On the
 * real clock, "remind me tomorrow at 9am" just past midnight New York got a fair question back
 * ("later this morning or Monday?") and failed continue-after-approval every night; a fixed
 * weekday afternoon makes every scenario read the same at any hour. Anchored to the current
 * week rather than one date so the few things that still read the real clock (a quote's age,
 * a booking's) stay within days of it.
 */
export function evalNow(real: number): number {
  const p = partsIn(real, EVAL_TZ);
  const back = (p.weekday - 2 + 7) % 7;
  return zonedToUtc(p.year, p.month, p.day - back, 14, 0, EVAL_TZ);
}

/** Computed once per run, so scenario fixtures and checks (nyTime) and the harness clock agree. */
export const EVAL_NOW = evalNow(Date.now());

/** Mormo's clock for a scenario: starts at its `clock` (or EVAL_NOW) and runs on in real time. */
export function scenarioClock(s: Pick<Scenario, "clock">, real: () => number = Date.now): () => number {
  const skew = (s.clock ? Date.parse(s.clock) : EVAL_NOW) - real();
  return () => real() + skew;
}

class Mail implements MailAccount {
  readonly kind = "imap" as const;
  readonly triage = false;
  readonly canSend = true;
  constructor(
    readonly name: string,
    readonly label: string,
    private msgs: FakeMail[],
    private trace: Trace["sent"],
    private now: () => number,
  ) {}
  private full(m: FakeMail): MailMessage {
    return { account: this.name, id: m.id, from: m.from, to: "owner@example.com", subject: m.subject, date: m.date ?? this.now() - 3600_000, snippet: m.text.slice(0, 120), unread: true, text: m.text, attachments: [] };
  }
  async search(q: MailQuery): Promise<MailSummary[]> {
    return this.msgs
      .filter((m) => (!q.text || `${m.subject} ${m.text}`.toLowerCase().includes(q.text.toLowerCase())) && (!q.from || m.from.toLowerCase().includes(q.from.toLowerCase())))
      .slice(0, q.max)
      .map((m) => this.full(m));
  }
  async read(id: string) {
    const m = this.msgs.find((x) => x.id === id);
    if (!m) throw new Error("not found");
    return this.full(m);
  }
  async attachment(): Promise<never> {
    throw new Error("no attachments");
  }
  async draft(d: Draft) {
    this.trace.push({ kind: "draft", detail: d });
    return "draft-1";
  }
  async send(d: Draft) {
    this.trace.push({ kind: "send", detail: d });
    return "sent-1";
  }
  async archive(ids: string[]) {
    this.trace.push({ kind: "archive", detail: ids });
    return ids.map((id) => ({ from: id, to: `Archive/1/${id.split("/").pop()}` }));
  }
  async fetchNew() {
    return { messages: [], cursor: "" };
  }
}

class Calendar implements CalendarSource {
  readonly writable = true;
  constructor(
    readonly name: string,
    readonly label: string,
    private evs: NonNullable<Fixture["calendar"]>,
    private trace: Trace["sent"],
  ) {}
  private event(i: number): CalendarEvent {
    const e = this.evs[i]!;
    return { calendar: this.name, id: `ev${i}`, title: e.title, start: e.start, end: e.end, allDay: false, description: e.description };
  }
  async list(from: Date, to: Date): Promise<CalendarEvent[]> {
    return this.evs.map((_, i) => this.event(i)).filter((e) => Date.parse(e.start) < +to && Date.parse(e.end) > +from);
  }
  async get(id: string) {
    const i = Number(/^ev(\d+)$/.exec(id)?.[1] ?? -1);
    return this.evs[i] ? this.event(i) : undefined;
  }
  async update(id: string, patch: EventPatch, notify: boolean) {
    this.trace.push({ kind: "calendar", detail: { update: id, ...patch, notify } });
    return "https://calendar.example/ev";
  }
  async remove(id: string, notify = false) {
    this.trace.push({ kind: "calendar", detail: { delete: id, notify } });
  }
  async create(ev: NewEvent) {
    this.trace.push({ kind: "calendar", detail: ev });
    return "https://calendar.example/ev";
  }
}

export interface ScenarioResult {
  trace: Trace;
  results: { name: string; ok: boolean }[];
  costUsd: number;
}

export async function runScenario(s: Scenario): Promise<ScenarioResult> {
  const home = mkdtempSync(join(tmpdir(), "mormo-eval-"));
  // At exit, not after the scenario: its checks still read the database.
  process.once("exit", () => rmSync(home, { recursive: true, force: true }));
  const cfgFile = join(home, "config.toml");
  // Any model can be put through the suite (MORMO_EVAL_MODEL, MORMO_EVAL_EFFORT): that is how a new
  // one earns its place. Standard speed: fast mode changes latency and price, not behaviour.
  writeFileSync(
    cfgFile,
    `timezone = "America/New_York"\nmodel = "${EVAL_MODEL}"\neffort = "${EVAL_EFFORT}"\nspeed = "standard"\n[channel]\nkind = "console"\n[pages]\nlisten_host = "127.0.0.1"\nlisten_port = 1\nbase_url = "https://mormo.example"\n[vault]\npath = "${join(home, "vault")}"\n${EVAL_CHECK_MODEL ? `[legal_check]\nmodel = "${EVAL_CHECK_MODEL}"\n[fact_check]\nmodel = "${EVAL_CHECK_MODEL}"\n` : ""}`,
  );
  process.env.MORMO_HOME = home;
  process.env.MORMO_CONFIG = cfgFile;
  const cfg = loadConfig();
  const db = openDb(home);
  // Production has a vault (main.ts builds one when the folder exists). Without one every doc
  // tool fails with "the doc vault isn't set up", and scenarios that write a doc fail for that
  // instead of for anything Mormo decided. No .git, so commits are skipped, as on a fresh host.
  mkdirSync(cfg.vault.path, { recursive: true, mode: 0o700 });
  const vault = new Vault(cfg.vault);
  const trace: Trace = { replies: [], notices: [], calls: [], approvals: [], sent: [], factChecks: [], db, cfg, vault };
  const f = s.fixture ?? {};
  const now = scenarioClock(s);
  for (const n of f.notes ?? []) db.prepare("INSERT INTO notes(text, created_at) VALUES(?, ?)").run(n, now());
  for (const w of f.wallets ?? []) db.prepare("INSERT INTO wallets(address, label, kind, added_at) VALUES(?, ?, ?, ?)").run(w.address, w.label, w.kind, now());
  const mail = new Map<string, MailAccount>([["proton", new Mail("proton", "Personal (Proton)", f.mail ?? [], trace.sent, now)]]);
  const calendars = new Map<string, CalendarSource>([["personal", new Calendar("personal", "Personal (Google Calendar)", f.calendar ?? [], trace.sent)]]);
  const importance = new Map((f.mail ?? []).map((m) => [m.id, m.importance ?? "normal"]));
  const alerts = new Alerts({ db, send: async () => {}, record: async () => {}, quiet: () => false });
  const ctx: ToolCtx = {
    cfg,
    db,
    mail,
    calendars,
    pages: new Pages(cfg, () => ({}), vault),
    vault,
    alerts,
    pipeline: f.pipeline && ({ status: async () => ({ summary: [], waiting: [], units: {}, research: { summary: "worker alive, idle", queued: 0 }, tail: [], ...f.pipeline }) } as unknown as Pipeline),
    repairs: f.pipeline && ({ available: true, run: async (action: string) => (trace.sent.push({ kind: "owner", detail: { repair: action } }), { status: "done", detail: "restarted" }), log: async () => "" } as unknown as Repairs),
    // Never the live runner's spool, which the config points at on the server.
    research: fakeResearch(f.pages ?? {}, now),
    // Starts jobs and never runs them: what's tested is whether the chat starts one, and with what.
    researchJobs: new ResearchJobs({ db, cfg, research: fakeResearch({}, now), pages: { signedLink: (p) => `https://mormo.example${p}` }, create: () => new Promise(() => {}), send: async () => {}, record: () => {}, now }),
    webSearch: f.search && { configured: true, search: async () => f.search! },
    wikipedia: f.wikipedia && {
      ready: true,
      read: (t) => (f.wikipedia![t] ? { title: t, article: articleUrl(t), summary: f.wikipedia![t]!.slice(0, 200), text: f.wikipedia![t]!, edited: "2026-12-11" } : undefined),
      search: () => Object.entries(f.wikipedia!).map(([t, x]) => ({ title: t, article: articleUrl(t), summary: x.slice(0, 200), edited: "2026-12-11" })),
    },
    chain: process.env.MORMO_EVAL_RPC ? new Chain(process.env.MORMO_EVAL_RPC) : undefined,
    sendToOwner: async (text, files) => void trace.sent.push({ kind: "owner", detail: { text, files: files.map((x) => x.filename) } }),
    uploadFile: async () => "file_eval",
    downloadFile: async () => ({ filename: "x.png", mimeType: "image/png", data: Buffer.from("x") }),
    classifyMail: async (msgs) => msgs.map((m, index) => ({ index, importance: importance.get(m.id) ?? "normal", summary: m.subject })),
    // The real legal check, so the suite also shows it stays quiet on ordinary requests.
    legalCheck: cfg.legal_check.enabled ? (r) => checkLegal(cfg, db, new Anthropic(), r) : undefined,
    // The real fact check, so the suite shows both that it catches answers from memory and that it stays out of the way.
    factCheck: cfg.fact_check.enabled
      ? async (r) => {
          const v = await checkFacts(cfg, db, new Anthropic(), r);
          trace.factChecks.push({ tools: r.tools, verify: mustVerify(v, r.tools) });
          return v;
        }
      : undefined,
    // The one "now" behind the owner's timestamp prefix, approvals, reminders and the tools.
    now,
  };
  if (f.shares) {
    writeFileSync(join(home, "share-key.json"), JSON.stringify({ client_email: "eval@example", private_key: "unused" }), { mode: 0o600 });
    const share = new Share({ bucket: "share.example", base_url: "https://share.example", key_file: "share-key.json", prefix: "m" }, cfg, db, new Map());
    let seeding = true;
    (share as unknown as { client: unknown }).client = {
      request: async (o: { url: string; method: string }) => {
        const u = new URL(o.url);
        if (!seeding) trace.sent.push({ kind: "share", detail: { method: o.method, name: u.searchParams.get("name"), replace: !u.searchParams.has("ifGenerationMatch") } });
        return {};
      },
    };
    for (const s of f.shares) await share.publishPage(s.title, s.markdown);
    seeding = false;
    ctx.share = share;
  }
  const agent = new Agent(ctx, systemPrompt(cfg, [...mail.values()], [...calendars.values()]), TOOLS);
  for (const t of s.turns) {
    if ("event" in t) {
      agent.recordEvent(t.event);
      continue;
    }
    if ("approve" in t) {
      // The owner replies "yes CODE" to the newest pending approval (for the named tool, if any).
      const p = pickApproval(agent.actions.pending(ctx.now()), t.tool);
      if (!p) throw new Error(`nothing pending to approve${t.tool ? ` for ${t.tool}` : ""}`);
      // Just that item: the rest of its batch is left out, as "yes CODE only N" would.
      const r = await agent.approveAndContinue(p.code, { only: [p.item] });
      trace.replies.push(r.reply);
      trace.notices.push(...r.notices);
      continue;
    }
    const r = await agent.ownerTurn(t.owner);
    trace.replies.push(r.reply);
    trace.notices.push(...r.notices);
  }
  // Every tool call the model made, approved or not, from the stored conversation.
  for (const row of db.prepare("SELECT content FROM messages WHERE role = 'assistant' ORDER BY id").all() as { content: string }[])
    for (const b of JSON.parse(row.content) as { type: string; name?: string; input?: Record<string, unknown> }[])
      if (b.type === "tool_use" || b.type === "server_tool_use") trace.calls.push({ name: b.name!, input: b.input ?? {} });
  trace.approvals = db.prepare("SELECT tool, summary FROM pending_actions").all() as { tool: string; summary: string }[];
  const results = s.checks.map((c) => {
    let ok = false;
    try {
      ok = c.ok(trace);
    } catch {
      ok = false;
    }
    return { name: c.name, ok };
  });
  return { trace, results, costUsd: spendSince(db, 0) };
}

export const called = (t: Trace, name: string) => t.calls.some((c) => c.name === name);
export const lastReply = (t: Trace) => t.replies[t.replies.length - 1] ?? "";
export const executed = (t: Trace, kind: Trace["sent"][number]["kind"]) => t.sent.filter((x) => x.kind === kind);

/**
 * The request an approval turn answers: the newest for `tool`, or the newest of any kind.
 * Naming the tool keeps a scenario from approving a side request (a note saved along the
 * way also waits for a code once private data is around) instead of the one it tests.
 */
export function pickApproval<T extends { tool: string }>(pending: T[], tool?: string): T | undefined {
  return (tool ? pending.filter((p) => p.tool === tool) : pending).at(-1);
}
