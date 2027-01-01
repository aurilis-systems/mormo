import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, crc32 } from "node:zlib";
import type { IncomingMessage } from "node:http";
import type { Config } from "../src/config.js";
import { kvSet, openDb } from "../src/db.js";
import { Pages } from "../src/pages.js";
import { appRoute, type AppAuth } from "../src/app.js";
import { AppChat, ChatLog } from "../src/app-chat.js";
import { ChatUploads } from "../src/app-uploads.js";
import { FilesPage } from "../src/app-files.js";
import { AppFrame, loudAlerts } from "../src/app-nav.js";
import { Actions } from "../src/agent/actions.js";
import { approvalMessage } from "../src/agent/agent.js";
import { approvalText } from "../src/agent/approval.js";
import { trialSummary } from "../src/tools/research.js";
import { Sessions } from "../src/agent/session.js";
import { Alerts } from "../src/alerts/alerts.js";
import { AlertActions } from "../src/alerts/actions.js";
import { activityRoute, recordActivity } from "../src/activity.js";
import { Passkeys } from "../src/bot/passkey.js";
import { briefsRoute, saveBrief } from "../src/briefs.js";
import { cardText } from "../src/cards.js";
import { Changes } from "../src/changes.js";
import { detailsRoute } from "../src/details.js";
import type { Fleet } from "../src/fleet.js";
import { History } from "../src/history.js";
import { KeptFiles } from "../src/kept.js";
import { Jobs, TurnTracker } from "../src/live.js";
import { PART } from "../src/markdown.js";
import { Ops } from "../src/ops.js";
import { readPrefs, writePrefs } from "../src/app-prefs.js";
import { openReminders, reminderViews } from "../src/reminders.js";
import { reportsRoute, saveReport } from "../src/reports.js";
import { Research } from "../src/research.js";
import { SPOOL } from "../src/research-core.js";
import { ResearchPage, RESEARCH_PATH } from "../src/research-page.js";
import { SelfEdit } from "../src/selfedit.js";
import { formatTime } from "../src/time.js";

// The owner's app with invented data, on this machine only, to work on how it looks without a
// server, a sign-in or anyone's real messages: `npm run app:preview`, then http://127.0.0.1:4173.
// Scripts and styles in src/web are read afresh on each load. Everything goes in a temporary
// folder, deleted on exit. Nothing here talks to a model or sends anything; approving, turning on
// notifications and erasing stop at the passkey, which it doesn't have. `--quiet` starts with nothing waiting.

const PORT = Number(process.env.PORT ?? 4173);
const BASE = `http://127.0.0.1:${PORT}`;
const TZ = "America/New_York";
const quiet = process.argv.includes("--quiet");
const now = () => Date.now();
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const home = mkdtempSync(join(tmpdir(), "mormo-preview-"));
mkdirSync(join(home, "secrets"), { recursive: true });
const db = openDb(home);
const cfg = { home, timezone: TZ, pages: { listen_host: "127.0.0.1", listen_port: PORT, base_url: BASE } } as unknown as Config;
const pages = new Pages(cfg, () => ({}), undefined, new Map());
const passkeys = new Passkeys(db, BASE);
const actions = new Actions(db);
const chatLog = new ChatLog(db);
const kept = new KeptFiles(db, join(home, "kept"));
const uploads = new ChatUploads(db, join(home, "app", "uploads"), now, kept);
const alerts = new Alerts({ db, tz: TZ, send: async () => {} } as never);
const sessions = new Sessions(db, { idleMs: 6 * HOUR, maxMessages: 400, prefixHash: "preview" });
const history = new History({ db, sessions, lane: (fn) => fn(), changed: () => chatLog.live.changed() });

// ── The data ──────────────────────────────────────────────────────────────────

/** A plain colored picture, so the files page has something to show. */
function png(r: number, g: number, b: number, size = 160): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [len, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(size, 0);
  head.writeUInt32BE(size, 4);
  head.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), ...Array.from({ length: size }, (_, x) => Buffer.from([r, g, Math.min(255, b + x / 2)]))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(Buffer.concat(Array.from({ length: size }, () => row)))), chunk("IEND", Buffer.alloc(0))]);
}

const says = (role: "owner" | "mormo", text: string, ago: number, kind?: string) => {
  chatLog.add(role, "app", text, 0, [], kind as never);
  db.prepare("UPDATE chat_log SET at = ? WHERE id = (SELECT MAX(id) FROM chat_log)").run(now() - ago);
};
const alert = (source: string, severity: string, title: string, detail: string, ago: number, status = "open") =>
  Number(db.prepare("INSERT INTO alerts(source, key, severity, title, detail, status, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?)").run(source, `${source}:${title}`, severity, title, detail, status, now() - ago, now() - ago).lastInsertRowid);
const alertCard = (id: number, severity: string, title: string, detail: string, ago: number) => says("mormo", cardText({ title, kind: `Alert #${id}`, status: `${severity} · open`, summary: detail, at: now() - ago }, TZ), ago, "alert");
const asked = (tool: string, summaries: string[], ago: number, note?: string) => {
  let code: string | undefined;
  const items = summaries.map((summary) => {
    const n = note && /invite/i.test(summary) ? { note } : {};
    const a = actions.add(tool, { summary }, summary, now() - ago, { batch: code, ...n });
    code = a.code;
    return { item: a.item, summary, ...n };
  });
  const s = actions.state(code!, now())!;
  says("mormo", PART + approvalMessage(code!, items, { window: "12 hours", at: formatTime(s.expires_at, TZ) }, { batch: s.batch }), ago, "approval");
  return code!;
};

/** A research trial, worded as the real tool words it, with its commands on the approval's page. */
function trial() {
  const input = {
    source: { kind: "pypi" as const, name: "tinyspeech", version: "0.2.0" },
    network: "public-web" as const,
    limits: { time_s: 1800, memory_mb: 4096, cpus: 2, disk_mb: 4096 },
    purpose: "Compare three ways of turning speech into text on the same recordings. The result says which is most accurate and how fast each one is here.",
    steps: ["Make the folders it works in", "Install the speech package on its own, and check it loads", "Download the public test recordings", "Transcribe them and save the scores"],
    commands: [
      "mkdir -p /work/run /work/home /work/out && cd /work/run && printf 'export HOME=/work/home XDG_CACHE_HOME=/work/home/.cache UV_CACHE_DIR=/work/home/uv PATH=/work/run/bin:$PATH\\n' > env.sh",
      "cd /work/run && . ./env.sh && uv venv --python 3.12 v && uv pip install -q --python v/bin/python --only-binary :all: tinyspeech==0.2.0",
      "cd /work/run && curl -fsSL --retry 2 -m 500 -o d.tgz https://recordings.example/resources/clean.tar.gz && tar xzf d.tgz && rm d.tgz",
      "cd /work/run && . ./env.sh && v/bin/python - <<'PY'\nimport glob, json, tinyspeech\n\nscores = {}\nfor f in sorted(glob.glob('clean/*.wav')):\n    scores[f] = tinyspeech.transcribe(f)\njson.dump(scores, open('/work/out/scores.json', 'w'), indent=1)\nPY",
    ],
  };
  const summary = approvalText("research_trial", input, trialSummary(input));
  const { code } = actions.add("research_trial", input, summary, now() - 30 * MIN);
  const s = actions.state(code, now())!;
  says("owner", "Yes, let's compare them. Run it.", 31 * MIN);
  says("mormo", `The comparison is ready and needs your OK below.${PART}${approvalMessage(code, [{ summary }], { window: "12 hours", at: formatTime(s.expires_at, TZ) }, { batch: s.batch })}`, 30 * MIN, "approval");
}

/** One answered before 0.10, worded as trials were then. */
function oldTrial() {
  const input = { source: { kind: "npm", name: "left-pad", version: "1.3.0" }, network: "fetch", limits: { time_s: 600, memory_mb: 1024, cpus: 1, disk_mb: 1024 }, commands: ["npm ci --ignore-scripts", "npm test"] };
  const code = actions.add("research_trial", input, `Run a research trial of npm:left-pad@1.3.0 in the sandbox, network fetch (GitHub, npm, PyPI only), up to 600 s and 1024 MB. Commands:\n1. npm ci --ignore-scripts\n2. npm test\nAction 3c116f91859b`, now() - 6 * HOUR).code;
  for (const a of actions.batch(code, now() - 6 * HOUR)) actions.claim(a.id, "done", "app", now() - 6 * HOUR + MIN);
}

for (let i = 30; i > 0; i--) {
  says("owner", ["What's on tomorrow?", "Any mail I should answer?", "How did the build go?"][i % 3]!, 2 * DAY + i * 20 * MIN);
  says("mormo", ["Two things: a call at 10 and the dentist at 3.", "One. Robin Vale asks whether Thursday still works for lunch.", "It passed all its checks and is ready to ship."][i % 3]!, 2 * DAY + i * 20 * MIN - MIN);
}
const old = asked("mail_send", ["Send a reply to Robin Vale: Thursday at 12:30 works, same place as last time."], 5 * HOUR);
void old;
oldTrial();
says("owner", "Can you compare the two flights from last week, and book a table for Thursday?", 80 * MIN);
says("mormo", "**The morning flight is the better one.**\n\n| | Morning | Evening |\n|---|---|---|\n| Leaves | 9:05 | 18:40 |\n| Price | $214 | $189 |\n| Stops | none | one |\n\nIt costs $25 more and saves about three hours. The table for Thursday needs your OK, since it takes a card.\n\n- Harbor Kitchen has 12:30 and 1:15\n- Cedar Room only has 2:00", 78 * MIN);
const fine = alert("updates", "info", "Caddy updated to 2.11.4", "Verified and healthy.", 70 * MIN);
alertCard(fine, "info", "Caddy updated to 2.11.4", "Verified and healthy.", 70 * MIN);
const watch = alert("watch", "notify", "The gallery's opening hours changed", "It now opens at 11 on Sundays.", 60 * MIN);
alertCard(watch, "notify", "The gallery's opening hours changed", "It now opens at 11 on Sundays.", 60 * MIN);
for (let i = 0; i < 45; i++) alert(["news", "updates", "watch", "fleet"][i % 4]!, i % 9 ? "notify" : "urgent", `Earlier notice ${45 - i}`, "Nothing to do.", 3 * DAY + i * HOUR, i % 9 ? "open" : i % 2 ? "acked" : "resolved");
if (!quiet) {
  trial();
  asked("code_change_request", ["Show the weather brief's wind in knots\nA small change to the brief's template, with a test. Builds usually take 10 to 30 minutes and cost $1 to $8."], 40 * MIN);
  const down = alert("health", "urgent", "Example mail is down", "Failing since about 10 minutes ago: no answer on 127.0.0.1:1143", 20 * MIN);
  alertCard(down, "urgent", "Example mail is down", "Failing since about 10 minutes ago: no answer on 127.0.0.1:1143", 20 * MIN);
  for (let i = 6; i > 0; i--) alertCard(watch, "notify", `A notice that came after it (${i})`, "Nothing to do.", i * 3 * MIN);
  asked("calendar_create", ["Add “Lunch with Robin Vale” on Thursday from 12:30 to 1:30", "Add “Dentist” on Friday at 3", "Invite Robin Vale to the lunch"], 2 * MIN, "It sends Robin an invitation by mail.");
}
says("mormo", "I've drafted the reply too; it's in your drafts.", MIN);

const reminder = db.prepare("INSERT INTO reminders(text, due_at, repeat, created_at) VALUES(?, ?, ?, ?)");
reminder.run("Renew the library card", now() + 3 * HOUR, null, now());
reminder.run("Water the plants", now() + 26 * HOUR, "weekly", now());
const task = db.prepare("INSERT INTO tasks(kind, title, spec, schedule, next_run, last_run, last_result, created_at) VALUES(?, ?, '{}', 'every:60', ?, ?, ?, ?)");
task.run("agent", "Morning weather brief", now() + 9 * HOUR, now() - 15 * HOUR, "Sent.", now());
task.run("agent", "Compare train times on Fridays", now() + 2 * DAY, now() - 5 * DAY, "NOTHING", now());
task.run("watch", "The gallery's opening hours", now() + 20 * MIN, now() - 40 * MIN, "same", now());
db.prepare("INSERT INTO task_runs(task_id, at, cause, cost) VALUES(1, ?, 'schedule', 0.31)").run(now() - 15 * HOUR);
const usage = db.prepare("INSERT INTO usage(at, kind, model, speed, input, cache_write, cache_read, output, searches, cost) VALUES(?, ?, 'claude-sonnet-5-6', 'standard', 1, 0, 0, 1, 0, ?)");
for (const [kind, cost] of [["owner", 0.42], ["task", 0.31], ["triage", 0.02]] as const) for (let d = 0; d < 6; d++) usage.run(now() - d * DAY, kind, cost);
for (const [i, title] of ["Tuesday morning", "Monday evening", "Monday morning"].entries()) saveBrief(db, { kind: "morning" as never, title: `Brief: ${title}`, html: `<h2>Weather</h2><p>Clear and cold, light wind from the north.</p><h2>Today</h2><ul><li>10:00 call</li><li>15:00 dentist</li></ul>` }, now() - i * 12 * HOUR);
saveReport(db, { kind: "news", title: "What changed in the museum's plans", headline: "The new wing opens in spring.", sections: [] } as never, now() - 2 * DAY);
for (const [i, [name, rgb]] of (Object.entries({ "harbor at dusk.png": [40, 70, 130], "receipt.png": [200, 190, 170], "garden.png": [60, 130, 70] }) as [string, [number, number, number]][]).entries()) {
  const at = join(home, `sample-${i}.png`);
  writeFileSync(at, png(...rgb));
  kept.keep(at, { type: "image/png", name, note: i === 1 ? "lunch, for the expenses" : "", at: now() - (i + 1) * DAY });
}
recordActivity(db, { at: now() - 3 * HOUR, type: "calendar_create", summary: "Add “Call with the architect” on Monday at 10", outcome: "completed" });
recordActivity(db, { at: now() - 9 * HOUR, type: "note_add", summary: "Saved a note about the paint colors", outcome: "auto" });

const targets = [
  { name: "server", label: "Example server", status: "up", details: "load 0.31, 62% memory free, disk 71% free" },
  { name: "mormo", label: "Mormo", status: "up", details: "answering" },
  { name: "site", label: "Example site", status: quiet ? "up" : "degraded", details: "slow: 2.8 s" },
];
const check = db.prepare("INSERT INTO fleet_checks(target, at, status, latency_ms, detail) VALUES(?, ?, ?, 20, ?)");
db.exec("CREATE TABLE IF NOT EXISTS fleet_checks (id INTEGER PRIMARY KEY, target TEXT NOT NULL, at INTEGER NOT NULL, status TEXT NOT NULL, latency_ms INTEGER, detail TEXT NOT NULL)");
for (const t of targets) check.run(t.name, now() - 2 * MIN, t.status, t.details);
const fleet = {
  checks: targets.map((t) => ({ target: { name: t.name, kind: "host" }, label: t.label })),
  nextPoll: now() + 3 * MIN,
  checkAll: async () => targets,
  history: (name: string) => ({ uptime_pct: name === "site" ? 98.6 : 100, outages: [], samples: 280 }),
} as unknown as Fleet;

// Self-edits: one shipped, one failed, one building and one ready to review. And one build of an app (docs/apps.md).
const jobsDir = join(home, "jobs");
for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(jobsDir, d), { recursive: true });
const apps = { defs: join(home, "app-defs"), dir: join(home, "apps") };
for (const d of ["queue", "approved", "results", "shipped"]) mkdirSync(join(apps.dir, "shop", d), { recursive: true });
mkdirSync(apps.defs);
writeFileSync(join(apps.defs, "shop.json"), JSON.stringify({ title: "Shop", repo: "git@github.com:someone/shop.git", ship: "service" }));
const selfEdit = new SelfEdit(db, jobsDir, () => "claude-opus-5-6", apps);
const DIFF = `diff --git a/src/tools/weather.ts b/src/tools/weather.ts
--- a/src/tools/weather.ts
+++ b/src/tools/weather.ts
@@ -40,3 +40,4 @@ export function wind(w: Wind): string {
   const from = compass(w.degrees);
-  return \`${"${from}"} at ${"${w.kmh}"} km/h\`;
+  const knots = Math.round(w.kmh / 1.852);
+  return \`${"${from}"} at ${"${knots}"} knots\`;
 }
`.replaceAll("\\`", "`");
const secs = (ago: number) => Math.round((now() - ago) / 1000);
const build = (title: string, status: string, ago: number, log: string, extra: object = {}, project?: string) => {
  const id = String(selfEdit.queue(title, `${title}. Add a test, and keep the rest as it is.`, { project }));
  rmSync(join(selfEdit.folder(project), "queue", `${id}.json`));
  const dir = join(selfEdit.folder(project), "results", id);
  mkdirSync(dir);
  writeFileSync(join(dir, "diff.patch"), DIFF);
  writeFileSync(join(dir, "test.log"), log);
  writeFileSync(join(dir, "result.json"), JSON.stringify({ id, status, started_at: secs(ago), ...(status === "building" ? { stage: "tests" } : { finished_at: secs(ago - 14 * MIN), commit: "abcdef1234567890", typecheck: "pass", tests: status === "ready" ? "pass" : "fail", tests_passed: "819", evals: "skipped", diff_hash: createHash("sha256").update(DIFF).digest("hex"), summary: `## ${title}\n\nDone, with a test for the new behaviour.`, cost_usd: 2.4 }), ...extra }));
  return id;
};
const shippedId = build("Say when a parcel is due", "ready", 2 * DAY, "ℹ pass 812\n");
writeFileSync(join(jobsDir, "shipped", `${shippedId}.json`), JSON.stringify({ status: "shipped", at: secs(2 * DAY - HOUR), commit: "abcdef1234567890" }));
if (!quiet) build("Sort the reading list by date", "failed", 20 * HOUR, "✖ reading list: newest first\nℹ pass 811\nℹ fail 1\n");
build("Wind in knots", "ready", 2 * HOUR, "ℹ pass 819\n");
build("Show late orders first", "ready", 3 * HOUR, "ℹ pass 24\n", { typecheck: "skipped", tests_passed: "24", build: "pass" }, "shop");
if (!quiet) build("Shorter evening brief", "building", 6 * MIN, "✔ briefs: the evening one\n✔ briefs: the archive\n");

// Research: the runner is up, with one trial waiting.
const spool = join(home, "research");
for (const d of [SPOOL.jobs, SPOOL.results, SPOOL.state]) mkdirSync(join(spool, d), { recursive: true });
const beat = () => writeFileSync(join(spool, SPOOL.state, "worker.json"), JSON.stringify({ at: now(), pid: process.pid, checks: { sandbox: { ok: true, detail: "ok" } }, current: null, version: "preview" }));
beat();
setInterval(beat, 20_000).unref();
const research = new Research(spool);
research.enqueue({ kind: "npm", name: "left-pad", version: "1.3.0" }, ["npm test"], "fetch", { time_s: 600, memory_mb: 1024, cpus: 1, disk_mb: 512 });

// ── The app ───────────────────────────────────────────────────────────────────

const started = now() - 5 * HOUR;
const jobs = new Jobs();
jobs.define("triage", "Email triage", { next: () => now() + 4 * MIN });
jobs.define("alerts", "Alerts and health checks", { next: () => now() + MIN });
await jobs.run("triage", async () => {});
const live = new TurnTracker();
live.toolEnd(live.toolStart("calendar_list"), true);
if (!quiet) {
  live.turnStart("owner");
  live.toolStart("search_web");
}

const frame: AppFrame = new AppFrame({ session: () => true, waiting: () => chat.waiting() });
const reminderDeps = { db, tz: TZ, presets: [], calendars: [], now } as never;
const answer = (code: string, how: "done" | "declined") => {
  for (const a of actions.batch(code, now())) actions.claim(a.id, how, "app", now());
  chatLog.live.changed();
};
let mode = "standard";
const chat: AppChat = new AppChat({
  log: chatLog,
  passkeys,
  baseUrl: BASE,
  tz: TZ,
  uploads,
  pending: (t) => actions.pending(t),
  state: (key, t) => actions.state(key, t),
  closed: (t, max, offset) => actions.recent(t, max, offset),
  loud: () => loudAlerts(db),
  reminded: () => openReminders(db, now()),
  history,
  signOutOthers: () => 1,
  say: (text) => {
    chatLog.add("owner", "app", text, 0, []);
    setTimeout(() => chatLog.add("mormo", "app", `This is the preview, so nothing reads that. You said: ${text}`, 0, []), 900);
  },
  approve: (code) => answer(code, "done"),
  decline: (code) => answer(code, "declined"),
  alerts: new AlertActions({ db, alerts, tz: TZ, send: async () => {}, changed: () => chatLog.live.changed() }),
  reminders: { views: (ids) => reminderViews(reminderDeps, ids), snooze: async () => ({ error: "not in the preview" }) as never, done: () => ({ error: "not in the preview" }) as never },
  prefs: { get: (user) => readPrefs(db, user), set: (user, patch) => writePrefs(db, user, patch) },
  mode: { get: () => modeNow(), set: (b: unknown) => ((mode = String((b as { mode?: string }).mode ?? mode)), modeNow()) } as never,
});
const modeNow = () =>
  ({
    mode,
    model: "claude-sonnet-5-6",
    speed: "standard",
    text: `${mode} mode`,
    modes: [
      { mode: "standard", model: "claude-sonnet-5-6", cost: 1 },
      { mode: "smart", model: "claude-opus-5-6", cost: 2 },
      { mode: "fast", model: "claude-opus-5-5", cost: 5 },
    ],
    durations: [{ key: "day", label: "until tomorrow" }, { key: "hour", label: "an hour" }],
  }) as never;
const ops = new Ops({
  db,
  tz: TZ,
  baseUrl: BASE,
  started,
  version: () => "version 0.0.0",
  mode: () => ({ mode, model: "claude-sonnet-5-6", speed: "standard", until: null }),
  live,
  pending: (t) => actions.pending(t),
  jobs,
  selfEdit,
  fleet,
  health: () => [{ name: "mail", label: "Example mail", failing: !quiet }, { name: "backup", label: "Nightly backup", failing: false }],
  updates: () => [
    { what: "Server software", current: "1.4.2", state: "current" },
    { what: "Node.js", current: "24.24.0", state: "updating", detail: "latest 26.15.1; it's swapped in tonight" },
    { what: "Map data", current: "from 2026-12-28", state: "current" },
  ],
  backup: () => ({ last: { object: "x", bytes: 210 * 1024 ** 2, at: now() - 8 * HOUR }, restored: { at: now() - 3 * DAY, backup_at: now() - 3 * DAY - 6 * HOUR } }),
  devices: () => ({ sessions: 2, push: 1 }),
  logs: () => [
    { t: new Date(now() - 2 * MIN).toISOString(), level: "info", msg: "inbound", fields: { channel: "app", chars: 42, text: "private" } },
    { t: new Date(now() - MIN).toISOString(), level: "warn", msg: "health: check failed", fields: { service: "mail", error: "no answer" } },
  ],
});
// No sign-in here: every request is the owner's. The pages server listens on this machine only.
const auth = {
  requireSession: (h: (...a: unknown[]) => unknown) => (req: IncomingMessage, res: unknown, url: unknown, headers: unknown) => h(req, res, url, headers, "owner"),
  privateHost: () => true,
  handleLogin: async () => {},
} as unknown as AppAuth;
const app = appRoute(auth, {
  db,
  tz: TZ,
  baseUrl: BASE,
  frame,
  chat,
  ops,
  files: new FilesPage({ db, kept, uploads, tz: TZ }),
  settings: () => ({ prefs: readPrefs(db, "owner"), mode: modeNow(), history: history.view(), sessions: 2, version: "0.0.0" }),
});
const changes = new Changes(selfEdit, db, pages, TZ, jobsDir);
changes.useApp(frame);
pages.route("/changes", (req, res, url, headers) => changes.handle(req, res, url, headers));
pages.route(RESEARCH_PATH, new ResearchPage({ db, research, tz: TZ, frame, activityLink: (p) => `/activity?${new URLSearchParams(p)}` }).route(auth));
pages.route("/activity", activityRoute(db, pages, TZ, now, frame));
pages.route("/briefs", briefsRoute(db, pages, TZ, undefined, frame));
pages.route("/reports", reportsRoute(db, pages, TZ, now, frame));
const details = detailsRoute({ db, pages, tz: TZ, batch: (n, t) => actions.state(n, t), app: frame });
for (const p of ["/alerts/", "/approvals/", "/tasks/"]) pages.route(p, details);
pages.route("/", app);
pages.route("/app/", app);
kvSet(db, "preview", "1");
pages.start();
console.log(`The app with made-up data: ${BASE}/  (Ctrl-C to stop)`);
for (const s of ["SIGINT", "SIGTERM"] as const)
  process.on(s, () => {
    rmSync(home, { recursive: true, force: true });
    process.exit(0);
  });
