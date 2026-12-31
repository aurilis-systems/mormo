import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { TASK_SCHEMA } from "./proactive/tasks.js";
import { ALERT_SCHEMA } from "./alerts/alerts.js";
import { WALLET_SCHEMA } from "./alerts/wallets.js";
import { MARKET_SCHEMA } from "./alerts/markets.js";
import { USAGE_SCHEMA } from "./usage.js";
import { FOLLOWUP_SCHEMA } from "./proactive/followups.js";
import { INVITE_SCHEMA } from "./proactive/invites.js";
import { DASH_SCHEMA } from "./dash.js";
import { NEWS_SCHEMA, seedFeeds } from "./integrations/news.js";
import { HOTEL_SCHEMA } from "./integrations/liteapi.js";
import { BOOKING_SCHEMA } from "./proactive/bookings.js";
import { ACTIVITY_SCHEMA, migrateActivity } from "./activity.js";
import { BRIEF_SCHEMA } from "./briefs.js";
import { REPORT_SCHEMA } from "./reports.js";
import { FLEET_SCHEMA } from "./fleet.js";
import { API_QUEUE_SCHEMA } from "./apihealth.js";
import { LEGAL_SCHEMA } from "./agent/legal.js"; import { AGENDA_SCHEMA } from "./proactive/agenda.js";
import { MAGNET_SCHEMA } from "./magnet.js";
import { CREDIT_SCHEMA } from "./travel/credits.js";
import { CONVERSATION_SCHEMA } from "./agent/conversation.js";
import { TRADE_SCHEMA } from "./trades/ledger.js";
import { SEARCH_CACHE_SCHEMA } from "./integrations/ownsearch.js";

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  started_at INTEGER NOT NULL,
  last_active INTEGER NOT NULL
);
-- Append-only. A row is never updated or deleted while its session is live, so
-- the prefix Claude sees stays byte-identical (keeps thinking blocks valid and
-- the prompt cache warm).
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id),
  role TEXT NOT NULL CHECK (role IN ('user','assistant')),
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id, id);

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  due_at INTEGER NOT NULL,
  repeat TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS reminders_due ON reminders(status, due_at);

CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_actions (
  code TEXT PRIMARY KEY,
  tool TEXT NOT NULL,
  input TEXT NOT NULL,
  summary TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','failed','declined','expired'))
);

CREATE TABLE IF NOT EXISTS mail_seen (
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  seen_at INTEGER NOT NULL,
  PRIMARY KEY (account, message_id)
);

CREATE TABLE IF NOT EXISTS triage (
  id INTEGER PRIMARY KEY,
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  sender TEXT NOT NULL,
  subject TEXT NOT NULL,
  importance TEXT NOT NULL,
  summary TEXT NOT NULL,
  action TEXT,
  deadline TEXT,
  notified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (account, message_id)
);
CREATE INDEX IF NOT EXISTS triage_time ON triage(received_at);

CREATE TABLE IF NOT EXISTS shares (
  name TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  deleted_at INTEGER
);
-- The markdown of each version of a public page, newest few per page, so an in-place
-- update can be diffed in its approval and rolled back. Never leaves the server.
CREATE TABLE IF NOT EXISTS share_versions (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  title TEXT NOT NULL,
  markdown TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS share_versions_name ON share_versions(name, id);

CREATE TABLE IF NOT EXISTS mail_moves (
  id INTEGER PRIMARY KEY,
  batch INTEGER NOT NULL,
  account TEXT NOT NULL,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  subject TEXT,
  at INTEGER NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT NOT NULL
);
`;

function addColumn(db: DB, table: string, column: string, ddl: string): void {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
}

export function openDb(home: string): DB {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, "mormo.db"));
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  db.exec(CONVERSATION_SCHEMA);
  db.exec(TASK_SCHEMA);
  addColumn(db, "tasks", "mail_from", "mail_from TEXT");
  addColumn(db, "tasks", "active_hours", "active_hours TEXT");
  addColumn(db, "triage", "security", "security INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "shares", "updated_at", "updated_at INTEGER");
  addColumn(db, "pending_actions", "input_hash", "input_hash TEXT");
  // Batches: the approvals one turn asks for share the code the owner sees (batch_code); each
  // row's own `code` is then just its key. batch_id numbers the batch for the model, which
  // never sees codes. Older rows have neither and are batches of one under their own code.
  addColumn(db, "pending_actions", "batch_code", "batch_code TEXT");
  addColumn(db, "pending_actions", "batch_id", "batch_id INTEGER");
  addColumn(db, "pending_actions", "item", "item INTEGER");
  // Hash of the tool and its arguments as asked, so an identical ask finds the pending one.
  addColumn(db, "pending_actions", "ask_hash", "ask_hash TEXT");
  // Whether the owner was told it expired. Rows from before this default to told, so a deploy
  // doesn't text a month of old expiries; new rows start at 0.
  addColumn(db, "pending_actions", "expiry_told", "expiry_told INTEGER NOT NULL DEFAULT 1");
  // When and on which channel ("app", "signal", ...) the owner answered, so every place that
  // shows the batch (the app's card, a late code on Signal) can say it was already answered.
  addColumn(db, "pending_actions", "resolved_at", "resolved_at INTEGER");
  addColumn(db, "pending_actions", "resolved_via", "resolved_via TEXT");
  // The legal check's note on an item, as the approval message showed it, so the app's card shows it too.
  addColumn(db, "pending_actions", "note", "note TEXT");
  // A reminder's latest firing and what the owner did with it: snooze or done (src/reminders.ts).
  addColumn(db, "reminders", "fired_at", "fired_at INTEGER");
  addColumn(db, "reminders", "fired_due", "fired_due INTEGER");
  addColumn(db, "reminders", "snoozed_until", "snoozed_until INTEGER");
  addColumn(db, "reminders", "snooze_choice", "snooze_choice TEXT");
  addColumn(db, "reminders", "dismissed_at", "dismissed_at INTEGER");
  db.exec(ALERT_SCHEMA);
  db.exec(WALLET_SCHEMA);
  db.exec(MARKET_SCHEMA);
  db.exec(USAGE_SCHEMA);
  addColumn(db, "usage", "task_id", "task_id INTEGER");
  db.exec(FOLLOWUP_SCHEMA);
  db.exec(INVITE_SCHEMA);
  db.exec(DASH_SCHEMA);
  db.exec(NEWS_SCHEMA);
  seedFeeds(db);
  db.exec(HOTEL_SCHEMA);
  db.exec(BOOKING_SCHEMA);
  db.exec(ACTIVITY_SCHEMA);
  migrateActivity(db);
  db.exec(BRIEF_SCHEMA);
  db.exec(REPORT_SCHEMA);
  db.exec(FLEET_SCHEMA);
  db.exec(API_QUEUE_SCHEMA);
  db.exec(LEGAL_SCHEMA); db.exec(AGENDA_SCHEMA);
  db.exec(MAGNET_SCHEMA);
  db.exec(CREDIT_SCHEMA);
  db.exec(TRADE_SCHEMA);
  db.exec(SEARCH_CACHE_SCHEMA);
  addColumn(db, "alerts", "push_receipt", "push_receipt TEXT");
  // The instruction its card must show whole, and when it last went up in severity (its card's time).
  addColumn(db, "alerts", "action", "action TEXT");
  addColumn(db, "alerts", "escalated_at", "escalated_at INTEGER");
  // When the owner acked it (its card shows the time), and until when its repeats are snoozed.
  addColumn(db, "alerts", "acked_at", "acked_at INTEGER");
  addColumn(db, "alerts", "snoozed_until", "snoozed_until INTEGER");
  return db;
}

export function kvGet(db: DB, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM kv WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value;
}

export function kvSet(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO kv(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(
    key,
    value,
  );
}

/** Security-relevant events: unknown senders, confirmations, executed side effects. */
export function audit(db: DB, kind: string, detail: unknown): void {
  db.prepare("INSERT INTO audit(at, kind, detail) VALUES(?, ?, ?)").run(Date.now(), kind, JSON.stringify(detail));
}

export function tx<T>(db: DB, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const out = fn();
    db.exec("COMMIT");
    return out;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
