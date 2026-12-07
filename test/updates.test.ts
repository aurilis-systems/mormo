import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { Alerts } from "../src/alerts/alerts.js";
import { Health } from "../src/alerts/health.js";
import { setHostName } from "../src/host.js";

test("mormo-host-update status becomes alerts, once each", async () => {
  setHostName("box");
  const dir = mkdtempSync(join(tmpdir(), "upd-"));
  const db = openDb(dir);
  const sent: string[] = [];
  const alerts = new Alerts({ db, send: async (t) => void sent.push(t), record: async () => {}, quiet: () => false });
  const file = join(dir, "status.json");
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    updated_at: Math.floor(now / 1000) - 3600,
    reboot_required_since: Math.floor(now / 1000) - 40 * 3600,
    unattended: { last_run: 0, errors: [] },
    results: [
      { component: "node", current: "24.22.3", latest: "26.13.1", action: "held", detail: "Node 26 LTS is out" },
      { component: "signal-cli", current: "0.14.10", latest: "0.14.11", action: "failed", detail: "signal-cli didn't come up on 0.14.11; rolled back" },
      { component: "lighthouse", current: "8.3.2", latest: "8.3.3", action: "updated", detail: "" },
      { component: "erigon", current: "3.8.1", latest: "4.0.0", action: "held", detail: "major version: needs a manual upgrade" },
      { component: "caddy", current: "2.11.9", latest: "2.11.9", action: "current", detail: "" },
    ],
  }));
  const h = new Health(db, alerts, [], join(dir, "nope.json"), file);
  await h.ingestUpdates(now);
  await h.ingestUpdates(now);
  const rows = db.prepare("SELECT severity, title FROM alerts ORDER BY id").all() as { severity: string; title: string }[];
  assert.deepEqual(rows.map((r) => `${r.severity}: ${r.title}`), [
    "info: Node.js (Mormo's runtime) 26.13.1 is out",
    "notify: signal-cli update to 0.14.11 failed",
    "info: Lighthouse updated to 8.3.3",
    "notify: Erigon 4.0.0 is out",
    "notify: box needs a reboot it hasn't done",
  ]);
  assert.equal(sent.length, 3, "info stays quiet; each notify sent once");
});
