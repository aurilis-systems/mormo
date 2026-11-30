import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../src/tools/index.js";

// The docs are read on GitHub and by the owner, so a link or image that points at nothing is a
// visible bug. These check the repo's own references, not prose.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const DOCS = ["README.md", "ISSUES.md", "docs/DESIGN.md", "docs/FEATURES.md", "docs/architecture.md","docs/GUIDE.md", "docs/setup.md", "docs/imessage.md", "docs/ganymede.md", "docs/AUDIT.md", "docs/fix-plan.md", "docs/approvals-audit.md", "docs/SIGNAL.md", "docs/anthropic-integration.md", "docs/concurrency-audit.md"];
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

test("root: only the README, the issues list, config example and build files sit at the top", () => {
  const allowed = new Set(["README.md", "ISSUES.md", "config.example.toml", "package.json", "package-lock.json", "tsconfig.json", ".gitignore"]);
  // Untracked local files (an env file, editor state) aren't the repo's concern, so only check
  // markdown, which is where stray docs end up.
  for (const e of readdirSync(ROOT, { withFileTypes: true })) {
    if (e.isFile() && e.name.endsWith(".md")) assert.ok(allowed.has(e.name), `${e.name} is at the root; docs go in docs/, issues in ISSUES.md`);
  }
  for (const f of allowed) assert.ok(existsSync(join(ROOT, f)), `${f} is missing`);
});

test("ISSUES: each item has a status, a date and what's wanted, and the README points to it", () => {
  const sections = read("ISSUES.md").split(/\n## /).slice(1);
  assert.ok(sections.length >= 5, "the seeded items are there");
  for (const s of sections) {
    const title = s.split("\n")[0]!;
    assert.match(s, /\*\*Status:\*\* (open|parked)\b/, `${title}: no open/parked status`);
    assert.match(s, /\*\*Added:\*\* \d{4}-\d{2}-\d{2}\b/, `${title}: no date`);
    assert.match(s, /\*\*Wanted:\*\*/, `${title}: doesn't say what's wanted`);
  }
  assert.match(read("README.md"), /\[ISSUES\.md\]\(ISSUES\.md\)[^\n]*new issues go there/);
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

test("README: leads with the owner's tagline, covers each area, and names only real tools", () => {
  const readme = read("README.md");
  // The first line of prose after the title is the tagline, kept exactly as the owner wrote it.
  const prose = readme.split("\n").filter((l) => l.trim() && !l.startsWith("<") && !l.startsWith("#"));
  assert.equal(prose[0], "**A self-healing app builder with a human in the loop.**");
  assert.match(prose[1]!, /^Mormo changes its own code when you ask in chat/);
  for (const h of ["What it is", "Features", "Safety model", "Architecture", "How deploys happen", "Setup and development", "Docs"]) {
    assert.match(readme, new RegExp(`\\n## ${h}\\n`), `no ${h} section`);
  }
  // Every script it names exists, and every script in scripts/ is described.
  const scripts = readdirSync(join(ROOT, "scripts"));
  for (const s of scripts) assert.ok(readme.includes(`\`${s}\``), `README doesn't describe scripts/${s}`);
  for (const m of readme.matchAll(/scripts\/([\w.-]+\.(?:sh|ts))/g)) assert.ok(scripts.includes(m[1]!), `README names scripts/${m[1]}, which doesn't exist`);
  // Every npm script it runs exists.
  const npm = Object.keys(JSON.parse(read("package.json")).scripts);
  for (const m of readme.matchAll(/npm run ([\w:-]+)/g)) assert.ok(npm.includes(m[1]!), `README runs npm run ${m[1]}, which isn't a script`);
  // Every doc in docs/ is linked.
  for (const d of readdirSync(join(ROOT, "docs"))) assert.ok(readme.includes(`](docs/${d})`), `README doesn't link docs/${d}`);
  const names = new Set(TOOLS.map((t) => t.name));
  for (const m of readme.matchAll(/`([a-z]+_[a-z_]+)`/g)) assert.ok(names.has(m[1]!), `README names ${m[1]}, which isn't a tool`);
  // The README is public on GitHub.
  assert.doesNotMatch(readme, /[\w.+-]+@[\w-]+\.[\w.]+/, "email address");
  assert.doesNotMatch(readme, /\b0x[0-9a-fA-F]{40}\b/, "wallet address");
  assert.doesNotMatch(readme, /\+?\d[\d ()-]{8,}\d/, "phone number");
  assert.doesNotMatch(readme, /[?&](sig|token|key|k|t)=/i, "signed link");
});

test("GUIDE: tools it names in backticks exist", () => {
  const names = new Set(TOOLS.map((t) => t.name));
  for (const doc of ["docs/GUIDE.md", "docs/DESIGN.md"]) {
    for (const m of read(doc).matchAll(/`([a-z]+_[a-z_]+)`/g)) {
      const n = m[1]!;
      if (/^(code|doc|mail|site|share|safe|hotel|secret|task|calendar|wallet|note|reminder|file|page)_/.test(n))
        assert.ok(names.has(n), `${doc} mentions ${n}, which isn't a tool`);
    }
  }
});
