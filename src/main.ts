import { loadConfig } from "./config.js";
import { openDb, audit, kvGet } from "./db.js";
import { log } from "./log.js";
import type { Channel } from "./channels/types.js";
import { SignalChannel } from "./channels/signal.js";
import { ConsoleChannel } from "./channels/console.js";
import { GmailAccount, GoogleCalendar, oauthClient } from "./integrations/google.js";
import { ImapAccount } from "./integrations/imap.js";
import { IcsCalendar, type CalendarSource } from "./integrations/calendar.js";
import type { MailAccount } from "./integrations/mail.js";
import { Pages } from "./pages.js";
import { Share } from "./share.js";
import { TOOLS } from "./tools/index.js";
import { Agent } from "./agent/agent.js";
import { parseReply } from "./agent/actions.js";
import { systemPrompt } from "./agent/prompt.js";
import { Scheduler } from "./proactive/scheduler.js";
import { formatLocal } from "./time.js";

const cfg = loadConfig();
if (process.argv.includes("--console")) cfg.channel.kind = "console";
if (!process.env.ANTHROPIC_API_KEY) log.warn("ANTHROPIC_API_KEY is not set; relying on other SDK credentials");

const db = openDb(cfg.home);
const started = Date.now();
let lastError: { at: number; where: string; message: string } | undefined;

// ── Integrations. A broken account is logged and skipped, not fatal. ─────────
const mail = new Map<string, MailAccount>();
const calendars = new Map<string, CalendarSource>();
for (const g of cfg.google) {
  try {
    const auth = oauthClient(cfg, g);
    if (g.mail) mail.set(g.name, new GmailAccount(g, auth));
    if (g.calendar) calendars.set(g.name, new GoogleCalendar(g, auth));
  } catch (e) {
    log.error("google account unavailable", { account: g.name, error: String(e) });
  }
}
for (const a of cfg.imap) {
  try {
    mail.set(a.name, new ImapAccount(cfg, a));
  } catch (e) {
    log.error("imap account unavailable", { account: a.name, error: String(e) });
  }
}
for (const c of cfg.ics) {
  try {
    calendars.set(c.name, new IcsCalendar(cfg, c));
  } catch (e) {
    log.error("ics calendar unavailable", { calendar: c.name, error: String(e) });
  }
}

const status = () => ({
  ok: !lastError || Date.now() - lastError.at > 30 * 60_000,
  started,
  channel: cfg.channel.kind,
  mail: [...mail.keys()],
  calendars: [...calendars.keys()],
  last_triage: Number(kvGet(db, "triage.last_run") ?? 0) || null,
  pending_reminders: (db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE status = 'pending'").get() as { n: number }).n,
  last_error: lastError ? { at: lastError.at, where: lastError.where } : null,
});

const pages = new Pages(cfg, status);
let share: Share | undefined;
if (cfg.share) {
  try {
    share = new Share(cfg.share, cfg, db);
  } catch (e) {
    log.error("share unavailable", { error: String(e) });
  }
}
const ctx = { cfg, db, mail, calendars, pages, share, now: () => Date.now() };
const agent = new Agent(ctx, systemPrompt(cfg, [...mail.values()], [...calendars.values()]), TOOLS);

// ── One lane for everything that touches the conversation. ───────────────────
let lane: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = lane.then(fn, fn);
  lane = run.catch(() => undefined);
  return run;
}

// ── Channel ──────────────────────────────────────────────────────────────────
let lastRejectNotice = 0;
const channel: Channel =
  cfg.channel.kind === "console"
    ? new ConsoleChannel()
    : new SignalChannel({
        rpcUrl: cfg.signal!.rpc_url,
        account: cfg.signal!.account,
        allowedNumbers: cfg.signal!.allowed_numbers,
        allowedUuids: cfg.signal!.allowed_uuids,
        onRejected: (info) => {
          audit(db, "inbound.rejected", info);
          log.warn("inbound: rejected", { reason: info.reason });
          if (info.reason === "sender not on allowlist" && Date.now() - lastRejectNotice > 3600_000) {
            lastRejectNotice = Date.now();
            void send("Heads up: someone other than you messaged Mormo's Signal number. I ignored it.");
          }
        },
      });

async function send(text: string): Promise<void> {
  try {
    await channel.send(text);
  } catch (e) {
    onError("send", e);
  }
}

function onError(where: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  lastError = { at: Date.now(), where, message };
  log.error(`${where}: ${message}`);
}

const HELP = `Commands: /status, /pending, /new (fresh conversation), /help. Everything else goes to Mormo.`;

async function handle(text: string): Promise<void> {
  // Approvals are matched in code, before the model sees anything.
  const reply = parseReply(text);
  if (reply) {
    const r = agent.actions.resolve(reply, Date.now());
    if ("error" in r) {
      // Plain "yes"/"no" with nothing pending is conversation, not an approval.
      if (reply.code || agent.actions.pending(Date.now()).length) return send(r.error);
    } else {
      const out = await serial(async () =>
        reply.verdict === "approve" ? agent.executeApproved(r.action.code) : agent.decline(r.action.code),
      );
      return send(out);
    }
  }

  switch (text.trim().toLowerCase()) {
    case "/help":
      return send(HELP);
    case "/new":
      agent.sessions.reset();
      return send("Starting a fresh conversation.");
    case "/status": {
      const s = status();
      return send(
        `Up since ${formatLocal(s.started, cfg.timezone)}\nMail: ${s.mail.join(", ") || "none"}\nCalendars: ${s.calendars.join(", ") || "none"}\n` +
          `Last triage: ${s.last_triage ? formatLocal(s.last_triage, cfg.timezone) : "never"}\nPending reminders: ${s.pending_reminders}` +
          (lastError ? `\nLast error: ${lastError.where} at ${formatLocal(lastError.at, cfg.timezone)}: ${lastError.message.slice(0, 200)}` : ""),
      );
    }
    case "/pending": {
      const p = agent.actions.pending(Date.now());
      return send(p.length ? p.map((a) => `${a.code}: ${a.summary.split("\n")[0]}`).join("\n") : "Nothing waiting for approval.");
    }
  }

  await channel.typing?.(true);
  try {
    const res = await serial(() => agent.ownerTurn(text));
    await send(res.reply);
    for (const n of res.notices) await send(n);
  } catch (e) {
    onError("turn", e);
    await send(`Something went wrong on my end: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
  } finally {
    await channel.typing?.(false);
  }
}

const scheduler = new Scheduler({ cfg, db, agent, mail: [...mail.values()], share, send, serial, onError });

await channel.start((msg) => {
  log.info("inbound", { channel: channel.name, ref: msg.ref, chars: msg.text.length });
  void handle(msg.text);
});
pages.start();
scheduler.start();
log.info("mormo: up", { channel: channel.name, mail: [...mail.keys()], calendars: [...calendars.keys()], model: cfg.model });

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info("mormo: shutting down");
    scheduler.stop();
    pages.stop();
    void channel.stop().finally(() => process.exit(0));
  });
}
