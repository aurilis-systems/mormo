import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { MODES } from "../src/agent/mode.js";
import { TOOLS } from "../src/tools/index.js";

// docs/architecture.md draws Mormo from the code. GitHub renders its Mermaid blocks, and a
// syntax slip there shows as an error box instead of a diagram, so these checks lint what
// they can without a Mermaid parser. They also tie the names in the doc to the code, so a
// renamed file or tool fails here until the diagrams follow, and they keep secrets and signed
// links out of a file that is pushed to GitHub.

const root = new URL("../", import.meta.url);
const doc = readFileSync(new URL("docs/architecture.md", root), "utf8");
const readme = readFileSync(new URL("README.md", root), "utf8");
const blocks = [...doc.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]!);

test("the README links the architecture doc, and there is only one", () => {
  assert.match(readme, /\]\(docs\/architecture\.md\)/);
  // Exact names from the listing: existsSync matches any case on a case-insensitive disk (macOS).
  assert.ok(!readdirSync(root).includes("ARCHITECTURE.md") && !readdirSync(new URL("docs/", root)).includes("ARCHITECTURE.md"));
});

test("there is an overview plus focused diagrams, each with a legend", () => {
  assert.ok(blocks.length >= 3, `expected at least 3 mermaid blocks, found ${blocks.length}`);
  const sections = doc.split(/```mermaid\n[\s\S]*?```/).slice(1);
  for (const after of sections) assert.match(after.slice(0, 200), /\*\*Legend\.\*\*/, "a diagram has no legend under it");
  for (const heading of ["Overview", "Approvals and trust boundaries", "Self-edit pipeline"]) assert.match(doc, new RegExp(`\\n## \\d\\. ${heading}\\n`), `no ${heading} section`);
});

test("mermaid blocks are well formed", () => {
  for (const [i, b] of blocks.entries()) {
    const lines = b.split("\n").map((l) => l.trim()).filter(Boolean);
    assert.match(lines[0]!, /^flowchart (LR|TB|RL|BT)$/, `block ${i}: first line`);
    // Every subgraph is closed, and "end" appears nowhere else as a bare word.
    const opened = lines.filter((l) => /^subgraph\b/.test(l)).length;
    const closed = lines.filter((l) => l === "end").length;
    assert.equal(opened, closed, `block ${i}: subgraph/end mismatch`);
    for (const l of lines) {
      // Quotes and brackets balance on each line; labels are always quoted.
      assert.equal((l.match(/"/g) ?? []).length % 2, 0, `block ${i}: odd quotes in ${l}`);
      const bare = l.replace(/"[^"]*"/g, "");
      for (const [o, c] of [["[", "]"], ["(", ")"], ["{", "}"]] as const) {
        assert.equal(bare.split(o).length, bare.split(c).length, `block ${i}: unbalanced ${o}${c} in ${l}`);
      }
      // A label starting with "/" or "\" is read as a trapezoid or parallelogram shape.
      assert.ok(!/\[\s*"?[/\\]/.test(l), `block ${i}: label starts with a slash in ${l}`);
      // "end" as a node id closes the subgraph instead.
      assert.ok(!/(^|[\s>-])end\s*[[({]/.test(bare), `block ${i}: node named end in ${l}`);
    }
  }
});

test("edges only point at nodes or subgraphs the block defines", () => {
  for (const [i, b] of blocks.entries()) {
    const defined = new Set<string>();
    for (const m of b.matchAll(/^\s*(?:subgraph\s+)?([A-Za-z][\w]*)\s*(?:\[|\(|\{)/gm)) defined.add(m[1]!);
    const bare = b.replace(/"[^"]*"/g, '""').replace(/\|""\|/g, "");
    for (const line of bare.split("\n")) {
      if (!/--|==|-\.|<-/.test(line)) continue;
      const ids = line.replace(/[[({][^\])}]*[\])}]+/g, "").split(/\s*(?:<?-->|<-->|---|-\.->|&)\s*/).map((s) => s.trim()).filter(Boolean);
      for (const id of ids) assert.ok(defined.has(id), `block ${i}: edge uses undefined node "${id}"`);
    }
  }
});

test("source files the doc names exist", () => {
  for (const m of doc.matchAll(/`((?:src|test)\/[\w./-]+\.ts)`/g)) assert.ok(existsSync(new URL(m[1]!, root)), `${m[1]} doesn't exist`);
  for (const m of doc.matchAll(/\]\(([\w./-]+\.md)\)/g)) assert.ok(existsSync(new URL(m[1]!, new URL("docs/", root))), `${m[1]} doesn't exist`);
});

test("tools the doc names exist, and the gating it describes matches the code", () => {
  const byName = new Map(TOOLS.map((t) => [t.name, t]));
  for (const name of ["safe_propose", "share_publish", "site_go_public", "code_change_request", "code_ship", "code_revert"]) {
    assert.ok(doc.includes(name), `doc doesn't mention ${name}`);
    assert.ok(byName.get(name)?.confirm, `${name} is described as approved but has no approval`);
  }
  assert.ok(byName.get("code_change_request")?.ownerOnly, "self-edit requests are described as owner-direct only");
  assert.ok(doc.includes("ownerOnly"));
  for (const mode of MODES) assert.ok(doc.toLowerCase().includes(`${mode} mode`) || doc.includes(`${mode}:`), `mode ${mode} isn't described`);
});

test("hostnames in the doc are the ones the code uses", () => {
  const src = ["src/sites.ts", "src/status-page.ts", "src/config.ts", "docs/DESIGN.md"].map((p) => readFileSync(new URL(p, root), "utf8")).join("\n");
  for (const host of new Set([...doc.matchAll(/[a-z-]+\.pasiphae\.io/g)].map((m) => m[0]))) assert.ok(src.includes(host), `${host} isn't in the code`);
});

test("no secrets, signed links or private addresses", () => {
  assert.doesNotMatch(doc, /https?:\/\//, "URLs (signed links carry tokens) belong in the code, not the diagram");
  assert.doesNotMatch(doc, /[?&](sig|token|key|k|t)=/i);
  assert.doesNotMatch(doc, /\b0x[0-9a-fA-F]{40}\b/, "wallet address");
  assert.doesNotMatch(doc, /\b(?:100\.\d+|192\.168|10)\.\d+\.\d+\.\d+\b/, "IP address");
  assert.doesNotMatch(doc, /\b(sk-ant-|ghp_|xox[bp]-|AKIA)[\w-]+/, "API key");
  assert.doesNotMatch(doc, /[A-Za-z0-9+/_-]{40,}/, "long token-like string");
});
