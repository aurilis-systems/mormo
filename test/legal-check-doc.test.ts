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

test("legal-check doc: every file:line reference points at a line that exists", () => {
  const refs = [...doc.matchAll(/`((?:src|test)\/[\w./-]+|config\.example\.toml):(\d+)(?:-(\d+))?`/g)];
  assert.ok(refs.length > 50, "the doc cites the code");
  for (const [, file, from, to] of refs) {
    const url = new URL(file!, root);
    assert.ok(existsSync(url), `${file} exists`);
    const lines = readFileSync(url, "utf8").split("\n").length;
    const last = Number(to ?? from);
    assert.ok(Number(from) <= last && last <= lines, `${file}:${from}${to ? `-${to}` : ""} is within its ${lines} lines`);
  }
});

test("legal-check doc: main.ts and config refs land on the code they describe", () => {
  // These files grow for unrelated reasons (the CLI socket moved them once, the one time format
  // again), so existence alone doesn't catch a stale ref. Each cited line must still hold what
  // the doc says it holds.
  const at = (file: string, n: number) => readFileSync(new URL(file, root), "utf8").split("\n")[n - 1]!;
  const cited = (ref: string) => assert.ok(doc.includes(`\`${ref}\``), `the doc cites ${ref}`);
  const expect: [string, number, string][] = [
    ["src/main.ts", 81, "loadConfig()"],
    ["src/main.ts", 83, "ANTHROPIC_API_KEY"],
    ["src/main.ts", 199, "new Anthropic()"],
    ["src/main.ts", 200, "classifyMail"],
    ["src/main.ts", 202, "cfg.legal_check.enabled"],
    ["src/main.ts", 699, "the transcript above is the message"],
    ["src/config.ts", 120, "claude-haiku-5-5"],
    ["src/config.ts", 121, "timeout_ms"],
    ["src/config.ts", 364, "MORMO_CONFIG"],
    ["config.example.toml", 50, "claude-haiku-5-5"],
    ["src/agent/agent.ts", 198, "mightBeIllegal(text)"],
    ["src/agent/agent.ts", 216, "legal_check?.enabled === false"],
    ["src/agent/agent.ts", 226, "withTimeout(check(r)"],
    ["src/agent/agent.ts", 553, "Don't retry it"],
    ["src/agent/agent.ts", 576, "note: legalNote"],
    ["src/agent/prompt.ts", 81, "A separate legal check"],
  ];
  for (const [file, n, text] of expect) {
    cited(`${file}:${n}`.replace("src/config.ts:364", "src/config.ts:362-366"));
    assert.ok(at(file, n).includes(text), `${file}:${n} holds ${text}`);
  }
});
