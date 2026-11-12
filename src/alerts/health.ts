import { existsSync, readFileSync, statSync } from "node:fs";
import { connect } from "node:net";
import type { DB } from "../db.js";
import type { Alerts, Severity } from "./alerts.js";
import { kvGet, kvSet } from "../db.js";

// Downtime, from two directions:
// - Mormo's own dependencies, checked every 5 minutes. Two failures in a row alert
//   (urgent), and recovery closes the alert with a notice.
// - Findings from pasiphae-watch (ganymede's minute-by-minute node/site/service
//   watcher), which writes its confirmed problems to /run/pasiphae-watch/problems.json.
//   They join the same pipeline, so there's one place to ack.

export interface HealthCheck {
  name: string;
  label: string;
  run: () => Promise<void>;
}

export function tcpCheck(host: string, port: number, timeoutMs = 5000): () => Promise<void> {
  return () =>
    new Promise((resolve, reject) => {
      const s = connect({ host, port });
      const t = setTimeout(() => {
        s.destroy();
        reject(new Error(`no answer on ${host}:${port}`));
      }, timeoutMs);
      s.once("connect", () => {
        clearTimeout(t);
        s.end();
        resolve();
      });
      s.once("error", (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
}

export function httpCheck(url: string, init?: RequestInit): () => Promise<void> {
  return async () => {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
  };
}

const FAILS_TO_ALERT = 2;

export class Health {
  private last = 0;
  private lastWatch = 0;

  constructor(
    private db: DB,
    private alerts: Alerts,
    private checks: HealthCheck[],
    private watchFile = "/run/pasiphae-watch/problems.json",
  ) {}

  async poll(): Promise<void> {
    const now = Date.now();
    if (now - this.last >= 5 * 60_000) {
      this.last = now;
      await this.runChecks();
    }
    if (now - this.lastWatch >= 60_000) {
      this.lastWatch = now;
      await this.ingestWatch();
    }
  }

  private async runChecks(): Promise<void> {
    for (const c of this.checks) {
      const key = `health.fails.${c.name}`;
      let error: string | undefined;
      try {
        await c.run();
      } catch (e) {
        error = e instanceof Error ? e.message : String(e);
      }
      const fails = Number(kvGet(this.db, key) ?? 0);
      if (!error) {
        kvSet(this.db, key, "0");
        if (fails >= FAILS_TO_ALERT) await this.resolve(`health:${c.name}`, `${c.label} is working again`);
        continue;
      }
      kvSet(this.db, key, String(fails + 1));
      if (fails + 1 >= FAILS_TO_ALERT)
        await this.alerts.raise({
          source: "health",
          key: `health:${c.name}`,
          severity: "urgent",
          title: `${c.label} is down`,
          detail: `Failing since about ${(fails + 1) * 5} minutes ago: ${error.slice(0, 200)}`,
        });
    }
  }

  private async resolve(key: string, title: string): Promise<void> {
    if (!this.alerts.resolve(key).length) return;
    await this.alerts.raise({ source: "health", key: `${key}:ok:${Date.now()}`, severity: "notify", title, detail: "Resolved." });
  }

  /** pasiphae-watch's confirmed problems: { updated, problems: { key: [priority, text] } }. */
  private async ingestWatch(): Promise<void> {
    if (!existsSync(this.watchFile)) return;
    if ((Date.now() - statSync(this.watchFile).mtimeMs) / 60_000 <= 10) await this.resolve("watch-stale", "pasiphae-watch is reporting again");
    // A stale file means the watcher itself stopped; say so once rather than trusting old data.
    const ageMin = (Date.now() - statSync(this.watchFile).mtimeMs) / 60_000;
    if (ageMin > 10) {
      await this.alerts.raise({
        source: "pasiphae-watch",
        key: "watch-stale",
        severity: "notify",
        title: "pasiphae-watch hasn't reported in a while",
        detail: `Its status file is ${Math.round(ageMin)} minutes old; the node and site checks may not be running.`,
      });
      return;
    }
    let data: { problems?: Record<string, [string, string]> };
    try {
      data = JSON.parse(readFileSync(this.watchFile, "utf8"));
    } catch {
      return;
    }
    const current = data.problems ?? {};
    const map: Record<string, Severity> = { urgent: "urgent", high: "urgent", default: "notify", low: "info" };
    for (const [k, v] of Object.entries(current)) {
      if (!Array.isArray(v) || typeof v[1] !== "string") continue; // malformed entry: skip, don't abort the ingest
      const [priority, text] = v as [string, string];
      // Wallet and Aave checks are Mormo's own job now (with more detail); skip the watcher's copies.
      if (k.startsWith("health.") || k === "wallet-read") continue;
      await this.alerts.raise({ source: "pasiphae-watch", key: `watch:${k}`, severity: map[priority] ?? "notify", title: String(text).slice(0, 160), detail: "Reported by pasiphae-watch on ganymede." });
    }
    // Anything that was open and is no longer reported has cleared.
    const open = this.db.prepare("SELECT DISTINCT key FROM alerts WHERE source = 'pasiphae-watch' AND status IN ('open','acked') AND key LIKE 'watch:%'").all() as { key: string }[];
    for (const o of open) {
      const k = o.key.slice("watch:".length);
      if (!(k in current)) await this.resolve(o.key, "Resolved: " + (this.db.prepare("SELECT title FROM alerts WHERE key = ? ORDER BY id DESC LIMIT 1").get(o.key) as { title: string }).title);
    }
  }
}
