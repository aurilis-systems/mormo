import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.js";
import { zonedToUtc } from "../src/time.js";
import { Scheduler } from "../src/proactive/scheduler.js";
import { jobs } from "../src/live.js";
import { loadConfig, type Config } from "../src/config.js";

process.env.ANTHROPIC_API_KEY ||= "test-key";
const TZ = "America/New_York";

/** A config as loaded from a config.toml with the given text. */
function configFrom(toml: string): Config {
  const home = mkdtempSync(join(tmpdir(), "mormo-brief-cfg-"));
  writeFileSync(join(home, "config.toml"), `timezone = "${TZ}"\n${toml}\n[channel]\nkind = "console"\n`);
  const saved = { home: process.env.MORMO_HOME, config: process.env.MORMO_CONFIG };
  process.env.MORMO_HOME = home;
  delete process.env.MORMO_CONFIG;
  try {
    return loadConfig();
  } finally {
    if (saved.home === undefined) delete process.env.MORMO_HOME;
    else process.env.MORMO_HOME = saved.home;
    if (saved.config !== undefined) process.env.MORMO_CONFIG = saved.config;
  }
}

/** Run the scheduler's brief check at 08:30 local, past the 08:00 brief time; returns the events it sent. */
async function briefAt0830(cfg: Config): Promise<string[]> {
  const db = openDb(mkdtempSync(join(tmpdir(), "mormo-brief-")));
  const events: string[] = [];
  const agent = {
    async eventTurn(text: string) {
      events.push(text);
      return { reply: "brief", notices: [] };
    },
    recordEvent() {},
  };
  const sched = new Scheduler({
    cfg,
    db,
    agent: agent as never,
    mail: [],
    send: async () => {},
    serial: (fn) => fn(),
    onError: (where, e) => {
      throw new Error(`${where}: ${e}`);
    },
  });
  const now = zonedToUtc(2026, 11, 28, 8, 30, TZ);
  const clock = mock.method(Date, "now", () => now);
  try {
    await (sched as unknown as { brief(): Promise<void> }).brief();
  } finally {
    clock.mock.restore();
  }
  return events;
}

// Runs before any scheduler with the brief on, since the ops page's job list is process-wide.
test("brief: off by default, so no built-in 08:00 brief event fires and none is listed", async () => {
  const cfg = configFrom("");
  assert.equal(cfg.brief.enabled, false);
  assert.deepEqual(await briefAt0830(cfg), []);
  assert.ok(!jobs.list().some((j) => j.name === "brief"), "not on the ops page");
});

test("brief: enabled = false in config.toml, no built-in brief event", async () => {
  assert.deepEqual(await briefAt0830(configFrom("[brief]\nenabled = false\n")), []);
});

test("brief: still fires when turned on explicitly", async () => {
  const events = await briefAt0830(configFrom('[brief]\nenabled = true\ntime = "08:00"\n'));
  assert.equal(events.length, 1);
  assert.match(events[0]!, /^Time for the owner's morning brief\./);
});
