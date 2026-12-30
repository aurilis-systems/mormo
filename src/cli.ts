import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, chownSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { log, type Level, type LogLine } from "./log.js";
import { logTail, scrub, type Ops, type SafeLogLine } from "./ops.js";
import { brief, type PendingAction } from "./agent/actions.js";
import type { DB } from "./db.js"; import { forPlainChannel } from "./markdown.js"; // same line: docs cite this file's line numbers
import { formatTime } from "./time.js";

// The `mormo` command-line client's end in Mormo (cli/ is the client). One unix socket on
// the host, newline-delimited JSON, no TCP. Node can't read a unix peer's credentials
// (SO_PEERCRED), so who may connect is the kernel's decision: the socket is mode 0660 with the
// group `mormo-cli`, and connecting needs write permission on it. Start checks that and refuses
// to serve otherwise. A connection is the owner, like a message on Signal, and gets no more:
// chat goes through the same handler, so approvals still need their code, typed by the owner.
//
// Nothing secret crosses: approval codes are masked in everything sent (the code reaches the
// owner on their phone, never here), a bare "yes" from the CLI approves nothing, logs are the
// ops page's redacted tail, and the read commands return the ops page's views.
//
// Requests are {"cmd": "status" | "approvals" | "tasks" | "reminders"} (answered with one
// "result"), {"cmd": "logs", n, level, follow} ("log" lines, then "done" unless following),
// {"cmd": "chat"} (attach: "ready", then Mormo's messages as "message"), and {"cmd": "say", text},
// {"cmd": "approve", code, pick} or {"cmd": "deny", code} (attach, hand on, "done" once answered).
// Anything wrong is an "error".
//
// Times go out twice: the raw ms (or the log line's ISO string) for --json, and a `*_text`
// beside it in the owner's one format (formatTime), which is what the client prints. The zone
// and city live in config here, so the client never formats a time itself.

/** Lines longer than this are refused: a request is a command, not a file. */
const MAX_LINE = 64 * 1024;
/** What one chat message may carry. */
const MAX_TEXT = 8000;
const CODE = /^[ACDEFHJKMNPRTVWXY3479]{4}$/;
const PICK = /^(except|only)\s+\d+(?:[\s,]+\d+)*$/;
const LEVELS: Level[] = ["debug", "info", "warn", "error"];

export const MASK = "[code on your phone]";

/**
 * Text with every approval code taken out: the open ones wherever they appear, and anything in
 * the shapes Mormo writes a code in ("(code K7RA)", "yes K7RA"), open or not.
 */
export function maskCodes(text: string, open: string[], mask = MASK): string {
  let out = text.replace(/\(code [ACDEFHJKMNPRTVWXY3479]{4}\)/g, `(code ${mask})`).replace(/\b(yes|no) [ACDEFHJKMNPRTVWXY3479]{4}\b/g, `$1 ${mask}`);
  for (const c of new Set(open)) if (CODE.test(c)) out = out.replace(new RegExp(`\\b${c}\\b`, "gi"), mask);
  return out;
}

/** The numeric id of a group, from /etc/group. */
export function groupId(name: string, file = "/etc/group"): number | undefined {
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [n, , gid] = line.split(":");
    if (n === name && gid && /^\d+$/.test(gid)) return Number(gid);
  }
  return undefined;
}

type Section<T> = { ok: true; v: T } | { ok: false };
const val = <T>(s: Section<T> | undefined): T | undefined => (s?.ok ? s.v : undefined);

/** The latest check of each fleet target. */
export interface FleetRow {
  target: string;
  status: string;
  at: number;
}

/** The latest recorded check of each target (no live checks: status answers at once). */
export function latestFleet(db: DB): FleetRow[] {
  // SQLite returns the other columns from the row MAX() picked.
  return db.prepare("SELECT target, status, MAX(at) AS at FROM fleet_checks GROUP BY target ORDER BY target").all() as unknown as FleetRow[];
}

/** A time in the owner's format, or null without one. Task next_run uses a far-future sentinel for "not scheduled". */
const when = (at: number | null | undefined, tz: string) => (at && at < 8e15 ? formatTime(at, tz) : null);

/** `mormo status`: what the ops page's header and sections say, cut to a summary. */
export function statusView(snap: ReturnType<Ops["snapshot"]>, fleet: FleetRow[], tz: string) {
  const host = val(snap.host);
  const mode = val(snap.agent)?.mode;
  const edits = val(snap.edits) ?? [];
  const today = val(snap.spend)?.today;
  const count = (s: string) => fleet.filter((f) => f.status === s).length;
  return {
    now: snap.now,
    uptime_ms: host?.uptime ?? null,
    version: host?.version ?? null,
    mode: mode ? { mode: mode.mode, model: mode.model, until: mode.until, until_text: when(mode.until, tz) } : null,
    fleet: { up: count("up"), degraded: count("degraded"), down: count("down"), unknown: count("unknown"), not_up: fleet.filter((f) => f.status !== "up").map((f) => ({ target: f.target, status: f.status })) },
    builds: {
      running: edits.filter((e) => e.status === "building").map((e) => ({ id: e.id, title: e.title, stage: e.stage ?? null, elapsed_ms: e.elapsed ?? null })),
      recent: edits.filter((e) => e.status !== "building").slice(0, 5).map((e) => ({ id: e.id, title: e.title, status: e.status })),
    },
    pending_approvals: val(snap.approvals)?.pending.length ?? null,
    spend_today_usd: today ? Math.round(today.reduce((s, r) => s + r.usd, 0) * 100) / 100 : null,
  };
}

/** `mormo approvals`: batch, item, type, summary and expiry. Never the code. */
export function approvalsView(pending: PendingAction[], tz: string) {
  const size = new Map<number, number>();
  for (const a of pending) size.set(a.batch, (size.get(a.batch) ?? 0) + 1);
  const codes = pending.map((a) => a.code);
  return pending.map((a) => ({
    batch: a.batch,
    item: a.item,
    of: size.get(a.batch) ?? 1,
    type: a.tool,
    summary: maskCodes(scrub(brief(a, 200)), codes),
    expires_at: a.expires_at,
    expires_text: formatTime(a.expires_at, tz),
  }));
}

export interface CliDeps {
  socket: string;
  group: string;
  ops: Pick<Ops, "snapshot">;
  /** The owner's zone, for the times sent (cfg.timezone). */
  tz: string;
  /** The latest fleet check per target. */
  fleet: () => FleetRow[];
  pending: (now: number) => PendingAction[];
  logs: () => LogLine[];
  /**
   * An owner message from the CLI, into the same handler the chat channels use. Resolves once
   * it's answered; the answer itself comes back through `deliver`.
   */
  say: (text: string) => Promise<void>;
  /** Overridable for tests. */
  groupId?: (name: string) => number | undefined;
  now?: () => number;
  followMs?: number;
}

interface Client {
  sock: Socket;
  chat: boolean;
  busy: boolean;
}

export class CliServer {
  private server?: Server;
  private clients = new Set<Client>();

  constructor(private d: CliDeps) {}

  /**
   * Listen, then make the socket 0660 and the configured group, and check that it is. Any
   * failure closes it again and throws, so a socket with the wrong permissions is never served.
   */
  async start(): Promise<void> {
    const path = this.d.socket;
    const gid = (this.d.groupId ?? groupId)(this.d.group);
    if (gid === undefined) throw new Error(`group ${this.d.group} doesn't exist (see cli/README.md)`);
    try {
      // A leftover socket from the last run is removed; anything else at the path is left alone.
      if (!lstatSync(path).isSocket()) throw new Error(`${path} exists and isn't a socket`);
      rmSync(path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const server = createServer((sock) => this.accept(sock));
    // Created owner-only, so it's never reachable by anyone else before the chmod below.
    const umask = process.umask(0o177);
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, () => {
          server.off("error", reject);
          resolve();
        });
      });
    } finally {
      process.umask(umask);
    }
    try {
      try {
        chownSync(path, -1, gid);
      } catch (e) {
        throw new Error(`can't give ${path} to group ${this.d.group} (is Mormo's user in it?): ${(e as Error).message}`);
      }
      chmodSync(path, 0o660);
      const st = statSync(path);
      if ((st.mode & 0o777) !== 0o660 || st.gid !== gid) throw new Error(`${path} is mode ${(st.mode & 0o777).toString(8)} group ${st.gid}, not 660 ${gid}`);
    } catch (e) {
      server.close();
      rmSync(path, { force: true });
      throw e;
    }
    server.on("error", (e) => log.error("cli: socket error", { error: String(e) }));
    this.server = server;
    log.info("cli: listening", { service: "cli" });
  }

  async stop(): Promise<void> {
    for (const c of this.clients) c.sock.destroy();
    this.clients.clear();
    const s = this.server;
    this.server = undefined;
    if (s) await new Promise<void>((r) => s.close(() => r()));
  }

  /** True while a `mormo chat` (or a one-shot) is connected and listening for Mormo's messages. */
  attached(): boolean {
    return [...this.clients].some((c) => c.chat);
  }

  /** A message from Mormo to every attached chat, as Signal would get it (a terminal renders no markdown), codes masked. */
  deliver(text: string, files = 0): void {
    const open = this.d.pending((this.d.now ?? Date.now)()).map((a) => a.code);
    const note = files ? `\n[${files} file${files === 1 ? "" : "s"} sent to your phone]` : "";
    for (const c of this.clients) if (c.chat) this.write(c, { type: "message", text: maskCodes(forPlainChannel(text), open) + note });
  }

  private write(c: Client, msg: unknown): void {
    if (!c.sock.destroyed) c.sock.write(JSON.stringify(msg) + "\n");
  }

  private accept(sock: Socket): void {
    const c: Client = { sock, chat: false, busy: false };
    this.clients.add(c);
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim()) void this.request(c, line);
      }
      if (buf.length > MAX_LINE) {
        this.write(c, { type: "error", error: "request too long" });
        sock.destroy();
      }
    });
    sock.on("close", () => this.clients.delete(c));
    sock.on("error", () => this.clients.delete(c));
  }

  private async request(c: Client, line: string): Promise<void> {
    let req: Record<string, unknown>;
    try {
      req = JSON.parse(line) as Record<string, unknown>;
      if (!req || typeof req !== "object") throw new Error();
    } catch {
      return this.write(c, { type: "error", error: "not a JSON request" });
    }
    try {
      await this.run(c, req);
    } catch (e) {
      log.warn("cli: request failed", { tool: String(req.cmd).slice(0, 20), error: String(e) });
      this.write(c, { type: "error", error: "Mormo hit an error answering that; see `mormo logs`." });
    }
  }

  private async run(c: Client, req: Record<string, unknown>): Promise<void> {
    const now = (this.d.now ?? Date.now)();
    const str = (k: string) => (typeof req[k] === "string" ? (req[k] as string) : undefined);
    switch (req.cmd) {
      case "status":
        return this.write(c, { type: "result", data: statusView(this.d.ops.snapshot(), this.d.fleet(), this.d.tz) });
      case "approvals":
        return this.write(c, { type: "result", data: approvalsView(this.d.pending(now), this.d.tz) });
      case "tasks": {
        const t = this.d.ops.snapshot().tasks;
        if (!t.ok) return this.write(c, { type: "error", error: "tasks are unavailable right now" });
        return this.write(c, { type: "result", data: t.v.map((r) => ({ id: r.id, kind: r.kind, title: r.title, next_run: r.next_run, next_run_text: when(r.next_run, this.d.tz), last_run: r.last_run, last_run_text: when(r.last_run, this.d.tz), result: r.result })) });
      }
      case "reminders": {
        const r = this.d.ops.snapshot().reminders;
        if (!r.ok) return this.write(c, { type: "error", error: "reminders are unavailable right now" });
        return this.write(c, { type: "result", data: r.v.map((x) => ({ ...x, due_text: formatTime(x.due_at, this.d.tz) })) });
      }
      case "logs":
        return this.logs(c, req);
      case "chat":
        // Attach: from here this connection gets Mormo's messages as they're sent.
        c.chat = true;
        return this.write(c, { type: "ready" });
      case "say": {
        const text = str("text")?.trim();
        if (!text) return this.write(c, { type: "error", error: "nothing to send" });
        if (text.length > MAX_TEXT) return this.write(c, { type: "error", error: `messages are limited to ${MAX_TEXT} characters` });
        return this.say(c, text);
      }
      case "approve": {
        // The owner's code, passed on as the reply they'd type in chat. Checked here only for
        // shape; whether it's open, and for what, is decided by the same code as any reply.
        const code = str("code")?.toUpperCase() ?? "";
        const pick = str("pick")?.trim().toLowerCase() ?? "";
        if (!CODE.test(code)) return this.write(c, { type: "error", error: "that isn't an approval code: four letters and digits, from the message on your phone" });
        if (pick && !PICK.test(pick)) return this.write(c, { type: "error", error: 'use "except N…" or "only N…"' });
        return this.say(c, `yes ${code}${pick ? ` ${pick}` : ""}`);
      }
      case "deny": {
        const code = str("code")?.toUpperCase() ?? "";
        if (!CODE.test(code)) return this.write(c, { type: "error", error: "that isn't an approval code: four letters and digits, from the message on your phone" });
        return this.say(c, `no ${code}`);
      }
      default:
        return this.write(c, { type: "error", error: `unknown command ${JSON.stringify(String(req.cmd ?? "")).slice(0, 40)}` });
    }
  }

  /** One message at a time per connection; the reply arrives through deliver, then "done". */
  private async say(c: Client, text: string): Promise<void> {
    if (c.busy) return this.write(c, { type: "error", error: "still answering the last message" });
    c.chat = true;
    c.busy = true;
    try {
      await this.d.say(text);
    } finally {
      c.busy = false;
    }
    this.write(c, { type: "done" });
  }

  private logs(c: Client, req: Record<string, unknown>): void {
    const n = typeof req.n === "number" && Number.isInteger(req.n) ? Math.min(Math.max(req.n, 1), 500) : 50;
    const level = LEVELS.includes(req.level as Level) ? (req.level as Level) : "info";
    const lines = this.d.logs();
    const line = (l: SafeLogLine) => ({ ...l, t_text: formatTime(Date.parse(l.t), this.d.tz) });
    for (const l of logTail(lines, level, n)) this.write(c, { type: "log", line: line(l) });
    if (req.follow !== true) return this.write(c, { type: "done" });
    // The ring is newest last and drops its oldest; what's new is everything after the last line seen.
    let last = lines.at(-1);
    const timer = setInterval(() => {
      const now = this.d.logs();
      const i = last ? now.lastIndexOf(last) : -1;
      const fresh = i >= 0 ? now.slice(i + 1) : now;
      if (fresh.length) last = now.at(-1);
      for (const l of logTail(fresh, level, 500)) this.write(c, { type: "log", line: line(l) });
    }, this.d.followMs ?? 1000);
    c.sock.on("close", () => clearInterval(timer));
  }
}
