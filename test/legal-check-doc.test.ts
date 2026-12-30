import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Anthropic from "@anthropic-ai/sdk";
import { openDb } from "../src/db.js";
import { checkLegal, inScope } from "../src/agent/legal.js";
import { TOOLS } from "../src/tools/index.js";
import type { Config } from "../src/config.js";

// docs/legal-check.md explains the legal check to the owner. These checks keep it honest: the
// rubric it quotes is the one the code sends, its tool list is the one inScope uses, and every
// file:line it cites still exists.

const root = new URL("../", import.meta.url);
const doc = readFileSync(new URL("docs/legal-check.md", root), "utf8");

/** The text of a "## N." section, up to the next "## ". */
function section(n: number): string {
  const start = doc.indexOf(`\n## ${n}.`);
  assert.ok(start !== -1, `docs/legal-check.md has no section ${n}`);
  const end = doc.indexOf("\n## ", start + 1);
  return doc.slice(start, end === -1 ? undefined : end);
}

test("legal-check doc: the quoted rubric is exactly the system prompt the check sends", async () => {
  const quoted = /```text\n([\s\S]*?)\n```/.exec(section(3));
  assert.ok(quoted, "section 3 quotes the rubric in a text block");
  let system = "";
  const client = {
    messages: {
      parse: async (p: { system: string }) => {
        system = p.system;
        return { stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 }, parsed_output: { verdict: "allow", reason: "" } };
      },
    },
  } as unknown as Anthropic;
  const cfg = { legal_check: { enabled: true, model: "claude-haiku-5-5", timeout_ms: 2000 } } as unknown as Config;
  await checkLegal(cfg, openDb(mkdtempSync(join(tmpdir(), "mormo-legal-doc-"))), client, { request: "hi", kind: "owner" });
  assert.equal(quoted[1], system);
});

test("legal-check doc: the tools it lists are the ones inScope can check", () => {
  const tools = section(4).split("\n### Owner messages")[0]!;
  const names = new Set(TOOLS.map((t) => t.name));
  const listed = new Set([...tools.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]!).filter((n) => names.has(n)));
  // An input that satisfies every per-tool condition, so this asks "can it ever be checked".
  const probe = { to: ["someone@else.example"], attendees: ["a@b.c"], __notify: true, public: true, action: "start" };
  const cfg = { imap: [] } as unknown as Config;
  const scoped = new Set(TOOLS.filter((t) => inScope(cfg, t.name, probe)).map((t) => t.name));
  assert.deepEqual([...listed].sort(), [...scoped].sort());
});

test("legal-check doc: every cited source file exists, with no line numbers", () => {
  const refs = [...doc.matchAll(/`((?:src|test)\/[\w./-]+\.ts)`/g)];
  assert.ok(refs.length > 50, "the inventory should cite the code");
  for (const [, file] of refs) assert.ok(existsSync(new URL(file!, root)), `${file} doesn't exist`);
  assert.doesNotMatch(doc, /\.ts:\d/, "cite the file and name the symbol: line numbers go stale and freeze the code's layout");
});

test("legal-check doc: the code it describes is still in the files it names", () => {
  const has = (file: string, text: string) => assert.ok(readFileSync(new URL(file, root), "utf8").includes(text), `${file} holds ${text}`);
  has("src/config.ts", "MORMO_CONFIG");
  has("config.example.toml", "claude-haiku-5-5");
  for (const t of ["mightBeIllegal(text)", "legal_check?.enabled === false", "withTimeout(check(r)", "Don't retry it", "note: legalNote"]) has("src/agent/agent.ts", t);
  has("src/agent/prompt.ts", "A separate legal check");
});
