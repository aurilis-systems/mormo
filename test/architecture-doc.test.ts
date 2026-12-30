import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// GitHub renders the doc's Mermaid blocks, and a syntax slip shows there as an error box instead of
// a diagram, so these lint what they can without a Mermaid parser.

const doc = readFileSync(new URL("../docs/architecture.md", import.meta.url), "utf8");
const blocks = [...doc.matchAll(/```mermaid\n([\s\S]*?)```/g)].map((m) => m[1]!);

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

