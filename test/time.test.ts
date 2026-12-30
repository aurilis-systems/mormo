import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { dayMark, formatTick, formatTime, isoWithOffset, localLabel, setLocalLabel, zoneCity, zoneNote } from "../src/time.js";
import { loadConfig } from "../src/config.js";

// The owner's format: "yyyy-mm-dd HH:MM UTC (HH:MM {City}, local)", with a day marker after the
// local time ("22:09[-1]") only when the local date differs from the UTC date. 24h, never am/pm,
// never a bare time.

const LA = "America/Los_Angeles";

test("formatTime: the owner's example, and a Date works like ms", () => {
  setLocalLabel(LA, "San Diego");
  try {
    const at = Date.UTC(2026, 10, 30, 17, 53);
    assert.equal(formatTime(at, LA), "2026-11-30 17:53 UTC (09:53 San Diego, local)");
    assert.equal(formatTime(new Date(at), LA), "2026-11-30 17:53 UTC (09:53 San Diego, local)");
    // Seconds don't round up into the next minute.
    assert.equal(formatTime(at + 59_999, LA), "2026-11-30 17:53 UTC (09:53 San Diego, local)");
  } finally {
    setLocalLabel(LA, "");
  }
});

test("formatTime: a day marker when the local date differs from the UTC date, either way", () => {
  assert.equal(formatTime(Date.UTC(2026, 11, 30, 3, 9), "America/New_York"), "2026-12-30 03:09 UTC (22:09[-1] New York, local)", "the owner's example");
  assert.equal(formatTime(Date.UTC(2026, 11, 1, 5, 10), { tz: LA, label: "San Diego" }), "2026-12-01 05:10 UTC (21:10[-1] San Diego, local)");
  assert.equal(formatTime(Date.UTC(2026, 10, 30, 17, 53), "Asia/Tokyo"), "2026-11-30 17:53 UTC (02:53[+1] Tokyo, local)");
  // Midnight UTC, and a year rolling over both ways.
  assert.equal(formatTime(Date.UTC(2027, 0, 1, 0, 0), LA), "2027-01-01 00:00 UTC (16:00[-1] Los Angeles, local)");
  assert.equal(formatTime(Date.UTC(2026, 11, 31, 15, 30), "Pacific/Auckland"), "2026-12-31 15:30 UTC (04:30[+1] Auckland, local)");
  // Month ends, including February's.
  assert.equal(formatTime(Date.UTC(2026, 2, 1, 2, 0), LA), "2026-03-01 02:00 UTC (18:00[-1] Los Angeles, local)");
  assert.equal(formatTime(Date.UTC(2026, 3, 30, 22, 0), "Asia/Tokyo"), "2026-04-30 22:00 UTC (07:00[+1] Tokyo, local)");
  // UTC+14: the widest gap there is, still one day.
  assert.equal(formatTime(Date.UTC(2026, 11, 30, 12, 0), "Pacific/Kiritimati"), "2026-12-30 12:00 UTC (02:00[+1] Kiritimati, local)");
});

test("dayMark: from calendar dates, not the hour gap", () => {
  const NY = "America/New_York";
  assert.equal(dayMark(Date.UTC(2026, 11, 30, 3, 9), NY), "[-1]");
  assert.equal(dayMark(new Date(Date.UTC(2026, 11, 30, 3, 9)), NY), "[-1]", "a Date works like ms");
  assert.equal(dayMark(Date.UTC(2026, 11, 30, 15, 0), NY), "", "same date, no marker");
  assert.equal(dayMark(Date.UTC(2026, 11, 30, 15, 0), "UTC"), "");
  // The same five-hour gap marks one minute and not the next: midnight local decides.
  assert.equal(dayMark(Date.UTC(2026, 11, 30, 4, 59), NY), "[-1]");
  assert.equal(dayMark(Date.UTC(2026, 11, 30, 5, 0), NY), "");
  // DST moves that midnight: 04:30 UTC is 23:30 the day before in EST, 00:30 the same day in EDT.
  assert.equal(formatTime(Date.UTC(2026, 2, 7, 4, 30), NY), "2026-03-07 04:30 UTC (23:30[-1] New York, local)");
  assert.equal(formatTime(Date.UTC(2026, 2, 9, 4, 30), NY), "2026-03-09 04:30 UTC (00:30 New York, local)");
  // And back in the fall: 04:30 UTC is 00:30 EDT on 11-01, then 23:30 EST the day before on 11-02.
  assert.equal(formatTime(Date.UTC(2026, 10, 1, 4, 30), NY), "2026-11-01 04:30 UTC (00:30 New York, local)");
  assert.equal(formatTime(Date.UTC(2026, 10, 2, 4, 30), NY), "2026-11-02 04:30 UTC (23:30[-1] New York, local)");
});

test("formatTime: across DST changes the local hour follows the zone", () => {
  // US spring forward, 2026-03-08 02:00 PST → 03:00 PDT.
  assert.equal(formatTime(Date.UTC(2026, 2, 8, 9, 59), LA), "2026-03-08 09:59 UTC (01:59 Los Angeles, local)");
  assert.equal(formatTime(Date.UTC(2026, 2, 8, 10, 0), LA), "2026-03-08 10:00 UTC (03:00 Los Angeles, local)");
  // US fall back, 2026-11-01: 01:30 happens twice, an hour apart in UTC.
  assert.equal(formatTime(Date.UTC(2026, 10, 1, 8, 30), LA), "2026-11-01 08:30 UTC (01:30 Los Angeles, local)");
  assert.equal(formatTime(Date.UTC(2026, 10, 1, 9, 30), LA), "2026-11-01 09:30 UTC (01:30 Los Angeles, local)");
  // Europe changes on a different day: 2026-03-29 in London.
  assert.equal(formatTime(Date.UTC(2026, 2, 28, 12, 0), "Europe/London"), "2026-03-28 12:00 UTC (12:00 London, local)");
  assert.equal(formatTime(Date.UTC(2026, 2, 29, 12, 0), "Europe/London"), "2026-03-29 12:00 UTC (13:00 London, local)");
  // Half-hour zones.
  assert.equal(formatTime(Date.UTC(2026, 10, 30, 20, 0), "Asia/Kolkata"), "2026-11-30 20:00 UTC (01:30[+1] Kolkata, local)");
});

test("formatTime: label falls back from the option to the configured label to the zone's city", () => {
  const at = Date.UTC(2026, 10, 30, 17, 53);
  assert.equal(zoneCity(LA), "Los Angeles");
  assert.equal(zoneCity("America/Argentina/Buenos_Aires"), "Buenos Aires");
  assert.equal(formatTime(at, LA), "2026-11-30 17:53 UTC (09:53 Los Angeles, local)", "no label: the zone's city");
  setLocalLabel(LA, "  San Diego ");
  try {
    assert.equal(localLabel(LA), "San Diego");
    assert.equal(formatTime(at, LA), "2026-11-30 17:53 UTC (09:53 San Diego, local)", "the configured label, trimmed");
    assert.equal(formatTime(at, { tz: LA, label: "La Jolla" }), "2026-11-30 17:53 UTC (09:53 La Jolla, local)", "an explicit label wins");
    assert.equal(formatTime(at, { tz: LA, label: " " }), "2026-11-30 17:53 UTC (09:53 San Diego, local)", "a blank one doesn't");
    assert.equal(formatTime(at, "America/Denver"), "2026-11-30 17:53 UTC (10:53 Denver, local)", "a label is only for its own zone");
  } finally {
    setLocalLabel(LA, "");
  }
  assert.equal(localLabel(LA), "Los Angeles", "an empty label clears it");
});

test("formatTime: UTC-only mode drops the parens", () => {
  const at = Date.UTC(2026, 10, 30, 17, 53);
  for (const tz of ["UTC", "Etc/UTC", "GMT", "Etc/GMT"]) assert.equal(formatTime(at, tz), "2026-11-30 17:53 UTC", tz);
  assert.equal(zoneNote("UTC"), "UTC");
  assert.equal(zoneNote(LA), "Los Angeles local");
  // London in winter is UTC+0 but still a local zone: it keeps its parens.
  assert.equal(formatTime(at, "Europe/London"), "2026-11-30 17:53 UTC (17:53 London, local)");
});

test("formatTime: 24h only, never am/pm", () => {
  for (let h = 0; h < 24; h++) {
    const s = formatTime(Date.UTC(2026, 5, 15, h, 5), LA);
    assert.match(s, /^\d{4}-\d\d-\d\d \d\d:\d\d UTC \(\d\d:\d\d(\[-1\])? Los Angeles, local\)$/);
    assert.doesNotMatch(s, /[AP]M\b/i);
  }
});

test("tool-input and chart helpers: ISO with offset, compact ticks", () => {
  assert.equal(isoWithOffset(Date.UTC(2026, 11, 1, 15, 30), "America/New_York"), "2026-12-01T10:30:00-05:00");
  assert.equal(isoWithOffset(Date.UTC(2026, 6, 1, 15, 30), "America/New_York"), "2026-07-01T11:30:00-04:00");
  assert.equal(isoWithOffset(Date.UTC(2026, 11, 1, 15, 30), "Asia/Kolkata"), "2026-12-01T21:00:00+05:30");
  assert.equal(isoWithOffset(Date.UTC(2026, 11, 1, 15, 30), "UTC"), "2026-12-01T15:30:00+00:00");
  assert.equal(formatTick(Date.UTC(2026, 11, 1, 5, 10), LA, true), "11-30 21:10");
  assert.equal(formatTick(Date.UTC(2026, 11, 1, 5, 10), LA, false), "2026-11-30");
});

test("config: [owner] timezone and local_label, in one place", () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-time-cfg-"));
  const file = join(dir, "config.toml");
  const was = process.env.MORMO_CONFIG;
  process.env.MORMO_CONFIG = file;
  const at = Date.UTC(2026, 10, 30, 17, 53);
  try {
    writeFileSync(file, `timezone = "America/New_York"\n[channel]\nkind = "console"\n[owner]\ntimezone = "${LA}"\nlocal_label = "San Diego"\n`);
    assert.equal(loadConfig().timezone, LA, "[owner] timezone wins over the top-level one");
    assert.equal(formatTime(at, LA), "2026-11-30 17:53 UTC (09:53 San Diego, local)");

    writeFileSync(file, `timezone = "${LA}"\n[channel]\nkind = "console"\n`);
    assert.equal(loadConfig().timezone, LA, "without [owner], the top-level zone");
    assert.equal(formatTime(at, LA), "2026-11-30 17:53 UTC (09:53 Los Angeles, local)", "and its own city");

    writeFileSync(file, `[channel]\nkind = "console"\n[owner]\ntimezone = "America/San_Diego"\n`);
    assert.throws(() => loadConfig(), /not an IANA time zone/);
  } finally {
    if (was === undefined) delete process.env.MORMO_CONFIG;
    else process.env.MORMO_CONFIG = was;
    setLocalLabel(LA, "");
  }
});

// Every owner-facing time goes through src/time.ts. Anything that formats dates or times by
// locale, or hand-rolls a zone abbreviation or a cut-down ISO string, is a second format.
const FORBIDDEN: [RegExp, string][] = [
  [/toLocale(Date|Time)String\(/, "toLocaleDateString/toLocaleTimeString"],
  [/new Date\([^)]*\)\s*\.toLocaleString\(/, "Date.toLocaleString"],
  [/toLocaleString\([^)]*\b(timeZone|weekday|hour|month|dateStyle|timeStyle)\b/, "toLocaleString with date options"],
  [/Intl\.DateTimeFormat/, "Intl.DateTimeFormat"],
  [/toUTCString\(/, "toUTCString"],
  [/toISOString\(\)\s*\.(replace\(\s*"T"|slice\(0,\s*16\))/, "hand-cut ISO time"],
  [/["'`][^"'`\n]*\b(EST|EDT|PST|PDT|CST|CDT|MST|MDT)\b[^"'`\n]*["'`]/, "zone abbreviation in a string"],
];
// Each with why it isn't an owner-facing time.
const ALLOW: { file: string; match: RegExp; why: string }[] = [
  { file: "src/integrations/mail.ts", match: /`Date: \$\{new Date\(\)\.toUTCString\(\)\}`/, why: "an outgoing email's RFC 5322 Date header, read by mail software" },
  // The app panel shows times in the reader's own zone, which only the browser knows: its client
  // builds the same shape as formatTime there (PANEL_HELPERS, tested against it in app-chat.test.ts).
  { file: "src/app-chat.ts", match: /function zparts\(ms,tz\)\{/, why: "the app panel's browser-side stamp, in formatTime's shape, in the reader's zone" },
  { file: "src/app-chat.ts", match: /function okZone\(z\)\{/, why: "checks a saved zone is one this browser knows; formats nothing" },
  { file: "src/app-chat.ts", match: /function zone\(\)\{/, why: "reads the device's zone name; formats nothing" },
];

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? tsFiles(p) : p.endsWith(".ts") ? [p] : [];
  });
}

test("no stray date/time formatting in src/ outside src/time.ts", () => {
  const root = new URL("..", import.meta.url).pathname;
  const found: string[] = [];
  for (const path of tsFiles(join(root, "src"))) {
    const file = relative(root, path);
    if (file === "src/time.ts") continue;
    readFileSync(path, "utf8")
      .split("\n")
      .forEach((line, i) => {
        for (const [re, what] of FORBIDDEN) {
          if (!re.test(line)) continue;
          if (ALLOW.some((a) => a.file === file && a.match.test(line))) continue;
          found.push(`${file}:${i + 1}: ${what}: ${line.trim().slice(0, 120)}`);
        }
      });
  }
  assert.deepEqual(found, [], "format times with formatTime (src/time.ts), or allowlist the line here with the reason");
});

test("the allowlist has no stale entries", () => {
  const root = new URL("..", import.meta.url).pathname;
  for (const a of ALLOW) assert.match(readFileSync(join(root, a.file), "utf8"), a.match, `${a.file}: ${a.why}`);
});
