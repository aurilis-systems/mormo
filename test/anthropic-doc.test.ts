import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { TOOLS } from "../src/tools/index.js";
import { inScope } from "../src/agent/legal.js";
import type { Config } from "../src/config.js";

// docs/anthropic-integration.md describes the code; these keep its claims from drifting away
// from it, and keep private details out of a doc that may be shared.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DOC = "docs/anthropic-integration.md";
const doc = readFileSync(join(ROOT, DOC), "utf8");
const headings = doc.split("\n## ").map((s) => s.split("\n")[0]!);
const SERVER_TOOLS = new Set(["web_search", "web_fetch", "advisor"]);

/** The tool tables of section 5: one row per tool, columns tool, approval, legal check, kind. */
function toolRows(): Map<string, { approval: string; legal: string; kind: string }> {
  const start = doc.indexOf("\n## 5.");
  const section = doc.slice(start, doc.indexOf("\n## ", start + 1));
  const rows = new Map<string, { approval: string; legal: string; kind: string }>();
  for (const m of section.matchAll(/^\| `([a-z_]+)` \| ([^|]+) \| ([^|]+) \| ([^|]+) \|$/gm)) {
    assert.ok(!rows.has(m[1]!), `${m[1]} is listed twice`);
    rows.set(m[1]!, { approval: m[2]!.trim(), legal: m[3]!.trim(), kind: m[4]!.trim() });
  }
  return rows;
}

test("anthropic doc: plain words first, sections 1 to 7 in order, recommendations last", () => {
  assert.match(headings[1] ?? "", /^In plain words/);
  assert.ok(doc.indexOf("`") > doc.indexOf("\n## ", doc.indexOf("## In plain words") + 1), "no code before the plain part ends");
  const numbered = headings.map((h) => /^(\d+)\./.exec(h)?.[1]).filter(Boolean).map(Number);
  assert.deepEqual(numbered, [1, 2, 3, 4, 5, 6, 7]);
  assert.match(headings.at(-1)!, /^Recommended hardening/);
  assert.match(doc.slice(doc.lastIndexOf("\n## ")), /\n1\. /, "the recommendations are numbered");
});

test("anthropic doc: every tool is in the tables, and every row is a real tool", () => {
  const rows = toolRows();
  for (const t of TOOLS) assert.ok(rows.has(t.name), `${t.name} is missing from section 5`);
  const names = new Set(TOOLS.map((t) => t.name));
  for (const name of rows.keys()) assert.ok(names.has(name), `section 5 lists ${name}, which isn't a tool`);
  for (const s of SERVER_TOOLS) assert.match(doc, new RegExp(`\`${s}\``), `server tool ${s} isn't mentioned`);
});

test("anthropic doc: approval, owner-only and legal-check columns match the code", () => {
  const rows = toolRows();
  // Inputs that put every conditionally checked tool in scope (an outside recipient, attendees, Google
  // notifying them, a public file, a bot start), so "—" in the column means never checked.
  const cfg = { imap: [] } as unknown as Config;
  const probe = { to: ["someone@example.invalid"], attendees: ["a"], __notify: true, public: true, action: "start" };
  for (const t of TOOLS) {
    const r = rows.get(t.name)!;
    assert.equal(r.approval !== "—", !!t.confirm, `${t.name}: approval column "${r.approval}" vs confirm in code`);
    assert.equal(/owner-direct only/.test(r.kind), !!t.ownerOnly, `${t.name}: owner-direct marking vs ownerOnly in code`);
    assert.equal(r.legal !== "—", inScope(cfg, t.name, probe), `${t.name}: legal column "${r.legal}" vs inScope`);
    if (t.readsPrivateData) assert.match(r.kind, /private/, `${t.name} reads private data`);
    if (/read-only/.test(r.kind)) assert.ok(!t.confirm, `${t.name} is called read-only but can need approval`);
  }
});

test("anthropic doc: cited source files exist", () => {
  for (const m of doc.matchAll(/`((?:src|test|deploy|scripts)\/[\w./-]+\.(?:ts|sh|service))`/g)) {
    assert.ok(existsSync(join(ROOT, m[1]!)), `${DOC} cites ${m[1]}, which doesn't exist`);
  }
  for (const f of ["docs/approvals.md", "docs/setup.md", "config.example.toml"]) if (doc.includes(f)) assert.ok(existsSync(join(ROOT, f)));
});

test("anthropic doc: no keys, links with tokens, addresses or phone numbers", () => {
  // assert.ok rather than doesNotMatch, and no match in the message: a failure names the kind of
  // problem without printing the doc, or the secret, into a test log.
  const banned: [RegExp, string][] = [
    [/sk-ant/i, "API key prefix"],
    [/ANTHROPIC_API_KEY=[^`\s]/, "a key value"],
    [/[\w.+-]+@[\w-]+\.[\w.]+/, "email address"],
    [/\+\d[\d ()-]{8,}\d/, "phone number"],
    [/[?&](sig|token|key|k|t)=/i, "signed link"],
    [/https?:\/\//, "a URL (hosts are named, not linked)"],
    [/\b0x[0-9a-fA-F]{40}\b/, "wallet address"],
  ];
  for (const [re, what] of banned) assert.ok(!re.test(doc), `${DOC} contains ${what}`);
});
