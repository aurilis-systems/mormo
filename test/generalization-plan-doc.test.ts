import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

// docs/generalization-plan.md scopes making Mormo runnable by anyone. These checks keep its
// file:line references pointing at real lines, tie its fleet section to the kinds config.ts
// accepts today, and keep the owner's contact details, addresses and keys out of it: the plan
// is pushed to GitHub.

const root = new URL("../", import.meta.url);
const doc = readFileSync(new URL("docs/generalization-plan.md", root), "utf8");

/** The text of a numbered "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/generalization-plan.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

test("the plan has the eight sections the owner asked for", () => {
  for (let n = 1; n <= 8; n++) section(n);
});

test("every file:line reference names an existing file and line", () => {
  const refs = [...doc.matchAll(/`((?:src|test)\/[\w./-]+\.ts):(\d+)`/g)];
  assert.ok(refs.length > 50, "the inventory should cite file:line locations");
  for (const [, file, line] of refs) {
    const url = new URL(file!, root);
    assert.ok(existsSync(url), `${file} doesn't exist`);
    const lines = readFileSync(url, "utf8").split("\n").length;
    assert.ok(Number(line) >= 1 && Number(line) <= lines, `${file}:${line} is past the end (${lines} lines)`);
  }
});

test("the inventory covers every category, each with a destination", () => {
  const inv = section(1);
  const dest = section(2);
  for (const c of "ABCDEFGHIJKLMN") {
    assert.match(inv, new RegExp(`\\n### ${c}\\. `), `inventory has no category ${c}`);
    assert.match(dest, new RegExp(`\\| ${c}\\. `), `category ${c} has no destination`);
  }
});

test("the anchors the inventory relies on are still where it says", () => {
  // If one of these moves, the plan's references are stale; update both together.
  const at = (file: string, line: number) => readFileSync(new URL(file, root), "utf8").split("\n")[line - 1] ?? "";
  assert.match(at("src/config.ts", 75), /FLEET_DEFAULT/);
  assert.match(at("src/config.ts", 85), /timezone/);
  assert.match(at("src/config.ts", 267), /never_link/);
  assert.match(at("src/portal.ts", 110), /^export const BORT\b/);
  assert.match(at("src/render.ts", 9), /FONT/);
  assert.match(at("src/alerts/health.ts", 50), /WATCH_FILE/);
  assert.match(at("src/tools/index.ts", 1065), /export const TOOLS/);
  assert.match(at("src/agent/legal.ts", 45), /United States law/);
  assert.match(at("src/ops.ts", 40), /export function privateRequest/);
});

test("the fleet section covers every target kind config.ts accepts, and the owner's targets", () => {
  const config = readFileSync(new URL("src/config.ts", root), "utf8");
  const kinds = [...config.matchAll(/kind: z\.literal\("([a-z]+)"\)/g)].map((m) => m[1]!);
  assert.ok(kinds.length >= 6);
  const fleet = section(3);
  for (const k of kinds) assert.match(fleet, new RegExp("\\| `" + k + "` \\|"), `fleet kind ${k} is not in section 3`);
  for (const k of ["http", "tcp", "systemd", "command"]) assert.match(fleet, new RegExp("\\| `" + k + "` \\|"), `new kind ${k} missing`);
  // His current defaults, as config, so the migration keeps them.
  const defaults = config.slice(config.indexOf("const FLEET_DEFAULT"), config.indexOf("] as const;"));
  for (const [, name] of defaults.matchAll(/name: "([a-z-]+)"/g)) assert.match(fleet, new RegExp(`name = "${name}"`), `${name} isn't in the owner's fleet config`);
});

test("the build plan has 4 to 8 ordered builds, each with done criteria", () => {
  const builds = section(7).split(/\n### (?=Build \d)/).slice(1);
  assert.ok(builds.length >= 4 && builds.length <= 8, `${builds.length} builds`);
  builds.forEach((b, i) => {
    assert.ok(b.startsWith(`Build ${i + 1}.`), `build ${i + 1} is out of order`);
    assert.match(b, /Done when:/, `build ${i + 1} has no done criteria`);
  });
});

test("the plan keeps the security properties and recommends one owner per install", () => {
  const risks = section(8);
  assert.match(risks, /Approvals stay code-checked/);
  assert.match(risks, /PORTAL_PATHS/);
  assert.match(risks, /Untrusted content stays wrapped/);
  assert.match(risks, /recommend one owner per install/i);
  assert.match(section(6), /byte for byte/);
});

test("no signed links, tokens, contact details, addresses or keys", () => {
  assert.doesNotMatch(doc, /[?&]k=[A-Za-z0-9_-]{8,}/, "a signed link");
  assert.doesNotMatch(doc, /\/(?:s|bot\/enroll|app\/enroll)\/[A-Za-z0-9_-]{20,}/, "a one-time token");
  assert.doesNotMatch(doc, /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[a-z]{2,}/i, "an email address");
  assert.doesNotMatch(doc, /\+?\d[\d ()-]{8,}\d/, "a phone number");
  assert.doesNotMatch(doc, /0x[0-9a-fA-F]{40}/, "a wallet address");
  assert.doesNotMatch(doc, /\b(?!127\.0\.0\.1\b)\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/, "an IP address");
  assert.doesNotMatch(doc, /sk-ant-|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|age1[0-9a-z]{20,}/, "a key");
  assert.doesNotMatch(doc, /Example/i, "the portal user's full name");
});
