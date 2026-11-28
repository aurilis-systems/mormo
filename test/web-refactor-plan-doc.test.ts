import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PORTAL_PATHS } from "../src/portal.js";
import { OWNER_PATH, PORTAL_PATH } from "../src/vaultshare.js";
import { TOOLS } from "../src/tools/index.js";
import { APP_COOKIE, APP_SESSION_TTL, LOGIN_PATH, SECTIONS } from "../src/app.js";

// docs/web-refactor-plan.md inventories every route the pages server answers. These checks tie
// that inventory to the code, so a route added in main.ts or pages.ts fails here until the plan
// lists it. The plan is pushed to GitHub, so they also keep signed links and contact details out.

const root = new URL("../", import.meta.url);
const doc = readFileSync(new URL("docs/web-refactor-plan.md", root), "utf8");
const main = readFileSync(new URL("src/main.ts", root), "utf8");
const pages = readFileSync(new URL("src/pages.ts", root), "utf8");

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/web-refactor-plan.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

/** Each "### Build …" heading with its body, in order. */
function builds(): { title: string; body: string }[] {
  return section(6)
    .split(/\n### (?=Build \d)/)
    .slice(1)
    .map((b) => ({ title: b.slice(0, b.indexOf("\n")), body: b }));
}

test("the plan has the seven sections the owner asked for", () => {
  for (let n = 1; n <= 7; n++) section(n);
});

test("every prefix route registered in main.ts is in the inventory", () => {
  const inventory = section(1);
  // "/" (the app's home, root only) is checked on its own: stripping its slash leaves nothing.
  const literal = [...main.matchAll(/pages\.route\("([^"]+)"/g)].map((m) => m[1]!).filter((p) => p !== "/");
  assert.ok(literal.length >= 6, "found too few pages.route calls; has the registration changed?");
  for (const p of [...literal, OWNER_PATH, PORTAL_PATH]) assert.ok(inventory.includes(`\`${p.replace(/\/$/, "")}`), `${p} is not in section 1`);
  assert.ok(main.includes('pages.route("/", app)') && inventory.includes("| `/` |"), "the app home at / is not in section 1");
});

test("the app's own paths from #58 are in the inventory", () => {
  const inventory = section(1);
  for (const s of SECTIONS) if (s.path !== "/") assert.ok(inventory.includes(`\`${s.path}\``), `${s.path} is not in section 1`);
  assert.ok(inventory.includes(`\`${LOGIN_PATH}\``), `${LOGIN_PATH} is not in section 1`);
  assert.ok(inventory.includes("`/app/enroll/<token>`"));
  // The passkey store no longer depends on the node, and the plan says so.
  assert.match(inventory, /`Passkeys`[\s\S]*no longer/);
});

test("every built-in path of the pages server is in the inventory", () => {
  const inventory = section(1);
  const builtIn = [...pages.matchAll(/url\.pathname (?:===|\.startsWith\() ?"([^"]+)"/g)].map((m) => m[1]!);
  for (const p of [...builtIn, "/f/", "/p/"]) assert.ok(inventory.includes(`\`${p.replace(/\/$/, "")}`), `${p} is not in section 1`);
});

test("tools named in the inventory exist", () => {
  const names = new Set(TOOLS.map((t) => t.name));
  const named = [...section(1).matchAll(/`([a-z]+_[a-z_]+)`/g)].map((m) => m[1]!).filter((n) => /^(app|ops|report|price|brief|activity|code|doc|page|file|vault|bot|portal|secret|share|site)_/.test(n));
  assert.ok(named.length > 10);
  assert.ok(named.includes("app_passkey_link"), "the app_passkey_link tool from #58 is not in section 1");
  for (const n of named) assert.ok(names.has(n), `${n} is not a tool`);
});

test("the plan keeps bort's portal paths exactly as they are", () => {
  // The plan relies on /ops staying an exact match, so /ops/status never reaches a portal user.
  assert.ok(PORTAL_PATHS.some((p) => p.test("/ops")) && !PORTAL_PATHS.some((p) => p.test("/ops/status")));
  for (const p of ["/", "/app/ops", "/app/ops/status", "/app/work/changes", "/app/library/briefs", "/app/money/bot/", "/ops/status"])
    assert.ok(!PORTAL_PATHS.some((r) => r.test(p)), `${p} would be open to the portal`);
  assert.match(section(3), /PORTAL_PATHS/);
});

test("the plan describes the session #58 actually ships", () => {
  const s = section(3);
  assert.ok(s.includes(APP_COOKIE), "names the cookie");
  assert.ok(s.includes("SameSite=Lax"));
  assert.equal(APP_SESSION_TTL, 30 * 86400_000);
  assert.match(s, /30 days/);
});

test("the #49 section names every file #49 changed", () => {
  const s = section(5);
  for (const f of ["src/db.ts", "src/live.ts", "src/stats.ts", "src/status-page.ts", "src/tools/ops.ts"]) assert.ok(s.includes(f), `${f} missing from section 5`);
});

test("the builds are 1 (done in #58), 1b, ops, library, work and retiring old routes", () => {
  const b = builds();
  assert.equal(b.length, 6, `expected 6 builds, found ${b.length}`);
  for (const { title, body } of b) for (const k of ["Scope:", "Files:", "Tests:", "Risks:"]) assert.ok(body.includes(`**${k}**`), `${title} has no ${k}`);
  const [one, oneB, ops, library, work, retire] = b.map((x) => x.title);
  assert.match(one!, /^Build 1:.*shell.*login.*nav.*done.*#58/i);
  assert.match(oneB!, /^Build 1b:.*live home.*redirects.*follow-ups dedupe/i);
  assert.match(ops!, /^Build 2:.*ops.*#49.*phone/i);
  assert.match(library!, /^Build 3:.*library/i);
  assert.match(work!, /^Build 4:.*work/i);
  assert.match(retire!, /^Build 5:.*retire old routes/i);
});

test("the eight open questions stay, with what #58 settled noted", () => {
  const s = section(7);
  for (let n = 1; n <= 8; n++) assert.match(s, new RegExp(`\\n${n}\\. `), `question ${n} is missing`);
  assert.doesNotMatch(s, /\n9\. /);
  assert.match(s, /#58 settled 30 days/);
  assert.match(s, /#58 settled that sections live at `\/app\/\*`/);
  assert.match(s, /SameSite=Lax/);
});

test("no signed links, tokens or contact details", () => {
  assert.doesNotMatch(doc, /[?&]k=[A-Za-z0-9_-]{8,}/, "a signed link");
  assert.doesNotMatch(doc, /\/(?:s|bot\/enroll|app\/enroll)\/[A-Za-z0-9_-]{20,}/, "a one-time token");
  assert.doesNotMatch(doc, /\/[pf]\/[A-Za-z0-9_-]{22}\b/, "a page or file slug");
  assert.doesNotMatch(doc, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i, "an email address");
  assert.doesNotMatch(doc, /\+?\d[\d ()-]{8,}\d/, "a phone number");
  assert.doesNotMatch(doc, /0x[0-9a-fA-F]{40}/, "a wallet address");
});
