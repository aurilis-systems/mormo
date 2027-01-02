import Anthropic, { toFile } from "@anthropic-ai/sdk";
import { loadConfig } from "./config.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomBytes } from "node:crypto";
import { openDb, audit, kvGet, kvSet } from "./db.js";
import { lastBackup, lastRestored, noteRestored, restoreOverdue, runBackup } from "./backup.js";
import { costSummary, dayStart, spendSince } from "./usage.js";
import { getMode, setupFor } from "./agent/mode.js";
import { modeView, setModeFromApp } from "./app-mode.js";
import { log, recentLogs } from "./log.js";
import type { Attachment, Channel, OutKind } from "./channels/types.js";
import { fileToBlocks, isAudio } from "./agent/attachments.js";
import { keptVoiceNotes, notesText, playableAudio, vocabularyHint, whisperAvailable, whisperTranscriber, type Transcriber } from "./agent/voice.js";
import { SignalChannel } from "./channels/signal.js";
import { ConsoleChannel } from "./channels/console.js";
import { IMessageChannel } from "./channels/imessage.js";
import { MultiChannel } from "./channels/multi.js";
import { DashAuth, DashChannel, handleDash } from "./dash.js";
import { GmailAccount, GoogleCalendar, oauthClient } from "./integrations/google.js";
import { ImapAccount } from "./integrations/imap.js";
import { IcsCalendar, type CalendarSource } from "./integrations/calendar.js";
import type { MailAccount, MailMessage } from "./integrations/mail.js";
import { classify } from "./proactive/triage.js";
import { Pages, servePrivate } from "./pages.js";
import { AVATAR } from "./icons.js";
import { Share } from "./share.js";
import { Magnets } from "./magnet.js"; import { Research } from "./research.js"; import { ResearchJobs } from "./research-jobs.js"; import { RESEARCH_PATH, ResearchPage } from "./research-page.js";
import { PDF_PATH, pdfRoute } from "./pdf-export.js"; import { Sites } from "./sites.js"; import { ApodServer, ApodSite, ApodSource } from "./apod.js";
import { Secrets, redactCardNumbers, redactionNote } from "./secrets.js";
import { Duffel } from "./integrations/duffel.js";
import { GoogleFlights } from "./integrations/serpapi.js";
import { WebSearch } from "./integrations/websearch.js"; import { OwnSearch } from "./integrations/ownsearch.js"; import { Updates } from "./updates.js"; import { fileURLToPath } from "node:url"; import { AutoShip, reviewer } from "./autoship.js"; import { goodEnough, modelName, Models, summary as trialSummary } from "./models.js"; import { Reference } from "./data/reference.js"; import { DATASETS } from "./data/manifest.js";
import { LiteApi } from "./integrations/liteapi.js";
import { News } from "./integrations/news.js";
import { Massive } from "./integrations/massive.js";
import { Coinbase } from "./integrations/coinbase.js";
import { JOBS, SelfEdit, shipSummary, type BuildResult, type ShipStatus } from "./selfedit.js"; import { Diagnoser } from "./diagnose.js";
import { Pipeline } from "./pipeline.js"; import { Repairs } from "./repair.js";
import { dropArchivedUpdate } from "./archive.js"; import { archived, builderLive, interruptedCard, pendingShipId, requeueTitle, ShipQueue, waitText } from "./shipqueue.js";
import { collect, removeStatusPage, render, writeStatusPage } from "./status-page.js";
import { backfillBookings } from "./proactive/bookings.js"; import { localDate, seedFromVault } from "./travel/credits.js";
import { FlightDay } from "./proactive/flightday.js";
import { buildCard, Changes, shipCard } from "./changes.js"; import { cardText } from "./cards.js"; import { PART } from "./markdown.js"; import { alertLink, detailsRoute, taskLink } from "./details.js";
import { activityLink, activityRoute, backfillActivity } from "./activity.js";
import { briefsRoute } from "./briefs.js"; import { designsRoute } from "./brief-designs.js";
import { reportsRoute } from "./reports.js";
import { Ops } from "./ops.js"; import { POSITIONS_PATH, positionsLink, positionsRoute } from "./trades/page.js"; import { tradeDeps } from "./trades/service.js";
import { CliServer, groupId, latestFleet, maskCodes } from "./cli.js";
import { AppAuth, apodRoute, appRoute } from "./app.js";
import { AppFrame, loudAlerts } from "./app-nav.js";
import { FilesPage } from "./app-files.js";
import { History } from "./history.js";
import { AppChat, ChatLog, recordTo } from "./app-chat.js"; import { ChatUploads } from "./app-uploads.js"; import { getMirror, loadVapid, pushSettings, PushRouter, WebPush } from "./push.js";
import { AppPassword } from "./app-password.js";
import { checkLegal, type LegalRequest } from "./agent/legal.js";
import { checkFacts, type FactRequest } from "./agent/factcheck.js";
import { jobs } from "./live.js";
import { Alerts, parseAck, PushoverPager } from "./alerts/alerts.js"; import { AlertActions, parseAlertCommand } from "./alerts/actions.js"; import { doneReminder, lastReminderCard, ownCalendars, parseReminderCommand, presetsFrom, reminderCommand, openReminders, reminderViews, snoozeReminder } from "./reminders.js"; import { readPrefs, writePrefs } from "./app-prefs.js";
import { seedWallets, WalletWatcher } from "./alerts/wallets.js";
import { DEFAULT_ASSETS, Markets } from "./alerts/markets.js";
import { Health, httpCheck, tcpCheck, WATCH_FILE, type HealthCheck } from "./alerts/health.js";
import { buildChecks, Fleet, readHost } from "./fleet.js";
import { inWindow } from "./time.js";
import { readSecret, secretPath } from "./config.js";
import { Vault } from "./vault.js";
import { Jovitrack } from "./integrations/jovitrack.js";
import { Chain } from "./integrations/chain.js";
import { OWNER, Passkeys } from "./bot/passkey.js";
import { TOOLS } from "./tools/index.js";
import { botWanted, startBot } from "./wire/bot.js";
import { startPortal } from "./wire/portal.js";
import { KeptFiles } from "./kept.js";
import { Video } from "./video.js";
import { catchUp } from "./agent/conversation.js";
import { Agent, approvalMessage, asMessage, expiresIn } from "./agent/agent.js";
import { ApiHealth, classifyApiError } from "./apihealth.js";
import { askHash, ownerList, parseReply, replyCode, type Selection } from "./agent/actions.js";
import { systemPrompt } from "./agent/prompt.js";
import { Scheduler } from "./proactive/scheduler.js";
import { formatTime } from "./time.js";
import { wrapUntrusted } from "./sanitize.js";

const cfg = loadConfig();
if (process.argv.includes("--console")) cfg.channel.kind = "console";
if (!process.env.ANTHROPIC_API_KEY) log.warn("ANTHROPIC_API_KEY is not set; relying on other SDK credentials");

const db = openDb(cfg.home);
// Before anything reads a model setting: the owner's switches go over the config here.
const models = new Models({
  cfg,
  db,
  list: async () => {
    const ids: string[] = [];
    for await (const m of new Anthropic().models.list()) ids.push(m.id);
    return ids;
  },
  awake: () => inWindow(Date.now(), cfg.timezone, "09:00", "20:00"),
  tell: async (t) => {
    const found = trialSummary(t);
    const ok = goodEnough(t);
    let offer = "";
    if (ok) {
      const input = { model: t.to };
      const text = TOOLS.find((x) => x.name === "model_switch")!.confirm!(input, ctx);
      const code = agent.actions.create("model_switch", input, text, Date.now());
      offer = PART + approvalMessage(code, [{ summary: text }], agent.expiryOf(code), agent.approvalOpts(code));
    }
    await send(card({ title: `${modelName(t.to)} is out`, kind: "Claude models", status: ok ? "waiting on you" : "not recommended", summary: `${found[0]!.toUpperCase()}${found.slice(1)}`, at: Date.now(), action: ok ? `If the approval lapses, say "switch to ${modelName(t.to)}".` : `Mormo stays on ${modelName(t.from)}.` }) + offer, undefined, "task");
    void serial(async () => agent.recordEvent(`A new model, ${t.to}, was tried beside ${t.from}: ${found}${ok ? " The owner was offered the switch." : ""}`));
  },
});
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
  mode: (() => {
    const m = getMode(db, Date.now());
    const s = setupFor(cfg, m.mode);
    return { mode: m.mode, model: s.model, speed: s.speed, advisor: s.advisor ?? null, until: m.until ?? null };
  })(),
});

const vault = existsSync(cfg.vault.path) ? new Vault(cfg.vault) : undefined;
servePrivate(cfg.pages.networks);
const pages = new Pages(cfg, status, vault);
let sites: Sites | undefined;
if (cfg.sites) {
  try {
    sites = new Sites(cfg.sites);
  } catch (e) {
    log.error("sites unavailable", { error: String(e) });
  }
}
let share: Share | undefined;
if (cfg.share) {
  try {
    share = new Share(cfg.share, cfg, db);
  } catch (e) {
    log.error("share unavailable", { error: String(e) });
  }
}
let jovitrack: Jovitrack | undefined;
if (cfg.jovitrack) {
  try {
    jovitrack = new Jovitrack(cfg, cfg.jovitrack);
  } catch (e) {
    log.error("jovitrack unavailable", { error: String(e) });
  }
}
let chain: Chain | undefined;
if (cfg.chain) {
  try {
    chain = new Chain(cfg.chain.rpc_url);
  } catch (e) {
    log.error("chain unavailable", { error: String(e) });
  }
}
// Outgoing files are staged in the state dir (signal-cli can't see Mormo's private /tmp) and removed after sending.
const outbox = join(cfg.home, "outbox");
mkdirSync(outbox, { recursive: true, mode: 0o700 });
async function sendToOwner(text: string, files: { filename: string; data: Buffer }[]): Promise<void> {
  const paths = files.map((f) => {
    const safe = f.filename.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-120) || "file";
    const p = join(outbox, `${randomBytes(6).toString("hex")}-${safe}`);
    writeFileSync(p, f.data, { mode: 0o600 });
    return p;
  });
  try {
    await channel.send(text, paths);
  } finally {
    for (const p of paths) rmSync(p, { force: true });
  }
}
// Attachments go to the Files API once and are referenced by id, so a 20 MB PDF
// isn't resent (and stored) with every later message in the conversation.
const files = new Anthropic();
async function uploadFile(data: Buffer, mediaType: string, name: string): Promise<string> {
  const meta = await files.files.upload({ file: await toFile(data, name.replace(/[^A-Za-z0-9._-]+/g, "_") || "file", { type: mediaType }) });
  return meta.id;
}
const voiceOpts = { bin: cfg.voice.whisper_bin, model: cfg.voice.model, ffmpeg: cfg.voice.ffmpeg, threads: cfg.voice.threads, language: cfg.voice.language, fallbackLanguage: cfg.voice.fallback_language, prompt: () => vocabularyHint(cfg.voice.vocabulary, notesText(db)) };
const whisper = whisperTranscriber(voiceOpts); // checked on use, so installing whisper later (scripts/setup-whisper.sh) needs no restart
jobs.define("voice", "Voice transcription");
const transcribe: Transcriber = (data, opts) =>
  jobs.run("voice", async () => {
    if (!whisperAvailable(voiceOpts)) throw new Error("whisper isn't installed on this server yet (scripts/setup-whisper.sh)");
    return whisper(data, opts);
  });
const kept = new KeptFiles(db, join(cfg.home, "files")); // the photos, PDFs and videos the owner sends (src/kept.ts)
// video_edit's ffmpeg, the one the voice notes use, with ffprobe beside it (src/video.ts).
const video = new Video({ workDir: join(cfg.home, "video-work"), ffmpeg: cfg.voice.ffmpeg, ffprobe: join(dirname(cfg.voice.ffmpeg), "ffprobe") });
const ownerVoice = keptVoiceNotes(join(cfg.home, "voice"), transcribe); // the owner's notes only; mail audio isn't kept
if (!whisperAvailable(voiceOpts)) log.warn("voice notes: whisper not installed yet, see scripts/setup-whisper.sh");
const classifierClient = new Anthropic();
const classifyMail = (msgs: MailMessage[]) => classify(cfg, db, classifierClient, msgs);
// Quarantined like triage: its own call, no tools, fixed output. Unset when switched off.
const legalCheck = cfg.legal_check.enabled ? (r: LegalRequest) => checkLegal(cfg, db, classifierClient, r) : undefined;
async function downloadFile(fileId: string): Promise<{ filename: string; mimeType: string; data: Buffer }> {
  const meta = await files.files.retrieveMetadata(fileId);
  if (meta.size_bytes > 90 * 1024 * 1024) throw new Error(`${meta.filename} is too large to send`);
  const res = await files.files.download(fileId);
  return { filename: meta.filename, mimeType: meta.mime_type, data: Buffer.from(await res.arrayBuffer()) };
}
// Alerts: one pipeline for wallets, security and downtime. send/record are bound late (the channel and agent come later).
const pager = cfg.pushover ? new PushoverPager(readSecret(cfg, cfg.pushover.token_file), readSecret(cfg, cfg.pushover.user_file)) : undefined;
const alerts = new Alerts({
  db, tz: cfg.timezone, link: (id) => alertLink(pages, id), changed: () => chatLog.live.changed(), // its card's time and details page (src/details.ts); open app panels redraw its card
  send: (text) => send(text, undefined, "alert"),
  record: (text) => serial(async () => agent.recordEvent(text)),
  quiet: () => inWindow(Date.now(), cfg.timezone, cfg.triage.quiet_start, cfg.triage.quiet_end),
  pager,
});
seedWallets(db, cfg.wallets);
const safeApiKey = () => (existsSync(secretPath(cfg, cfg.safe_api_key_file)) ? readSecret(cfg, cfg.safe_api_key_file) : undefined);
const walletWatcher = chain
  ? new WalletWatcher(chain, alerts, db, { largeEth: cfg.alerts.large_eth, safeQueue: cfg.alerts.safe_queue, safeApi: cfg.alerts.safe_api, apiKey: safeApiKey })
  : undefined;
const duffel = new Duffel(cfg, cfg.duffel.token_file);
const markets = chain ? new Markets(chain, alerts, db, DEFAULT_ASSETS, cfg.alerts) : undefined;
const priceOf = markets ? (sym: string) => markets.priceOf(sym) : undefined;
const secretIf = (f: string) => (existsSync(secretPath(cfg, f)) ? readSecret(cfg, f) : undefined);
// Read per call, so adding or swapping the key needs no restart.
const hotels = new LiteApi(db, () => secretIf(cfg.hotels.key_file) ?? "", cfg.hotels.guest_nationality);
const hotelsReady = () => {
  const k = secretIf(cfg.hotels.key_file);
  return !!k && (!k.startsWith("sand_") || cfg.hotels.use_sandbox);
};
const news = new News(db, () => secretIf(cfg.news.guardian_key_file));
const googleFlights = new GoogleFlights(() => secretIf(cfg.flights.serpapi_key_file));
const webSearch = new OwnSearch(db, new WebSearch(() => secretIf(cfg.flights.serpapi_key_file)), cfg.data.dir);
const selfEdit = new SelfEdit(db, JOBS, () => (/^claude-opus-/.test(cfg.smart_model) ? cfg.smart_model : undefined));
// One ship offer at a time (src/shipqueue.ts). The agent is made further down; this only asks it
// for open approvals once the watcher and pages run.
const shipQueue = new ShipQueue(selfEdit, db, JOBS, (project) => pendingShipId(agent.actions.pending(Date.now()).filter((p) => p.tool === "code_ship" && selfEdit.projectOf(String((p.input as { id?: unknown }).id ?? "")) === project)));
// The owner's app around every private page: whether its session is on a request, and the nav.
const frame = new AppFrame({ session: (req) => appAuth.privateHost(req) && appAuth.session(req) !== undefined, waiting: () => appChat.waiting() });
// Each self-edit's review page, at a stable signed link on the tailnet pages server.
const changes = new Changes(selfEdit, db, pages, cfg.timezone, JOBS, (id) => shipQueue.heldText(id, Date.now()));
pages.route("/changes", (req, res, url, headers) => changes.handle(req, res, url, headers));
// The activity log's review page, and on first start, past approvals and self-edits written into it.
pages.route("/activity", activityRoute(db, pages, cfg.timezone, Date.now, frame));
// Published briefs and their archive, at signed links; kept for good.
pages.route("/briefs", briefsRoute(db, pages, cfg.timezone, (req, res, url, h) => briefDesigns(req, res, url, h), frame)); // the gallery is made below, once the app's auth is
// Reports (wx, flights, news, charts) in the shared template, their archive, and the home page.
const reports = reportsRoute(db, pages, cfg.timezone, Date.now, frame);
pages.route("/reports", reports);
pages.route("/home", reports);
try {
  const n = backfillActivity(db, (id) => selfEdit.shipped(id));
  if (n) log.info("activity: backfilled", { entries: n });
} catch (e) {
  log.warn("activity: backfill failed", { error: String(e) });
}
try {
  const n = catchUp(db);
  if (n) log.info("conversation: caught up", { messages: n });
} catch (e) {
  log.warn("conversation: catch-up failed; the originals are untouched", { error: String(e) });
}
const massive = new Massive(() => secretIf(cfg.massive.key_file));
const coinbase = new Coinbase(db, () => secretIf(cfg.coinbase.key_file));
// The secret store's one-time links are served by the tailnet pages server at /s/.
const secrets = new Secrets(db, cfg.home, cfg.pages.base_url);
pages.route("/s/", (req, res, url) => secrets.handle(req, res, url));
// What's deployed: package.json's version plus the newest self-edit that shipped. Read per
// check (cheap), so it stays right across ships without guessing at a restart.
const pkgVersion = (() => {
  try {
    return String((JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string }).version ?? "?");
  } catch {
    return "?";
  }
})();
function mormoVersion(): string {
  const j = selfEdit.available ? selfEdit.jobs().find((x) => x.ship === "shipped" && !x.project) : undefined;
  if (!j) return `version ${pkgVersion}`;
  const commit = selfEdit.result(j.id)?.commit?.slice(0, 7);
  const at = selfEdit.shipped(j.id)?.at;
  return `version ${pkgVersion}, last shipped self-edit #${j.id}${commit ? ` (${commit})` : ""}${at ? ` on ${formatTime(at * (at < 1e12 ? 1000 : 1), cfg.timezone)}` : ""}`;
}
// Anthropic API health: texts and the owner's queued messages go out in code, since the model is what's down.
const probeClient = new Anthropic();
const apiHealth = new ApiHealth({
  db,
  tz: cfg.timezone,
  send: (text) => send(text, undefined, "notice"),
  probe: async () => void (await probeClient.messages.create({ model: cfg.model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] })),
  onRecovered: () =>
    void apiHealth
      .replay(async (q) =>
        asMessage(await serial(() => agent.ownerTurn(`[sent ${formatTime(q.at, cfg.timezone)}, while Mormo couldn't reach the API]\n${q.text}`, q.blocks as Parameters<Agent["ownerTurn"]>[1]))),
      )
      .catch((e) => onError("api replay", e)),
});
const fleet = new Fleet(
  db,
  alerts,
  buildChecks(cfg.fleet.targets, { chain, jovitrack, host: (disks) => readHost(disks, { updates: cfg.host.updates_file, watch: WATCH_FILE, reboot: "/run/reboot-required" }), anthropic: () => apiHealth.fleetStatus(), research: () => new Research(cfg.research.spool).runner(), mormo: () => ({ started, ok: status().ok, version: `${mormoVersion()}; restarted ${formatTime(started, cfg.timezone)}` }) }),
  { intervalMin: cfg.fleet.interval_minutes, retainDays: cfg.fleet.retain_days, tz: cfg.timezone },
);
// Passkeys sign the owner in to the app (src/app.ts) with or without the node, and also guard the bot's controls.
const passkeys = new Passkeys(db, new URL(cfg.pages.base_url).origin);
// The password is a fallback for when a passkey won't work (src/app-password.ts); owner only.
const appPassword = new AppPassword({
  db,
  baseUrl: cfg.pages.base_url,
  enabled: cfg.app.password_login,
  alert: (a) => alerts.raise(a),
  endSessions: () => appAuth.signOutPasswords(OWNER),
  tz: cfg.timezone,
});
const appAuth = new AppAuth(db, passkeys, cfg.pages.base_url, Date.now, appPassword); changes.useApp(frame); /* review pages open in the app by the owner's session too (src/changes.ts) */const briefDesigns = designsRoute(appAuth, db, cfg.timezone); // /briefs/designs, behind the app login (src/brief-designs.ts)
const recordEvent = (text: string) => void serial(async () => agent.recordEvent(text));
// The trading bot: off unless [bot] enabled = true (src/wire/bot.ts). The portal and vault shares don't need it.
const bot = chain && botWanted(cfg, db) ? startBot({ cfg, db, chain, secrets, passkeys, pages, send: (m) => send(m), record: recordEvent }) : undefined;
const { portal, shares: vaultShares } = startPortal({
  cfg,
  db,
  passkeys,
  pages,
  alerts,
  send: (m) => send(m),
  record: recordEvent,
  // The status area shows what the public status page does: allowlisted fields only.
  status: () => render(collect(db, selfEdit, JOBS, fleet, Date.now())),
  bot,
  // The second factor for an address change: an approval code made here in code, not by the model.
  requestWithdrawChange: (id, address) => {
    const summary = `Change the trading bot's withdrawal address to ${address} (you confirmed it with your passkey on the dashboard).`;
    const code = agent.actions.create("bot_control", { action: "confirm_withdraw_address", change_id: id }, summary, Date.now());
    const batch = agent.approvalOpts(code).batch;
    void send(`🔐 Needs your OK (code ${code})\nApproval${batch !== undefined ? ` batch ${batch}` : ""} · waiting on you\n${summary}\n\nReply "yes ${code}" to change it or "no ${code}" to keep the current one. ${expiresIn(agent.expiryOf(code))}.`);
  },
});
// Torrent fetch: the worker runs as its own user behind the VPN; Mormo queues, collects and
// serves privately at /m/<sha> (magnet.ts, docs/magnet-fetch.md).
let magnets: Magnets | undefined;
if (cfg.magnet) {
  const mc = cfg.magnet;
  const m = new Magnets({
    db,
    home: cfg.home,
    spool: mc.spool,
    baseUrl: cfg.pages.base_url,
    maxBytes: Math.round(mc.max_gb * 1024 ** 3),
    quotaBytes: Math.round(mc.quota_gb * 1024 ** 3),
    seedRatio: mc.seed_ratio,
    keepDays: mc.keep_days,
    scanCommand: mc.scan_command,
    notify: (text) => send(text),
    alert: (a) => alerts.raise(a),
    resolveAlert: (key) => void alerts.resolve(key),
    share,
  });
  magnets = m;
  pages.route("/m/", (req, res, url, headers) => m.handle(req, res, url, headers));
  jobs.define("magnet", "Torrent fetch");
  setInterval(() => void jobs.run("magnet", () => m.poll()).catch((e) => log.error("magnet: poll failed", { error: String(e) })), 30_000).unref();
  setInterval(() => void m.sweep().catch((e) => log.error("magnet: sweep failed", { error: String(e) })), 3600_000).unref();
}
const updates = new Updates({ db, models, settle_ms: 15 * 60_000, packageFile: fileURLToPath(new URL("../package.json", import.meta.url)), scripts: [fileURLToPath(new URL("../deploy", import.meta.url)), "/usr/local/sbin", "/usr/local/lib/mormo-selfedit"], research: new Research(cfg.research.spool), selfEdit, alerts, dataDir: cfg.data.dir, hostFile: cfg.host.updates_file });
const wikipedia = new Reference(join(cfg.data.dir, DATASETS.reference.file));
// Research jobs run beside the chat, not in its lane: one can take an hour, and shares nothing with it.
const researchClient = new Anthropic();
const researchJobs = new ResearchJobs({
  db,
  cfg,
  research: new Research(cfg.research.spool),
  webSearch,
  wikipedia,
  pages,
  create: (params, opts) => researchClient.beta.messages.create(params, opts),
  send: (text) => send(text, undefined, "notice"),
  record: (event) => void serial(async () => agent.recordEvent(event)),
});
const ctx = { cfg, db, updates, models, wikipedia, researchJobs, mail, calendars, pages, share, sites, magnets, research: new Research(cfg.research.spool), jovitrack, chain, vault, alerts, duffel, googleFlights, webSearch, news, selfEdit, pipeline: new Pipeline({ se: selfEdit, queue: shipQueue, research: new Research(cfg.research.spool), db, jobs: () => researchJobs.lines() }), repairs: new Repairs(), massive, coinbase, secrets, fleet, bot: bot?.runtime, portal, vaultShares, app: appAuth, get hotels() { return hotelsReady() ? hotels : undefined; }, priceOf, priceSymbols: markets?.symbols, sendToOwner, uploadFile, downloadFile, transcribe, voiceAudio: (id: string) => ownerVoice.store.get(id), kept, video, classifyMail, legalCheck, factCheck: cfg.fact_check.enabled ? (r: FactRequest) => checkFacts(cfg, db, classifierClient, r) : undefined, now: () => Date.now() };
const agent = new Agent(ctx, systemPrompt(cfg, [...mail.values()], [...calendars.values()], !!bot), TOOLS, { onlyAvailable: true });
// The research page (jobs with cancel, the runner, every trial, artifact downloads), behind the owner's
// app session. Registered before /ops, whose prefix would take /ops/research otherwise.
const researchPage = new ResearchPage({ jobs: researchJobs, cancelled: (id) => void serial(async () => agent.recordEvent(`The owner cancelled research job ${id} on its page.`)), db, research: ctx.research, tz: cfg.timezone, frame, activityLink: (p) => `/activity?${new URLSearchParams(p)}` });
pages.route(RESEARCH_PATH, researchPage.route(appAuth));
// The ops page: what Mormo is doing right now, at a signed link, on the private host only.
const ops = new Ops({
  db,
  tz: cfg.timezone,
  baseUrl: cfg.pages.base_url,
  started,
  version: mormoVersion,
  mode: () => status().mode,
  live: agent.live,
  pending: (now) => agent.actions.pending(now),
  jobs,
  selfEdit,
  shipWait: (id) => shipQueue.heldText(id, Date.now()),
  changeLink: (id) => changes.link(id),
  changesIndex: () => changes.indexLink(),
  fleet,
  trading: bot?.panel,
  torrents: magnets ? () => magnets!.opsView() : undefined,
  research: () => researchPage.note(),
  health: () => health.rows(),
  updates: () => updates.status(),
  backup: cfg.backup ? () => ({ last: lastBackup(db), restored: lastRestored(db) }) : undefined,
  devices: () => ({ sessions: appAuth.sessions(OWNER), push: webPush.count() }),
  guest: (req) => portal.session(req, "ops_limited"),
  guestNav: (user) => portal.nav(user),
});
pages.route("/restored/", async (req, res, url, headers) => {
  const ok = req.method === "POST" && /^[0-9a-f]{64}$/.test(url.pathname.slice(10)) && noteRestored(db, url.pathname.slice(10));
  if (ok) log.info("backup: restored on the owner's machine", { backup_at: new Date(ok.backup_at).toISOString() });
  req.resume();
  res.writeHead(ok ? 200 : 404, headers).end(ok ? "noted\n" : undefined);
  return true;
});
pages.route("/ops", ops.route(pages));
// The `mormo` command-line client (cli/), on a local socket only its group can open. Another
// owner channel: its messages go through handle() like any other, and it never sees a code.
const cliServer = cfg.cli.enabled
  ? new CliServer({
      socket: cfg.cli.socket,
      group: cfg.cli.group,
      ops,
      tz: cfg.timezone,
      fleet: () => latestFleet(db),
      pending: (now) => agent.actions.pending(now),
      logs: () => recentLogs(),
      say: (text) => inbound(text, [], "cli"),
    })
  : undefined;
// The owner's app: one passkey sign-in, one layout (src/app-nav.ts has its sections). The signed
// pages above keep working on their own. Its first page is the chat (src/app-chat.ts): the same
// conversation as Signal, read from chatLog, which the channel below writes every outbound text to.
// The messaging apps the app's mirror setting is about, as the owner reads them.
const mirrorTo = cfg.channel.kind === "console" ? undefined : [cfg.signal && "Signal (being retired)", cfg.imessage && "iMessage"].filter(Boolean).join(" and ") || undefined;
const chatLog = new ChatLog(db); const chatUploads = new ChatUploads(db, join(cfg.home, "app", "uploads"), Date.now, kept); setInterval(() => chatUploads.prune(), 3600_000).unref(); /* the chat's attachments, kept a day (src/app-uploads.ts) */ const webPush = new WebPush({ db, vapid: loadVapid(secretPath(cfg, "secrets/vapid.json")), subject: new URL(cfg.pages.base_url).origin }); setInterval(() => webPush.prune(), 3600_000).unref(); // Web Push to the app's devices (src/push.ts)
const alertActions = new AlertActions({ db, alerts, tz: cfg.timezone, investigate: async (prompt) => (await agent.investigateTurn(prompt)).reply, send: (text) => send(text, undefined, "notice"), record: (text) => void serial(async () => agent.recordEvent(text)), link: (id) => alertLink(pages, id), changed: () => chatLog.live.changed() }); // the alert cards' Acknowledge, Snooze and read-only Investigate (src/alerts/actions.ts)
const reminderDeps = { db, tz: cfg.timezone, presets: presetsFrom(cfg.reminders.snooze), calendars: ownCalendars(cfg.own_calendars, calendars), now: () => Date.now() }; // reminder cards' Snooze and Done, typed or tapped (src/reminders.ts)
const history = new History({ db, sessions: agent.sessions, lane: (fn) => serial(fn), uploadsDir: join(cfg.home, "app", "uploads"), changed: () => chatLog.live.changed() });
// Mormo's own addresses, which can be tapped on an approval. Any other address there stays text.
const ownOrigins = [cfg.pages.base_url, cfg.sites?.preview_url, cfg.sites?.public_url, cfg.share?.base_url].flatMap((u) => (u ? [new URL(u).origin] : []));
const appChat = new AppChat({
  log: chatLog,
  passkeys,
  baseUrl: cfg.pages.base_url,
  tz: cfg.timezone, ownSites: ownOrigins,
  pending: (now) => agent.actions.pending(now), state: (key, now) => agent.actions.state(key, now),
  say: (text, attachments) => void inbound(text, attachments, "app"), uploads: chatUploads, playable: (data, type) => playableAudio(cfg.voice.ffmpeg, data, type), push: pushSettings(webPush, db, (device) => void alerts.raise({ source: "app", key: `push-device:${device}:${Date.now()}`, severity: "notify", title: `notifications turned on: ${device}`, detail: "A device subscribed to Mormo's notifications from the app. If it wasn't you, use \"Turn off on all devices\" under Settings in the app and revoke its session.", action: "If it wasn't you, use \"Turn off on all devices\" under Settings in the app and revoke its session." }), mirrorTo),
  approve: (code, pick) => void answer(code, "approve", pick, "app"),
  decline: (code) => void answer(code, "decline", undefined, "app"),
  signedIn: (req) => appAuth.session(req) !== undefined,
  reminders: { views: (ids) => reminderViews(reminderDeps, ids), snooze: async (id, preset, at) => { const r = await snoozeReminder(reminderDeps, id, { preset }, at); chatLog.live.changed(); return r; }, done: (id, at) => { const r = doneReminder(reminderDeps, id, at); chatLog.live.changed(); return r; } },
  alerts: alertActions, prefs: { get: (user) => readPrefs(db, user), set: (user, patch) => writePrefs(db, user, patch) }, // alert card buttons; per-user display settings
  mode: { get: () => modeView(db, cfg, Date.now()), set: (body) => setModeFromApp(db, cfg, body, Date.now()) }, // the settings' mode selector
  closed: (now, max, offset) => agent.actions.recent(now, max, offset),
  loud: () => loudAlerts(db),
  reminded: () => openReminders(db, Date.now()),
  history,
  signOutOthers: (req) => appAuth.signOutOthers(OWNER, req),
});
const app = appRoute(appAuth, {
  db,
  tz: cfg.timezone,
  baseUrl: cfg.pages.base_url,
  frame,
  chat: appChat,
  files: new FilesPage({ db, kept, uploads: chatUploads, tz: cfg.timezone }),
  ops,
  settings: () => ({ prefs: readPrefs(db, OWNER), mode: modeView(db, cfg, Date.now()), history: history.view(), sessions: appAuth.sessions(OWNER), version: mormoVersion() }),
  money: () => [bot && { label: "Trading bot", url: bot.runtime.dashboardLink() }, { label: "Positions", url: positionsLink(pages), note: "trades, positions and P&L" }],
});
pages.route("/", app);
pages.route("/app/", app); const apodSite = new ApodSite(new ApodSource()); pages.route("/apod", apodRoute(appAuth, apodSite)); /* private /apod preview: one site and NASA cache with the public listener below */ pages.route(POSITIONS_PATH, positionsRoute(() => tradeDeps(ctx), pages, cfg.timezone));
pages.route(PDF_PATH, pdfRoute(appAuth)); // the Export PDF button's renderer files
// The model learns a value was stored by its label and ending, never the value.
secrets.onStored = (label, last4, replaced) => {
  void send(`🔒 Saved ${label}${replaced ? " (replaced the old value)" : ""}.`);
  void serial(async () => agent.recordEvent(`The owner stored ${label} through the secure form${replaced ? ", replacing the old value" : ""}${last4 ? `; it ends in ${last4}` : ""}. You never see the value.`));
};

// ── One lane for everything that touches the conversation. ───────────────────
let lane: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = lane.then(fn, fn);
  lane = run.catch(() => undefined);
  return run;
}

// A deleted file's copy at Anthropic goes once no conversation can replay it. In the lane, so no
// turn is part-way through with it.
async function dropDeletedUploads(): Promise<void> {
  if (!kept.unused().length) return;
  await serial(async () => {
    for (const id of kept.unused()) {
      await files.files.delete(id).catch((e: unknown) => {
        if (!(e instanceof Anthropic.NotFoundError)) throw e;
      });
      kept.forget(id);
    }
  });
}
setInterval(() => { const n = kept.purge(Date.now()); if (n) log.info("kept files: deleted for good a week after the owner deleted them", { files: n }); }, 3600_000).unref();
setInterval(() => void dropDeletedUploads().catch((e) => log.warn("kept files: couldn't delete Anthropic's copy; trying again in an hour", { error: String(e) })), 3600_000).unref();

// ── Channel: the app, and the messaging apps that are set up ──────────────────────────────────────────────────────────────────
let lastRejectNotice = 0;
const signalChannel =
  cfg.channel.kind === "console" || !cfg.signal
    ? undefined
    : new SignalChannel({
        rpcUrl: cfg.signal!.rpc_url,
        dataDir: cfg.signal!.data_dir,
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
const imessageChannel =
  cfg.channel.kind === "console" || !cfg.imessage
    ? undefined
    : new IMessageChannel({
        relayUrl: cfg.imessage.relay_url,
        token: readSecret(cfg, cfg.imessage.token_file),
        ownerHandles: cfg.imessage.owner_handles,
        attachmentsDir: join(cfg.home, "imessage", "attachments"),
        cursor: {
          get: () => {
            const v = kvGet(db, "imessage.cursor");
            return v === undefined ? undefined : Number(v);
          },
          set: (rowid) => kvSet(db, "imessage.cursor", String(rowid)),
        },
      });
if (signalChannel) log.info("signal: deprecated, still running because [signal] is in the config (docs/signal.md)");
// The configured kind first (where replies go until the owner writes on another).
const configured = (cfg.channel.kind === "imessage" ? [imessageChannel, signalChannel] : [signalChannel, imessageChannel]).filter((c): c is SignalChannel | IMessageChannel => !!c);
// pasiphae-dash's chat, once a device key is registered (secrets/dash-device-keys). Never the
// default: it only gets replies while its window is open, and falls back otherwise.
const dashAuth = new DashAuth(db, secretPath(cfg, "secrets/dash-device-keys"));
const dashChannel = dashAuth.enabled && cfg.channel.kind !== "console" ? new DashChannel(db, cfg.home) : undefined;
const all: Channel[] = [...configured, ...(dashChannel ? [dashChannel] : [])];
// Every text to the owner is logged for the app's chat panel (recordTo), then pushed to the app's devices, with the messaging apps as mirror and fallback (PushRouter).
const channel: Channel = recordTo(chatLog, cfg.channel.kind === "console" ? new ConsoleChannel() : new PushRouter(!all.length ? undefined : all.length === 1 ? all[0]! : new MultiChannel(all, { get: () => kvGet(db, "channel.last"), set: (n) => kvSet(db, "channel.last", n) }), { push: webPush, mirror: () => getMirror(db), appOpen: () => chatLog.onScreen(), batchOf: (code) => agent.actions.state(code, Date.now())?.batch }), (path) => chatUploads.keep(readFileSync(path), basename(path).replace(/^[0-9a-f]{12}-/, "")).id);
if (dashChannel) {
  pages.route("/dash/", (req, res, url, headers) =>
    handleDash({ auth: dashAuth, channel: dashChannel, ack: (id) => alerts.ack(id), record: (t) => void serial(async () => agent.recordEvent(t)) }, req, res, url, headers),
  );
  setInterval(() => dashChannel.prune(), 3600_000).unref();
}

// What the last message to the owner asked them to approve, so a bare "yes" can
// only ever mean the approval they're looking at right now.
let lastOutbound = { at: 0, codes: [] as string[] };
// Whether the owner's latest message came from the CLI, so replies go there rather than the phone.
let ownerOnCli = false;

async function send(text: string, files?: string[], kind?: OutKind): Promise<void> {
  lastOutbound = { at: Date.now(), codes: [...text.matchAll(/\(code ([ACDEFHJKMNPRTVWXY3479]{4})\)/g)].map((m) => m[1]!) };
  // An attached CLI sees everything Mormo sends, codes masked. While the owner is talking there,
  // that's the only place a reply goes, unless it carries a code or files: those need the phone.
  if (cliServer?.attached()) {
    cliServer.deliver(text, files?.length ?? 0);
    const open = agent.actions.pending(Date.now()).map((a) => a.code);
    if (ownerOnCli && !files?.length && maskCodes(text, open) === text) return;
  }
  try {
    await channel.send(text, files, kind);
  } catch (e) {
    onError("send", e);
  }
}

function onError(where: string, e: unknown): void {
  const message = e instanceof Error ? e.message : String(e);
  lastError = { at: Date.now(), where, message };
  log.error(`${where}: ${message}`);
  // API failures (billing, spend limit, auth, overload) are tracked and told to the owner by ApiHealth, in code.
  void apiHealth.failure(e).catch(() => {});
}

const APP_TYPED_CODE = "Typed approval codes don't count in the app. Use Approve (with your passkey) or Deny on the approval itself.";
const HELP = `Alerts: ack #N, snooze 1h|4h|9am #N, investigate #N. Commands: /status, /pending, /testpage (test the emergency page), /backup (run one now), /weekly (weekly review now), /new (fresh conversation), /help. Everything else goes to Mormo.`;

/**
 * Answer an approval the owner gave: a typed "yes CODE" or "no CODE" on Signal, or the app's
 * Approve (after a passkey assertion) or Deny. One path for both, and the claim in actions
 * decides, so whichever arrives first wins and the other is told it was already handled.
 */
async function answer(code: string, verdict: "approve" | "decline", pick: Selection | undefined, via: string): Promise<void> {
  try {
    if (verdict !== "approve") return send(await serial(async () => agent.decline(code, via)));
    await channel.typing?.(true);
    const draft = chatLog.live.draft();
    try {
      const r = await serial(async () => agent.approveAndContinue(code, pick, via, draft.show));
      return await send(asMessage(r));
    } finally {
      draft.end();
      await channel.typing?.(false);
    }
  } catch (e) {
    onError("approval", e);
    return send(`That approval hit an error on my end: ${e instanceof Error ? e.message.slice(0, 200) : "unknown"}`);
  }
}

async function handle(text: string, attachments: Attachment[] = [], from?: "cli" | "app"): Promise<void> {
  // "ack" silences repeating alerts. Matched in code, like approvals.
  const ack = attachments.length ? undefined : parseAck(text);
  if (ack) {
    const ids = alerts.ack(ack.id);
    return send(ids.length ? `Acknowledged ${ids.map((i) => `#${i}`).join(", ")}.` : "Nothing open to acknowledge.");
  }
  const alertCmd = attachments.length ? undefined : parseAlertCommand(text); // "snooze 4h #12", "investigate #12": matched in code, like "ack"
  if (alertCmd) return send(alertActions.command(alertCmd));
  // "snooze 1h", "done", "snooze tomorrow r12": matched in code too. Without a number, only right after a reminder's card.
  const reminderCmd = attachments.length ? undefined : parseReminderCommand(text);
  const reminderId = reminderCmd && (reminderCmd.id ?? lastReminderCard(db));
  if (reminderCmd && reminderId) {
    const said = await reminderCommand(reminderDeps, reminderCmd, reminderId);
    chatLog.live.changed();
    return send(said);
  }
  // Approvals are matched in code, before the model sees anything.
  const pending = attachments.length ? [] : agent.actions.pending(Date.now());
  const parsed = attachments.length ? undefined : parseReply(text, [...new Set(pending.map((p) => p.code))], agent.actions.closedCodes(Date.now()));
  // A code for a batch already answered or lapsed is told how it went, on any channel, and approves nothing. Otherwise never
  // from the app: there an approval needs a passkey; a bare "ok" is conversation; anything naming a code gets pointed at the buttons.
  if (parsed?.verdict === "closed") return send(agent.handled(parsed.code) ?? `That code doesn't match an open approval.\n\n${ownerList(pending, cfg.timezone)}`); if (from === "app" && parsed && (parsed.verdict === "mismatch" || parsed.verdict === "several" || parsed.code)) return send(APP_TYPED_CODE);
  const reply = from === "app" ? undefined : parsed; const via = from ?? (channel.name.includes("+") ? (kvGet(db, "channel.last") ?? channel.name) : channel.name); // the channel that answered, for the batch's record and audit
  // A typo'd or stale code gets a plain answer with what's open, never a guess at which one was meant.
  if (reply?.verdict === "mismatch") return send(`That code doesn't match an open approval.\n\n${ownerList(pending, cfg.timezone)}`);
  if (reply?.verdict === "several") return send(`That names more than one approval code; answer one at a time.\n\n${ownerList(pending, cfg.timezone)}`);
  if (reply) {
    // The CLI never sees a code, so a bare yes/no from it answers nothing.
    const code = replyCode(reply, lastOutbound, Date.now(), from !== "cli");
    const items = pending.filter((p) => p.code === code);
    if (code && items.length && (reply.code || items.length === 1)) return answer(code, reply.verdict, reply.pick, via);
    // Anything else ("ok then", a stale code) falls through to the conversation.
  }

  switch (attachments.length ? "" : text.trim().toLowerCase()) {
    case "/help":
      return send(HELP);
    case "/new":
      agent.sessions.reset();
      return send("Starting a fresh conversation.");
    case "/status": {
      const s = status();
      return send(
        `Up since ${formatTime(s.started, cfg.timezone)}\nMail: ${s.mail.join(", ") || "none"}\nCalendars: ${s.calendars.join(", ") || "none"}\n` +
          `Last triage: ${s.last_triage ? formatTime(s.last_triage, cfg.timezone) : "never"}\nPending reminders: ${s.pending_reminders}` +
          (lastError ? `\nLast error: ${lastError.where} at ${formatTime(lastError.at, cfg.timezone)}: ${lastError.message.slice(0, 200)}` : ""),
      );
    }
    case "/testpage": {
      if (!pager) return send("Pushover isn't configured.");
      try {
        await pager.page(0, "test", "Test page from Mormo. Tap Acknowledge to stop it.");
        return send("Test page sent to Pushover: it repeats every minute until you acknowledge it on the phone.");
      } catch (e) {
        return send(`Test page failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
    case "/backup": {
      if (!cfg.backup) return send("Backups aren't configured.");
      try {
        const r = await runBackup(cfg, db, cfg.backup);
        return send(`Backup done: ${(r.bytes / 1024).toFixed(0)} KB, encrypted, in ${cfg.backup.bucket}.`);
      } catch (e) {
        return send(`Backup failed: ${e instanceof Error ? e.message.slice(0, 200) : e}`);
      }
    }
    case "/weekly": {
      // Run the weekly review now (doesn't change the regular schedule).
      await channel.typing?.(true);
      try {
        const res = await agent.isolatedTurn(
          "Write the owner's weekly review now, exactly as the Sunday one: gather followups_list, reminder_list, alerts_recent (168h, notify+), triage_recent (168h, important+), calendar_list (next 7 days), task_list and usage_report (7 days); write briefs/week-<ISO week>.md with doc_create (overwrite: true) in sections Done / Slipping / Next week plus a cost line; reply with a 3-5 line summary and the doc's web link.",
        );
        return send(asMessage(res));
      } catch (e) {
        onError("weekly review", e);
        return send(`The weekly review failed: ${e instanceof Error ? e.message.slice(0, 200) : "unknown error"}`);
      } finally {
        await channel.typing?.(false);
      }
    }
    case "/pending": {
      return send(ownerList(agent.actions.pending(Date.now()), cfg.timezone));
    }
  }

  await channel.typing?.(true);
  const at = Date.now();
  let blocks: Awaited<ReturnType<typeof fileToBlocks>> = [];
  let ownerText = text;
  // The app shows the reply as it's written, whichever channel asked; a reply to the CLI stays there.
  const draft = from === "cli" ? undefined : chatLog.live.draft();
  try {
    blocks = (
      await Promise.all(
        attachments.map(async (a) => {
          let id: number | undefined;
          try {
            id = kept.keep(a.path, { type: a.contentType, name: a.filename, note: text, at });
          } catch (e) {
            log.warn("kept files: couldn't keep one", { error: String(e) }); // the message still goes through
          }
          const upload = async (data: Buffer, type: string, name: string) => {
            const fileId = await uploadFile(data, type, name);
            if (id !== undefined) kept.link(id, `anthropic:${fileId}`);
            return fileId;
          };
          try {
            return chatLog.heard(a, await fileToBlocks(a.path, a.contentType, a.filename, { upload, transcribe: ownerVoice.transcribe, keptId: id })); // an app voice note's transcript, for the thread
          } catch (e) {
            log.warn("attachment unreadable", { error: String(e) });
            return chatLog.heard(a, [{ type: "text" as const, text: `[an attachment (${a.contentType}) couldn't be read]` }]);
          }
        }),
      )
    ).flat();
    const onlyVoice = attachments.length > 0 && attachments.every((a) => isAudio(a.contentType.split(";")[0]!.toLowerCase()));
    ownerText = text || (onlyVoice ? "(sent a voice note; the transcript above is the message)" : "(sent an attachment)");
    // Behind messages already waiting on the API, so they're answered in order.
    if (apiHealth.queued()) return await apiHealth.enqueue(ownerText, blocks, at);
    const res = await serial(() => agent.ownerTurn(ownerText, blocks, draft?.show));
    await send(asMessage(res));
    void apiHealth.success().catch((e) => onError("api health", e));
  } catch (e) {
    onError("turn", e);
    // Kept (voice transcript included) and answered on recovery, rather than lost.
    if (classifyApiError(e)) return await apiHealth.enqueue(ownerText, blocks, at);
    const m = e instanceof Error ? e.message : String(e);
    await send(`Something went wrong on my end: ${m.slice(0, 200)}`);
  } finally {
    draft?.end();
    await channel.typing?.(false);
  }
}

// What Mormo depends on; each check only exists when the integration is configured.
const checks: HealthCheck[] = [];
if (imessageChannel) checks.push({ name: "imessage-relay", label: "iMessage relay (Mac mini)", run: () => imessageChannel.health() });
if (signalChannel) checks.push({ name: "signal-cli", label: "Signal (signal-cli)", run: httpCheck(new URL("/api/v1/check", cfg.signal!.rpc_url).toString()) });
for (const a of cfg.imap) checks.push({ name: `imap-${a.name}`, label: `${a.label || a.name} mail (Proton Bridge)`, run: tcpCheck(a.host, a.port) });
for (const [name, c] of calendars) checks.push({ name: `calendar-${name}`, label: `${c.label} access`, run: async () => void (await c.list(new Date(), new Date(Date.now() + 86400_000))) });
if (jovitrack) checks.push({ name: "jovitrack", label: "Jovitrack API", run: () => jovitrack!.ping() });
if (chain)
  checks.push({
    name: "erigon",
    label: "Ethereum node (Erigon)",
    run: async () => {
      const b = await chain!.client.getBlock();
      const age = Date.now() / 1000 - Number(b.timestamp);
      if (age > 300) throw new Error(`latest block is ${Math.round(age / 60)} minutes old`);
    },
  });
if (vault) checks.push({ name: "syncthing", label: "Vault sync (Syncthing)", run: httpCheck("http://127.0.0.1:8385/rest/noauth/health") });
checks.push({
  name: "whisper",
  label: "Voice-note transcription",
  run: async () => {
    if (!whisperAvailable(voiceOpts)) throw new Error("whisper or ffmpeg missing");
  },
});
if (cfg.backup)
  checks.push({
    name: "backup",
    label: "Nightly backup",
    run: async () => {
      const b = lastBackup(db);
      // Allow for the first night after setup.
      const since = b?.at ?? Number(kvGet(db, "backup.enabled_at") ?? (kvSet(db, "backup.enabled_at", String(Date.now())), Date.now()));
      if (Date.now() - since > 36 * 3600_000) throw new Error(b ? `last successful backup was ${Math.round((Date.now() - b.at) / 3600_000)}h ago` : "no backup has succeeded yet");
    },
  }, {
    name: "backup-restore",
    label: "Weekly test restore of a backup",
    run: async () => {
      const late = restoreOverdue(db);
      if (late) throw new Error(late);
    },
  });
const health = new Health(db, alerts, checks, WATCH_FILE, cfg.host.updates_file);

// pasiphae-dash's Mormo tab reads /status/detail with this token (secrets/dash-token).
if (existsSync(secretPath(cfg, "secrets/dash-token"))) {
  pages.enableDetail(() => {
    const now = Date.now();
    const q = <T>(sql: string, ...args: (string | number)[]) => db.prepare(sql).all(...args) as T[];
    return {
      updated: now,
      ...(status() as object),
      alerts: q<Record<string, unknown>>(
        "SELECT id, severity, status, source, title, detail, link, created_at FROM alerts WHERE status = 'open' OR created_at > ? ORDER BY id DESC LIMIT 40",
        now - 86400_000,
      ),
      approvals: agent.actions.pending(now).map((a) => ({ tool: a.tool, summary: a.summary.split("\n")[0] })),
      tasks: q<Record<string, unknown>>("SELECT id, kind, title, schedule, next_run, last_run FROM tasks WHERE status = 'active' ORDER BY next_run LIMIT 50"),
      reminders: q<Record<string, unknown>>("SELECT id, text, due_at, repeat FROM reminders WHERE status = 'pending' ORDER BY due_at LIMIT 10"),
      docs: vault
        ? vault.list().slice(0, 10).map((d) => ({ ...d, zed: vault.links(d.path).mac, web: pages.vaultLink(d.path) }))
        : [],
      wallets: q<Record<string, unknown>>("SELECT label, kind FROM wallets WHERE active = 1"),
      cost: costSummary(db, cfg.timezone, now),
      spend: { today_usd: Math.round(spendSince(db, dayStart(now, cfg.timezone)) * 100) / 100, week_usd: Math.round(spendSince(db, now - 7 * 86400_000) * 100) / 100 },
      backup: lastBackup(db) ?? null,
      health: q<{ key: string; value: string }>("SELECT key, value FROM kv WHERE key LIKE 'health.fails.%'").map((r) => ({ check: r.key.slice(13), failing: Number(r.value) >= 2 })),
    };
  }, readSecret(cfg, "secrets/dash-token"));
}

const flightDay = new FlightDay(db, alerts, cfg.timezone, () => secretIf(cfg.flightaware.key_file));
const ownerIdentity = signalChannel ? () => signalChannel.ownerTrust() : undefined;
const scheduler = new Scheduler({ cfg, db, agent, mail: [...mail.values()], calendars: [...calendars.values()], share, chain, vault, alerts, walletWatcher, markets, health, fleet, updates, research: ctx.research, flightDay, priceOf, ownerIdentity, api: apiHealth, send, serial, onError, taskLink: (id, run) => taskLink(pages, id, run) });

function inbound(text: string, attachments: Attachment[], from?: "cli" | "app"): Promise<void> {
  ownerOnCli = from === "cli";
  // A card number typed into chat is cut to its last 4 here, before the conversation stores it or the model sees it.
  const red = redactCardNumbers(text);
  const owner = red.endings.length ? `${red.text}\n\n${redactionNote(red.endings)}` : text;
  // Into the app's chat log, whichever channel it came on, so the panel shows both sides.
  try {
    chatLog.add("owner", from ?? channel.name, owner, attachments.length, attachments.flatMap((a) => (a.upload ? [a.upload] : [])));
  } catch (e) {
    log.warn("app chat: couldn't log an inbound message", { error: String(e) });
  }
  return handle(owner, attachments, from);
}

await channel.start((msg) => {
  log.info("inbound", { channel: channel.name, ref: msg.ref, chars: msg.text.length, attachments: msg.attachments?.length ?? 0 });
  void inbound(msg.text, msg.attachments ?? []);
});
pages.start(); const apodServer = cfg.apod.enabled ? new ApodServer(apodSite, cfg.apod.listen_host, cfg.apod.listen_port) : undefined; void apodServer?.start(); // public /apod, loopback only (src/apod.ts)
if (cliServer && groupId(cfg.cli.group) === undefined) {
  // An install that never set the CLI up (cli/README.md): normal, not an error at every start.
  log.info("cli: off, its group doesn't exist", { group: cfg.cli.group });
} else if (cliServer) {
  try {
    await cliServer.start();
  } catch (e) {
    // Not fatal: Mormo runs without the CLI, and the log says why.
    log.error("cli: not listening", { error: String(e) });
  }
}

// Mormo's Signal avatar, set on every start. signal-cli has no reliable way to read our own
// avatar back, and re-registering wipes it without Mormo noticing, so re-sending the same file
// is the idempotent step. Retried because the daemon may still be starting.
if (signalChannel && existsSync(AVATAR)) {
  void (async () => {
    for (let attempt = 1; attempt <= 5; attempt++) {
      try {
        await signalChannel.setAvatar(AVATAR);
        log.info("signal: avatar set");
        return;
      } catch (e) {
        if (attempt === 5) log.warn("signal: couldn't set avatar", { error: String(e) });
        else await new Promise((r) => setTimeout(r, attempt * 30_000).unref());
      }
    }
  })();
}

// Once: bookings from the last two weeks of mail, so trips booked before this existed land too.
if (!kvGet(db, "bookings.backfilled") && [...calendars.values()].some((c) => c.writable)) {
  kvSet(db, "bookings.backfilled", String(Date.now()));
  void backfillBookings({ cfg, db, calendars: [...calendars.values()], alerts, timezone: cfg.timezone }, new Anthropic(), [...mail.values()])
    .then((n) => log.info("bookings: backfill done", { bookings: n }))
    .catch((e) => onError("bookings backfill", e));
}

// Once: the flight credits ledger starts from the owner's hand-kept vault doc, which then
// becomes a view generated from the ledger.
if (vault && !kvGet(db, "credits.seeded")) {
  kvSet(db, "credits.seeded", String(Date.now()));
  void seedFromVault(db, vault, localDate(Date.now(), cfg.timezone), alerts)
    .then((n) => log.info("credits: seeded from the vault doc", { credits: n }))
    .catch((e) => onError("credits seed", e));
}

// Self-edits: tell the owner when a build finishes (with the ship approval, made here in
// code rather than by the model), when one hangs, and what the shipper did. Each is a compact
// card (src/cards.ts) linking the review page; the builder's summary, file list, test counts and
// logs stay on the page. An approval goes after the card as its own part (PART), so the app shows
// it as the batch's card and Signal gets it exactly as written. Polled; outcomes survive restarts.
//
// Ship offers go out one at a time (src/shipqueue.ts): a ready build is held while a build runs,
// a ship is under way or a ship approval is open, and the oldest held one is offered once none is.
let selfEditBusy = false;
if (selfEdit.available) jobs.define("selfedit", "Self-edit watcher");
// The details pages behind alert, approval and task cards (src/details.ts).
const details = detailsRoute({ db, pages, tz: cfg.timezone, batch: (n, now) => agent.actions.state(n, now), app: frame, own: ownOrigins });
for (const p of ["/alerts/", "/approvals/", "/tasks/"]) pages.route(p, details);

/** A self-edit card in the owner's zone. */
const card = (c: Parameters<typeof cardText>[0]) => cardText(c, cfg.timezone);

/**
 * Make the code_ship approval for a ready build: the text the owner sees, code included. The
 * exact action stays in it (shipSummary: files, checks, diff link), and the full diff_hash it is
 * pinned to, so it can be checked against the review page.
 */
function shipOffer(r: BuildResult): string {
  const summary = shipSummary(r, selfEdit.diff(r.id), changes.link(r.id), selfEdit.appOf(r.id));
  const code = agent.actions.create("code_ship", { id: r.id, diff_hash: r.diff_hash }, summary, Date.now());
  const { batch, link } = agent.approvalOpts(code);
  return `🔐 Needs your OK (code ${code})\nApproval${batch !== undefined ? ` batch ${batch}` : ""} · waiting on you\n${summary}\ndiff_hash ${r.diff_hash}\n\nReply "yes ${code}" to ship it or "no ${code}" to drop it. ${expiresIn(agent.expiryOf(code))}; after that, ask me to ship #${r.id}.${link ? `\n${link}` : ""}`;
}

// A failed build, timeout or ship gets a diagnosis and, at most twice per request, a proposed
// retry or requeue as a code_change_request approval (src/diagnose.ts). It only proposes.
const diagnoser = new Diagnoser(selfEdit, db);
const autoShip = new AutoShip({ db, selfEdit, review: reviewer(db, new Anthropic(), () => cfg.triage_model), enabled: cfg.updates.auto_ship });

/** The diagnosis lines to add to a failure notice ("" if this outcome was already diagnosed). */
function diagnoseFailure(id: string, ship?: ShipStatus, again = false): string {
  try {
    const out = diagnoser.handle(id, ship, {
      publish: (title, md) => pages.publish(title, md),
      actions: agent.actions,
      def: TOOLS.find((t) => t.name === "code_change_request"),
      ctx,
      expiry: (code) => expiresIn(agent.expiryOf(code)),
      now: Date.now(),
      again,
    });
    if (!out) return "";
    void serial(async () => agent.recordEvent(out.event));
    return `\n\n${out.text}`;
  } catch (e) {
    // The failure notice still goes out; the diagnosis is extra.
    onError("selfedit diagnosis", e);
    return "";
  }
}
// The review page's Diagnose button: the same diagnosis, sent on its own.
changes.useDiagnoser(async (id) => {
  const text = diagnoseFailure(id, selfEdit.shipped(id), true).trim();
  if (text) await send(text, undefined, "task");
});

// Its Archive button closes open approvals, and the model hears of it, so it doesn't bring the build up again.
changes.useArchiver(agent.actions, recordEvent);

// Once at startup: a build left "building" with no builder running was killed (a ship stops the
// builder). Tell the owner, and offer to requeue the same brief they approved before.
if (selfEdit.available) {
  void builderLive()
    .then(async (live) => {
      for (const id of shipQueue.interruptedAtStart(live, Date.now())) {
        const meta = JSON.parse(kvGet(db, `selfedit.job.${id}`) ?? "{}") as { title?: string; request?: string };
        const c = interruptedCard(id, meta.title ?? "", changes.link(id), Date.now());
        const input = { title: requeueTitle(id, meta.title ?? ""), request: meta.request ?? "", retry_of: id };
        const def = TOOLS.find((t) => t.name === "code_change_request");
        let offer = "";
        // Reverts are queued by code_revert, not from a brief: those are asked for again by name.
        if (/^Revert self-edit #\d+$/.test(meta.title ?? "")) c.action = `Ask me to revert ${meta.title!.slice(17)} again to retry it.`;
        else if (def?.confirm && def.input.safeParse(input).success) {
          const summary = def.confirm(input, ctx);
          const code = agent.actions.create("code_change_request", input, summary, Date.now());
          offer = PART + approvalMessage(code, [{ summary }], agent.expiryOf(code), agent.approvalOpts(code));
        }
        await send(card(c) + offer, undefined, "task");
        void serial(async () => agent.recordEvent(`Self-edit #${id} (${meta.title ?? ""}) was interrupted: still building when Mormo restarted, with no builder running. The owner was offered a requeue.`));
      }
    })
    .catch((e) => onError("selfedit interrupted", e));
}

setInterval(() => {
  if (selfEditBusy || !selfEdit.available) return;
  selfEditBusy = true;
  void jobs.run("selfedit", async () => {
    const { finished, shipped } = selfEdit.pending();
    selfEdit.tidyQueue();
    for (const id of changes.watch(Date.now())) {
      const c = changes.timeoutCard(id, Date.now());
      await send(card(c) + diagnoseFailure(id), undefined, "task");
      void serial(async () => agent.recordEvent(`${selfEdit.label(id)} timed out. ${c.summary}`));
    }
    for (const r of finished) {
      selfEdit.markTold("build", r.id);
      const meta = JSON.parse(kvGet(db, `selfedit.job.${r.id}`) ?? "{}") as { title?: string; kind?: string };
      const builderSays = (r.summary ?? "").trim().slice(0, 1200);
      const c = buildCard(r, meta.title ?? "", changes.link(r.id), Date.now(), selfEdit.appOf(r.id)?.title);
      let offer = "";
      const ship = { id: r.id, diff_hash: r.diff_hash };
      if (r.status === "ready" && meta.kind === "update" && !archived(db, r.id)) {
        const why = await autoShip.take(r);
        // It's news once it has shipped.
        if (!why) continue;
        c.fields = [...(c.fields ?? []), { label: "Not shipped by itself", value: why }];
      }
      if (r.status === "ready" && archived(db, r.id)) c.action = "You archived it, so it isn't offered for shipping.";
      // A ship for this exact diff already waiting (from code_ship) isn't asked for twice.
      else if (r.status === "ready" && r.diff_hash && agent.actions.duplicate(askHash("code_ship", ship), Date.now())) c.action = `An approval to ship #${r.id} is already waiting.`;
      else if (r.status === "ready" && r.diff_hash) {
        // Behind any older held offer, and offered here only if it's the one to go now.
        shipQueue.hold(r.id, Date.now());
        const next = shipQueue.next(Date.now(), selfEdit.projectOf(r.id));
        if (next?.id === r.id) {
          offer = PART + shipOffer(next);
          c.status = "waiting on you";
          shipQueue.offered(r.id);
        } else {
          const b = shipQueue.blocker(Date.now(), selfEdit.projectOf(r.id));
          c.action = `Ship offer queued${b ? ` (${waitText(b)})` : ""}: I'll send it when the ship before it is done.`;
        }
      }
      // A regular package update that found nothing to update isn't news.
      if (r.status === "no_change" && meta.kind === "update") continue;
      await send(card(c) + (r.status === "failed" && meta.kind !== "major" ? diagnoseFailure(r.id) : "") + offer, undefined, "task");
      void serial(async () => agent.recordEvent(`${selfEdit.label(r.id)} (${meta.title ?? ""}) finished building: ${r.status}.\n${wrapUntrusted("self-edit builder", builderSays.slice(0, 600))}`));
    }
    for (const id of shipQueue.lostShips(Date.now())) {
      shipped.push({ id, status: "failed", detail: "the shipper took your approval and never said what came of it", at: Date.now(), again: true });
    }
    for (const s of shipped) {
      selfEdit.markTold("ship", s.id);
      const meta = JSON.parse(kvGet(db, `selfedit.job.${s.id}`) ?? "{}") as { title?: string; kind?: string };
      if (meta.kind === "update" && autoShip.outcome(s)) continue;
      const again = meta.kind === "major" && !archived(db, s.id) && s.status === "failed" && !s.again && updates.retryMajor(s.id);
      await send(card(shipCard(s, meta.title ?? "", changes.link(s.id), selfEdit.result(s.id), selfEdit.appOf(s.id)?.title)) + (again ? "\nI'm building it again." : s.status === "failed" || s.status === "rolled_back" ? diagnoseFailure(s.id, s) : ""), undefined, "task");
      void serial(async () => agent.recordEvent(`${selfEdit.label(s.id)} ship outcome: ${s.push === "failed" ? "shipped, but the push failed" : s.status}: ${s.detail}`));
      // Stopped for a reason that wasn't the change's: the same build is offered again, below.
      if (s.status === "failed" && s.again) shipQueue.hold(s.id, Date.now());
    }
    for (const { id, by } of diagnoser.supersedeNew()) {
      void serial(async () => agent.recordEvent(`${selfEdit.label(id)} failed and is superseded by retry #${by}, which the owner approved; #${id} can't ship.`));
    }
    dropArchivedUpdate(db);
    autoShip.ship(inWindow(Date.now(), cfg.timezone, cfg.triage.quiet_start, cfg.triage.quiet_end), !!shipQueue.blocker(Date.now()));
    // The previous offer shipped, was denied or expired, and nothing else is under way: the
    // oldest held build gets its offer now. Mormo's own line first, then each app's.
    for (const project of [undefined, ...selfEdit.projects().map((a) => a.name)]) {
      const next = shipQueue.next(Date.now(), project);
      if (!next) continue;
      const meta = JSON.parse(kvGet(db, `selfedit.job.${next.id}`) ?? "{}") as { title?: string };
      const offer = shipOffer(next);
      shipQueue.offered(next.id);
      const c = { title: `${selfEdit.label(next.id)} next to ship${meta.title ? `: ${meta.title}` : ""}`, kind: selfEdit.label(next.id), status: "waiting on you", summary: selfEdit.approval(next.id) ? "Its last ship was stopped partway; here is the approval to try the same build again." : "The ship before it is done, so its ship approval is below.", at: Date.now(), fields: [...(next.commit ? [{ label: "Commit", value: next.commit }] : []), ...(next.diff_hash ? [{ label: "diff_hash", value: next.diff_hash }] : [])], link: { href: changes.link(next.id), label: "Full review" } };
      await send(card(c) + PART + offer, undefined, "task");
    }
  })
    .catch((e) => onError("selfedit", e))
    .finally(() => (selfEditBusy = false));
}, 30_000).unref();

// Approvals that lapse unanswered: one short line to the owner and an event for the model,
// so neither has to guess later what is still open.
setInterval(() => {
  try {
    for (const e of agent.expired(Date.now())) {
      void send(e.notice, undefined, "notice");
      void serial(async () => agent.recordEvent(e.event));
    }
  } catch (e) {
    onError("approval expiry", e);
  }
}, 60_000).unref();

// The public status page: rewritten by code every minute, no approval, because it renders
// only allowlisted fields (see status-page.ts).
if (sites) {
  const sitesDir = sites.dir;
  if (cfg.status_page.enabled) {
    const writeStatus = () => {
      try {
        writeStatusPage(sitesDir, render(collect(db, selfEdit, JOBS, fleet, Date.now())));
      } catch (e) {
        log.warn("status page: write failed", { error: String(e) });
      }
    };
    writeStatus();
    setInterval(writeStatus, 60_000).unref();
  } else removeStatusPage(sitesDir);
}
scheduler.start();
researchJobs.resume();
log.info("mormo: up", { channel: channel.name, mail: [...mail.keys()], calendars: [...calendars.keys()], jovitrack: !!jovitrack, chain: !!chain, vault: !!vault, voice: whisperAvailable(voiceOpts), model: cfg.model });

// Never let one failed promise take the whole agent down; log it and keep serving.
process.on("unhandledRejection", (e) => onError("unhandled rejection", e));
process.on("uncaughtException", (e) => onError("uncaught exception", e));

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    log.info("mormo: shutting down");
    scheduler.stop();
    pages.stop(); apodServer?.stop();
    void cliServer?.stop();
    // Let a reply that's in progress finish (a deploy shouldn't eat the owner's message), up to 80s.
    void Promise.race([lane, new Promise((r) => setTimeout(r, 80_000))])
      .then(() => channel.stop())
      .finally(() => process.exit(0));
  });
}
