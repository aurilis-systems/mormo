import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../src/tools/index.js";

// The docs are read on GitHub and by the owner, so a link or image that points at nothing is a
// visible bug. These check the repo's own references, not prose.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DOCS = ["README.md", "DESIGN.md", "FEATURES.md", "docs/GUIDE.md", "docs/setup.md", "docs/imessage.md", "docs/ganymede.md", "docs/AUDIT.md", "docs/SIGNAL.md"];
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");

/** Local targets of markdown links/images and HTML src/href, relative to the doc's folder. */
function localRefs(doc: string): string[] {
  const text = read(doc);
  const refs = [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/\b(?:src|href)="([^"]+)"/g)].map((m) => m[1]!);
  return refs
    .filter((r) => !/^[a-z][a-z0-9+.-]*:/i.test(r) && !r.startsWith("#"))
    .map((r) => join(dirname(doc), r.split("#")[0]!));
}

test("docs: every local link and image points at a file in the repo", () => {
  for (const doc of DOCS) {
    for (const ref of localRefs(doc)) assert.ok(existsSync(join(ROOT, ref)), `${doc} links to ${ref}, which doesn't exist`);
  }
});

test("README: the new logo is the header, and the previous one is kept and mentioned", () => {
  const readme = read("README.md");
  const header = readme.split("\n")[0]!;
  // The committed SVG: the PNGs come from gen.py and aren't in git, so GitHub can't show them.
  assert.match(header, /<img src="design\/logo\/mormo-logo\.svg"/);
  assert.ok(existsSync(join(ROOT, "design/logo.png")), "the old logo file stays");
  assert.ok(existsSync(join(ROOT, "design/logo.svg")));
  assert.match(readme, /<img src="design\/logo\.png"[^>]*alt="Previous Mormo logo"/);
});

test("GUIDE: tools it names in backticks exist", () => {
  const names = new Set(TOOLS.map((t) => t.name));
  for (const doc of ["docs/GUIDE.md", "DESIGN.md"]) {
    for (const m of read(doc).matchAll(/`([a-z]+_[a-z_]+)`/g)) {
      const n = m[1]!;
      if (/^(code|doc|mail|site|share|safe|hotel|secret|task|calendar|wallet|note|reminder|file|page)_/.test(n))
        assert.ok(names.has(n), `${doc} mentions ${n}, which isn't a tool`);
    }
  }
});
