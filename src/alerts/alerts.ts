import type { DB } from "../db.js";
import { log } from "../log.js";
import { cardText, firstSentences, type Card } from "../cards.js";

// One pipeline for everything that might need the owner's attention. Sources
// (wallets, security mail, prices, downtime) call raise(); policy lives here.
//
//   info     → stored only; the morning brief and "what did I miss" read it
//   notify   → one Signal message (held until quiet hours end)
//   urgent   → Signal now, even in quiet hours; repeats every 10 min until "ack"
//   critical → urgent + an emergency push (if configured) that repeats until acknowledged
//
// A snooze (snooze()) pauses an alert's repeats until a set time; it is stored with the alert, so
// it survives a restart. When it runs out and the alert is still open, it is sent again and its
// repeats start over. An ack ends any snooze.
//
// Alerts are deduplicated by key: raising the same key again updates the open
// alert and only re-sends if the severity went up.

export type Severity = "info" | "notify" | "urgent" | "critical";
const RANK: Record<Severity, number> = { info: 0, notify: 1, urgent: 2, critical: 3 };

export const ALERT_SCHEMA = `
CREATE TABLE IF NOT EXISTS alerts (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  key TEXT NOT NULL,
  severity TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT NOT NULL,
  link TEXT,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','acked','resolved')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_sent_at INTEGER,
  sends INTEGER NOT NULL DEFAULT 0,
  pushed_at INTEGER
);
CREATE INDEX IF NOT EXISTS alerts_open ON alerts(status, key);
`;

export interface AlertInput {
  source: string;
  /** Dedup key: the same condition raised twice is one alert. */
  key: string;
  severity: Severity;
  title: string;
  detail: string;
  /** The end of `detail` the owner must not miss (a warning, what to do): the card shows it whole on its own line. */
  action?: string;
  link?: string;
}

export interface AlertRow extends AlertInput {
  id: number;
  status: string;
  created_at: number;
  updated_at: number;
  last_sent_at: number | null;
  sends: number;
  pushed_at: number | null;
  escalated_at?: number | null;
  acked_at?: number | null;
  snoozed_until?: number | null;
}

/** An out-of-band channel that can wake the owner (Pushover emergency, a phone call). Sees only generic text. */
export interface Pager {
  /** Returns a receipt when the page can be followed up (acknowledged or cancelled). */
  page(id: number, title: string): Promise<string | void>;
  /** Stop a page that's still repeating (the owner acked elsewhere). */
  cancel?(receipt: string): Promise<void>;
  /** Whether the owner acknowledged the page on the device. */
  acknowledged?(receipt: string): Promise<boolean>;
}

export interface AlertDeps {
  db: DB;
  send: (text: string) => Promise<void>;
  /** Note it in the conversation so "what's that?" has context. */
  record: (text: string) => Promise<void>;
  quiet: () => boolean;
  pager?: Pager;
  /** The owner's zone, for the card's time. */
  tz?: string;
  /** The alert's private details page (src/details.ts), linked from its card. */
  link?: (id: number) => string;
  /** Something about an alert changed (raised, acked, snoozed): the app redraws its cards. */
  changed?: () => void;
  now?: () => number;
}

const REPEAT_MS = 10 * 60_000;
const MAX_REPEATS = 6;
const DEDUP_WINDOW_MS = 24 * 3600_000;

/**
 * An alert as a compact card (src/cards.ts): its title, number and severity, the first sentence
 * or two of its detail, when, and its details page, where the full detail and source link are.
 * Without a details page (no pages server) the source link stands in for it.
 */
export function formatAlert(a: Pick<AlertRow, "id" | "severity" | "title" | "detail" | "link"> & { action?: string | null }, repeat = 0, o: { tz?: string; at?: number; details?: string } = {}): string {
  const loud = a.severity === "urgent" || a.severity === "critical";
  const action = a.action?.trim() ?? "";
  const full = a.detail.trim();
  const detail = action && full.endsWith(action) ? full.slice(0, -action.length).trim() : full;
  const card: Card = {
    // No emoji in the title (the owner's rule): the severity is in the status.
    title: a.title,
    kind: `Alert #${a.id}`,
    status: `${a.severity}${repeat ? ` · reminder ${repeat}` : ""}`,
    summary: detail ? firstSentences(detail) : undefined,
    at: o.at,
    action: [action, loud ? `Reply "ack" to silence it.` : ""].filter(Boolean).join(" ") || undefined,
  };
  if (o.details) card.link = { href: o.details, label: `Alert #${a.id} details` };
  else if (a.link) card.link = { href: a.link, label: "Source" };
  return cardText(card, o.tz ?? "UTC");
}

export class Alerts {
  private now: () => number;

  constructor(private d: AlertDeps) {
    this.now = d.now ?? Date.now;
  }

  private changed(): void {
    try {
      this.d.changed?.();
    } catch (e) {
      log.warn("alert: change listener failed", { error: String(e) });
    }
  }

  /** One alert by id. */
  get(id: number): AlertRow | undefined {
    return this.d.db.prepare("SELECT * FROM alerts WHERE id = ?").get(id) as unknown as AlertRow | undefined;
  }

  /** These alerts by id (at most 50), for the app's cards. */
  some(ids: number[]): AlertRow[] {
    const ok = [...new Set(ids)].filter((n) => Number.isInteger(n) && n > 0).slice(0, 50);
    if (!ok.length) return [];
    return this.d.db.prepare(`SELECT * FROM alerts WHERE id IN (${ok.map(() => "?").join(",")})`).all(...ok) as unknown as AlertRow[];
  }

  private details(id: number): string | undefined {
    try {
      return this.d.link?.(id);
    } catch {
      return undefined;
    }
  }

  async raise(a: AlertInput): Promise<number> {
    const now = this.now();
    // An acked alert stays acked while its condition lasts: sources re-raise the same key
    // every few minutes, and a fresh row each time would undo the owner's "ack". Only a
    // resolve() (the condition cleared) or a higher severity starts it over.
    const open = this.d.db
      .prepare("SELECT * FROM alerts WHERE key = ? AND status IN ('open','acked') AND created_at > ? ORDER BY id DESC LIMIT 1")
      .get(a.key, now - DEDUP_WINDOW_MS) as unknown as AlertRow | undefined;
    if (open) {
      const escalated = RANK[a.severity] > RANK[open.severity as Severity];
      this.d.db
        .prepare("UPDATE alerts SET severity = ?, title = ?, detail = ?, action = ?, link = ?, updated_at = ?, status = ? WHERE id = ?")
        .run(escalated ? a.severity : open.severity, a.title, a.detail, a.action ?? null, a.link ?? null, now, escalated ? "open" : open.status, open.id);
      if (escalated) {
        this.d.db.prepare("UPDATE alerts SET sends = 0, escalated_at = ? WHERE id = ?").run(now, open.id);
        await this.deliver({ ...a, id: open.id }, now);
      }
      this.changed();
      return open.id;
    }
    const r = this.d.db
      .prepare("INSERT INTO alerts(source, key, severity, title, detail, action, link, created_at, updated_at) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(a.source, a.key, a.severity, a.title, a.detail, a.action ?? null, a.link ?? null, now, now);
    const id = Number(r.lastInsertRowid);
    log.info("alert: raised", { id, source: a.source, severity: a.severity });
    await this.deliver({ ...a, id }, now);
    this.changed();
    return id;
  }

  /**
   * Rewrite the open alert for a key without sending anything, for when the thresholds behind it
   * moved rather than the condition. Severity can only go down here (an urgent that's now a
   * notify stops repeating); going up must go through raise() so the owner hears it.
   * Returns false if there's no open alert for the key.
   */
  settle(a: AlertInput): boolean {
    const open = this.d.db
      .prepare("SELECT * FROM alerts WHERE key = ? AND status IN ('open','acked') AND created_at > ? ORDER BY id DESC LIMIT 1")
      .get(a.key, this.now() - DEDUP_WINDOW_MS) as unknown as AlertRow | undefined;
    if (!open) return false;
    const severity = RANK[a.severity] < RANK[open.severity as Severity] ? a.severity : open.severity;
    this.d.db
      .prepare("UPDATE alerts SET severity = ?, title = ?, detail = ?, action = ?, link = ?, updated_at = ? WHERE id = ?")
      .run(severity, a.title, a.detail, a.action ?? null, a.link ?? null, this.now(), open.id);
    return true;
  }

  /** `at` is when it happened (raised or went up), not now: a held or repeated alert keeps its time. */
  private async deliver(a: AlertInput & { id: number }, at: number, repeat = 0): Promise<void> {
    if (a.severity === "info") return;
    if (a.severity === "notify" && this.d.quiet()) return; // tick() sends it when quiet hours end
    await this.d.send(formatAlert(a, repeat, { tz: this.d.tz, at, details: this.details(a.id) }));
    this.d.db.prepare("UPDATE alerts SET last_sent_at = ?, sends = sends + 1 WHERE id = ?").run(this.now(), a.id);
    // Not awaited: recording goes through the conversation lane, and a long owner turn
    // mustn't hold up the next security alert.
    if (!repeat) void this.d.record(`Mormo sent alert #${a.id} (${a.severity}, ${a.source}): ${a.title}\n${a.detail}`).catch(() => {});
    if (a.severity === "critical" && this.d.pager) {
      const row = this.d.db.prepare("SELECT pushed_at FROM alerts WHERE id = ?").get(a.id) as { pushed_at: number | null };
      if (!row.pushed_at) {
        try {
          const receipt = await this.d.pager.page(a.id, a.title);
          this.d.db.prepare("UPDATE alerts SET pushed_at = ?, push_receipt = ? WHERE id = ?").run(this.now(), receipt || null, a.id);
        } catch (e) {
          log.error("alert: pager failed", { id: a.id, error: String(e) });
        }
      }
    }
  }

  /** Called every scheduler tick: repeats unacknowledged urgent/critical alerts, releases held notifies. */
  async tick(): Promise<void> {
    const now = this.now();
    await this.followPages(now);
    const rows = this.d.db
      // A snoozed alert comes back however old it is: "next 09:00" can be more than a day off.
      .prepare("SELECT * FROM alerts WHERE status = 'open' AND severity IN ('notify','urgent','critical') AND (created_at > ? OR snoozed_until IS NOT NULL)")
      .all(now - DEDUP_WINDOW_MS) as unknown as AlertRow[];
    for (const a of rows) {
      const at = a.escalated_at ?? a.created_at;
      if (a.snoozed_until) {
        if (a.snoozed_until > now) continue;
        // A notify that comes due in quiet hours waits for them to end, as a new one would.
        if (a.severity === "notify" && this.d.quiet()) continue;
        this.d.db.prepare("UPDATE alerts SET snoozed_until = NULL WHERE id = ?").run(a.id);
        log.info("alert: snooze over, still open", { id: a.id });
        await this.deliver(a, at, Math.max(1, a.sends));
        // A fresh round of repeats: the snooze paused them, it didn't use them up.
        this.d.db.prepare("UPDATE alerts SET sends = 1 WHERE id = ?").run(a.id);
        this.changed();
        continue;
      }
      if (a.severity === "notify") {
        if (a.sends === 0 && !this.d.quiet()) await this.deliver(a, at);
        continue;
      }
      if (a.sends === 0) await this.deliver(a, at);
      else if (a.sends <= MAX_REPEATS && a.last_sent_at && now - a.last_sent_at >= REPEAT_MS) await this.deliver(a, at, a.sends);
    }
  }

  private lastReceiptCheck = 0;

  /** Acknowledging a page on the phone acks the alert too, so Signal stops repeating it. */
  private async followPages(now: number): Promise<void> {
    if (!this.d.pager?.acknowledged || now - this.lastReceiptCheck < 60_000) return;
    this.lastReceiptCheck = now;
    const rows = this.d.db
      .prepare("SELECT id, push_receipt FROM alerts WHERE status = 'open' AND push_receipt IS NOT NULL AND pushed_at > ?")
      .all(now - 3600_000) as { id: number; push_receipt: string }[];
    for (const r of rows) {
      try {
        if (await this.d.pager.acknowledged(r.push_receipt)) {
          this.d.db.prepare("UPDATE alerts SET status = 'acked', updated_at = ?, acked_at = ?, snoozed_until = NULL WHERE id = ? AND status = 'open'").run(now, now, r.id);
          log.info("alert: acknowledged on the pager", { id: r.id });
          this.changed();
          void this.d.record(`The owner acknowledged alert #${r.id} in Pushover.`).catch(() => {});
        }
      } catch (e) {
        log.warn("alert: receipt check failed", { id: r.id, error: String(e) });
      }
    }
  }

  /** Acknowledge one alert, or every open urgent/critical alert. Returns the ids acked. */
  ack(id?: number): number[] {
    const rows = (
      id
        ? this.d.db.prepare("SELECT id FROM alerts WHERE id = ? AND status = 'open'").all(id)
        : this.d.db.prepare("SELECT id FROM alerts WHERE status = 'open' AND severity IN ('urgent','critical') AND sends > 0").all()
    ) as { id: number }[];
    const now = this.now();
    const upd = this.d.db.prepare("UPDATE alerts SET status = 'acked', updated_at = ?, acked_at = ?, snoozed_until = NULL WHERE id = ?");
    for (const r of rows) upd.run(now, now, r.id);
    this.cancelPages(rows.map((r) => r.id));
    if (rows.length) this.changed();
    return rows.map((r) => r.id);
  }

  /**
   * Pause an open alert's repeats until `until` (UTC ms). Only an open alert that is sent at all
   * (not info) can be snoozed, and only into the future. Returns the alert as it now stands, or
   * why it couldn't.
   */
  snooze(id: number, until: number): AlertRow | { error: string } {
    const a = this.get(id);
    if (!a) return { error: `there's no alert #${id}` };
    if (a.status !== "open") return { error: `alert #${id} is already ${a.status === "acked" ? "acknowledged" : "resolved"}` };
    if (a.severity === "info") return { error: `alert #${id} is info only; it doesn't repeat` };
    const now = this.now();
    if (!(until > now)) return { error: "a snooze has to end in the future" };
    this.d.db.prepare("UPDATE alerts SET snoozed_until = ?, updated_at = ? WHERE id = ? AND status = 'open'").run(until, now, id);
    log.info("alert: snoozed", { id, minutes: Math.round((until - now) / 60_000) });
    this.changed();
    return this.get(id)!;
  }

  /** Acked in Signal or the dash: stop the phone's emergency repeats as well. */
  private cancelPages(ids: number[]): void {
    const pager = this.d.pager;
    if (!pager?.cancel || !ids.length) return;
    const rows = this.d.db.prepare(`SELECT push_receipt FROM alerts WHERE id IN (${ids.map(() => "?").join(",")}) AND push_receipt IS NOT NULL`).all(...ids) as { push_receipt: string }[];
    for (const r of rows) void pager.cancel(r.push_receipt).catch((e) => log.warn("alert: page cancel failed", { error: String(e) }));
  }

  /** The condition behind this key cleared: close it, so a future occurrence alerts afresh. */
  resolve(key: string): number[] {
    const rows = this.d.db.prepare("SELECT id FROM alerts WHERE key = ? AND status IN ('open','acked')").all(key) as { id: number }[];
    const upd = this.d.db.prepare("UPDATE alerts SET status = 'resolved', updated_at = ? WHERE id = ?");
    for (const r of rows) upd.run(this.now(), r.id);
    this.cancelPages(rows.map((r) => r.id));
    if (rows.length) this.changed();
    return rows.map((r) => r.id);
  }

  recent(hours: number, minSeverity: Severity = "info"): AlertRow[] {
    return (this.d.db.prepare("SELECT * FROM alerts WHERE created_at > ? ORDER BY id DESC LIMIT 200").all(this.now() - hours * 3600_000) as unknown as AlertRow[]).filter(
      (a) => RANK[a.severity as Severity] >= RANK[minSeverity],
    );
  }
}

/** Recognise an acknowledgement: "ack", "ack 12", "ack #12", "acked". */
export function parseAck(text: string): { id?: number } | undefined {
  const m = /^\s*ack(?:ed|nowledged?)?\s*(?:#?(\d+))?\s*[.!]?\s*$/i.exec(text);
  if (!m) return undefined;
  return { id: m[1] ? Number(m[1]) : undefined };
}

/**
 * Pushover emergency priority: on iOS this can be a Critical Alert that ignores the
 * mute switch and Do Not Disturb, and it repeats every minute for up to an hour until
 * acknowledged. The text is deliberately generic; details stay in Signal.
 */
export class PushoverPager implements Pager {
  constructor(private token: string, private user: string) {}
  async page(id: number, _title: string, message = `Critical alert #${id}. Check Signal.`): Promise<string> {
    const body = new URLSearchParams({
      token: this.token,
      user: this.user,
      title: "Mormo",
      message,
      priority: "2",
      retry: "60",
      expire: "3600",
      sound: "persistent",
    });
    const res = await fetch("https://api.pushover.net/1/messages.json", { method: "POST", body, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`pushover HTTP ${res.status}`);
    return String(((await res.json()) as { receipt?: string }).receipt ?? "");
  }

  async cancel(receipt: string): Promise<void> {
    if (!/^[A-Za-z0-9]{20,40}$/.test(receipt)) return;
    const res = await fetch(`https://api.pushover.net/1/receipts/${receipt}/cancel.json`, { method: "POST", body: new URLSearchParams({ token: this.token }), signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`pushover cancel HTTP ${res.status}`);
  }

  async acknowledged(receipt: string): Promise<boolean> {
    if (!/^[A-Za-z0-9]{20,40}$/.test(receipt)) return false;
    const res = await fetch(`https://api.pushover.net/1/receipts/${receipt}.json?token=${encodeURIComponent(this.token)}`, { signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`pushover receipt HTTP ${res.status}`);
    return ((await res.json()) as { acknowledged?: number }).acknowledged === 1;
  }
}
