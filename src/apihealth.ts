import Anthropic from "@anthropic-ai/sdk";
import { kvGet, kvSet, type DB } from "./db.js";
import { formatLocal } from "./time.js";
import type { CheckResult } from "./fleet.js";
import { log } from "./log.js";

// Anthropic API health. When calls fail (an unpaid bill, a bad key, an overload), the model
// can't say so, so code does: it texts the owner, queues their messages durably, and replays
// them once a cheap probe call works again. State holds the error class only, never its text,
// since the dashboard, fleet_status and the brief show it.

export const API_QUEUE_SCHEMA = `
CREATE TABLE IF NOT EXISTS api_queue (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  text TEXT NOT NULL,
  blocks TEXT NOT NULL
);
`;

export type ApiErrorClass = "billing" | "auth" | "rate_limit" | "overloaded";

/** What kind of API failure this is; undefined for anything else (a bug, a bad request, a tool error). */
export function classifyApiError(e: unknown): ApiErrorClass | undefined {
  if (e instanceof Anthropic.APIConnectionError) return "overloaded";
  if (!(e instanceof Anthropic.APIError)) return undefined;
  if (/credit balance|billing|payment|usage limits/i.test(e.message)) return "billing";
  if (e.status === 401 || e.status === 403) return "auth";
  if (e.status === 429) return "rate_limit";
  if (e.status === 529 || (e.status !== undefined && e.status >= 500)) return "overloaded";
  return undefined;
}

export const LIMITS = {
  /** Billing and auth don't fix themselves: alert after 2 failed calls or 5 minutes. */
  hardAfterCalls: 2,
  hardAfterMs: 5 * 60_000,
  /** Overload and rate limits usually pass: quiet for 15 minutes. */
  transientAfterMs: 15 * 60_000,
  alertEveryMs: 2 * 3600_000,
  ackEveryMs: 3600_000,
  /** Briefs and tasks missed while down run on recovery if no later than this, else are skipped. */
  catchUpMs: 12 * 3600_000,
  probeMinMs: 30_000,
  probeMaxMs: 10 * 60_000,
};

const REASON: Record<ApiErrorClass, string> = {
  billing: "credit/billing",
  auth: "api key rejected",
  rate_limit: "rate limited",
  overloaded: "anthropic overloaded or unreachable",
};

export interface ApiState {
  class: ApiErrorClass;
  first_failure: number;
  last_failure: number;
  failures: number;
  last_success: number | null;
  alerted_at: number | null;
  acked_at: number | null;
}

export interface Outage {
  from: number;
  to: number;
}

export interface Queued {
  id: number;
  at: number;
  text: string;
  blocks: unknown[];
}

export interface ApiHealthDeps {
  db: DB;
  tz: string;
  /** Plain text to the owner through the channel; never through the model. */
  send: (text: string) => Promise<void>;
  /** One minimal model call; throws as a real call would. */
  probe: () => Promise<void>;
  /** After an outage ends: replay the queue, catch up briefs and tasks. */
  onRecovered?: (o: Outage) => void;
  now?: () => number;
}

/** A missed run due at `due` after an outage: run it now, skip it, or not an outage matter. */
export function catchUp(due: number, now: number, outage: Outage | undefined): "run" | "skip" | undefined {
  // An hour's slack before the first failure: a run that failed as the outage began counts as missed.
  if (!outage || due < outage.from - 3600_000 || due > outage.to) return undefined;
  return now - due <= LIMITS.catchUpMs ? "run" : "skip";
}

/** A payment-failed mail from Anthropic, judged on the sender's domain and the subject/summary. */
export function anthropicPaymentFailed(from: string, text: string): boolean {
  const addr = /<([^>]+)>/.exec(from)?.[1] ?? from;
  return /@(?:[a-z0-9-]+\.)*anthropic\.com\s*$/i.test(addr.trim()) && /payment|charge|card|billing|auto.?reload/i.test(text) && /fail|declin|unsuccessful|could ?n[o']t|unable|paused/i.test(text);
}

export class ApiHealth {
  private now: () => number;
  private nextProbe = 0;
  private probeDelay = LIMITS.probeMinMs;
  private replaying = false;

  constructor(private d: ApiHealthDeps) {
    this.now = d.now ?? (() => Date.now());
  }

  state(): ApiState | undefined {
    const v = kvGet(this.d.db, "api.state");
    return v ? (JSON.parse(v) as ApiState) : undefined;
  }

  private save(s: ApiState | undefined): void {
    kvSet(this.d.db, "api.state", s ? JSON.stringify(s) : "");
  }

  /** The last outage that ended, for catching up briefs and tasks. */
  lastOutage(): Outage | undefined {
    const v = kvGet(this.d.db, "api.last_outage");
    return v ? (JSON.parse(v) as Outage) : undefined;
  }

  /** Any API failure since the last success: model work waits for the probe. */
  down(): boolean {
    return !!this.state();
  }

  /** Bad enough to tell the owner: billing/auth after 2 calls or 5 minutes, anything else after 15. */
  private serious(s: ApiState, now: number): boolean {
    if (s.class === "billing" || s.class === "auth") return s.failures >= LIMITS.hardAfterCalls || now - s.first_failure >= LIMITS.hardAfterMs;
    return now - s.first_failure >= LIMITS.transientAfterMs;
  }

  /** Record a failed call. False (and nothing recorded) when it isn't an API failure. */
  async failure(e: unknown): Promise<boolean> {
    const cls = classifyApiError(e);
    if (!cls) return false;
    const now = this.now();
    const prev = this.state();
    const s: ApiState = prev
      ? { ...prev, class: cls, last_failure: now, failures: prev.failures + 1 }
      : { class: cls, first_failure: now, last_failure: now, failures: 1, last_success: Number(kvGet(this.d.db, "api.last_success") ?? 0) || null, alerted_at: null, acked_at: null };
    this.save(s);
    log.warn("api: call failed", { class: cls, failures: s.failures });
    if (this.serious(s, now) && (!s.alerted_at || now - s.alerted_at >= LIMITS.alertEveryMs)) {
      s.alerted_at = now;
      this.save(s);
      await this.d.send(
        cls === "billing"
          ? "mormo can't reach anthropic (credit/billing). update payment at console.anthropic.com. i'll resume on my own."
          : `mormo can't reach anthropic (${REASON[cls]}) since ${formatLocal(s.first_failure, this.d.tz)}. i'll resume on my own.`,
      );
      await this.ack();
    }
    return true;
  }

  /** A call worked. Ends an outage, with one recovery text if the owner was told about it. */
  async success(): Promise<Outage | undefined> {
    const now = this.now();
    kvSet(this.d.db, "api.last_success", String(now));
    const s = this.state();
    if (!s) return undefined;
    this.save(undefined);
    this.probeDelay = LIMITS.probeMinMs;
    const outage = { from: s.first_failure, to: now };
    kvSet(this.d.db, "api.last_outage", JSON.stringify(outage));
    log.info("api: recovered", { class: s.class, minutes: Math.round((now - s.first_failure) / 60_000) });
    if (s.alerted_at) await this.d.send(`mormo is back: anthropic calls work again (down from ${this.span(outage)}).`);
    this.d.onRecovered?.(outage);
    return outage;
  }

  private span(o: Outage): string {
    return `${formatLocal(o.from, this.d.tz)} to ${formatLocal(o.to, this.d.tz)}`;
  }

  /** Every scheduler tick while down: probe with backoff. True once calls work again. */
  async check(): Promise<boolean> {
    const now = this.now();
    if (!this.down() || now < this.nextProbe) return false;
    try {
      await this.d.probe();
    } catch (e) {
      this.probeDelay = Math.min(this.probeDelay * 2, LIMITS.probeMaxMs);
      this.nextProbe = now + this.probeDelay;
      if (!(await this.failure(e))) log.warn("api: probe failed oddly", { error: e instanceof Error ? e.name : "unknown" });
      return false;
    }
    this.nextProbe = 0;
    await this.success();
    return true;
  }

  // ── The queue of the owner's messages ─────────────────────────────────────────

  queued(): number {
    return (this.d.db.prepare("SELECT COUNT(*) AS n FROM api_queue").get() as { n: number }).n;
  }

  /** Keep an owner message (with its attachment blocks, voice transcripts included) for later. */
  async enqueue(text: string, blocks: unknown[], at = this.now()): Promise<void> {
    this.d.db.prepare("INSERT INTO api_queue(at, text, blocks) VALUES(?, ?, ?)").run(at, text, JSON.stringify(blocks));
    await this.ack();
  }

  /** The canned "got it", at most hourly and only once the outage is worth mentioning. */
  private async ack(): Promise<void> {
    const s = this.state();
    const now = this.now();
    if (!s || !this.queued() || !this.serious(s, now) || (s.acked_at && now - s.acked_at < LIMITS.ackEveryMs)) return;
    this.save({ ...s, acked_at: now });
    await this.d.send(`got it, offline for ${s.class === "billing" ? "api billing" : REASON[s.class]}, will answer when back`);
  }

  /**
   * Answer queued messages oldest first, each removed once answered. The first reply says how long
   * Mormo was down. Stops (keeping the rest) if the API fails again.
   */
  async replay(turn: (q: Queued) => Promise<string>, outage = this.lastOutage()): Promise<number> {
    if (this.replaying) return 0;
    this.replaying = true;
    let n = 0;
    try {
      for (;;) {
        const row = this.d.db.prepare("SELECT id, at, text, blocks FROM api_queue ORDER BY at, id LIMIT 1").get() as { id: number; at: number; text: string; blocks: string } | undefined;
        if (!row) break;
        const q: Queued = { ...row, blocks: JSON.parse(row.blocks) as unknown[] };
        let reply: string;
        try {
          reply = await turn(q);
        } catch (e) {
          if (await this.failure(e)) break;
          reply = `Something went wrong on my end with your message from ${formatLocal(q.at, this.d.tz)}.`;
          log.error("api: queued message failed", { error: e instanceof Error ? e.name : "unknown" });
        }
        this.d.db.prepare("DELETE FROM api_queue WHERE id = ?").run(q.id);
        await this.d.send(n === 0 && outage ? `back online, down from ${this.span(outage)}.\n\n${reply}` : reply);
        n++;
      }
    } finally {
      this.replaying = false;
    }
    return n;
  }

  /** For fleet_status: derived from recorded calls, no extra request. */
  fleetStatus(): CheckResult {
    const s = this.state();
    const now = this.now();
    if (!s) {
      const ok = Number(kvGet(this.d.db, "api.last_success") ?? 0);
      return { status: "up", latency_ms: null, details: ok ? `last call worked ${formatLocal(ok, this.d.tz)}` : "no calls recorded yet" };
    }
    const details = `${REASON[s.class]} since ${formatLocal(s.first_failure, this.d.tz)}; ${s.failures} failed call${s.failures === 1 ? "" : "s"}${this.queued() ? `; ${this.queued()} message(s) queued` : ""}`;
    return { status: this.serious(s, now) ? "down" : "degraded", latency_ms: null, details };
  }
}
