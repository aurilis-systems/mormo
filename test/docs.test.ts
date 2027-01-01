import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, globSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOLS } from "../src/tools/index.js";

// Only what's wrong whatever the docs say: a link or name that points at nothing, or something
// private in a file that goes to GitHub. Headings, wording and order are free to change
// (CLAUDE.md, "Tests"). Every doc is covered, so a new one needs no test.

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (f: string) => readFileSync(join(ROOT, f), "utf8");
const DOCS = globSync("**/*.md", { cwd: ROOT, exclude: (f) => ["node_modules", "dist"].includes(basename(f)) });
/** Plans and audits describe the code on their date, or code not written yet. */
const DATED = /^docs\/archive\/|-(?:plan|audit|eval|instructions|options)\.md$|\/(?:AUDIT|FEATURES)\.md$/;

/** The #anchors GitHub gives a page's headings: lowercase, punctuation gone, spaces to dashes, repeats numbered. */
function anchors(text: string): Set<string> {
  const out = new Set<string>();
  // A "# comment" in a code block isn't a heading.
  const prose = text.replace(/^ *(```|~~~)[\s\S]*?^ *\1/gm, "");
  for (const [, h] of prose.matchAll(/^#{1,6} +(.+?)[ #]*$/gm)) {
    const slug = h!.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").toLowerCase().replace(/[^\p{L}\p{M}\p{N}_ -]/gu, "").replaceAll(" ", "-");
    let id = slug;
    for (let n = 1; out.has(id); n++) id = `${slug}-${n}`;
    out.add(id);
  }
  return out;
}

test("docs: every local link and image points at a file in the repo, and at a heading it has", () => {
  assert.deepEqual([...anchors("# A & B's `x_y`\n```\n# no\n```\n## Two\n## Two\n")], ["a--bs-x_y", "two", "two-1"]);
  assert.ok(DOCS.includes("README.md") && DOCS.includes("cli/README.md"), "the list should cover the repo");
  for (const doc of DOCS) {
    const text = read(doc);
    for (const [, ref] of [...text.matchAll(/\]\(([^)\s]+)\)/g), ...text.matchAll(/\b(?:src|href)="([^"]+)"/g)]) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(ref!)) continue;
      const [path, anchor] = ref!.split("#") as [string, string?];
      const file = path ? join(dirname(doc), path) : doc;
      assert.ok(existsSync(join(ROOT, file)), `${doc} links to ${ref}, which doesn't exist`);
      if (anchor && file.endsWith(".md")) assert.ok(anchors(read(file)).has(anchor), `${doc} links to ${ref}, but ${file} has no such heading`);
    }
  }
});

test("docs: files, scripts and tools they name exist", () => {
  const npm = Object.keys(JSON.parse(read("package.json")).scripts as object);
  const tools = new Set(TOOLS.map((t) => t.name));
  for (const doc of DOCS.filter((d) => !DATED.test(d))) {
    const text = read(doc);
    for (const [, f] of text.matchAll(/`((?:src|test|deploy|scripts)\/[\w./-]+\.(?:ts|sh|service))`/g)) assert.ok(existsSync(join(ROOT, f!)), `${doc} names ${f}, which doesn't exist`);
    for (const [, s] of text.matchAll(/npm run ([\w:-]+)/g)) assert.ok(npm.includes(s!), `${doc} says npm run ${s}, which isn't a script`);
  }
  for (const doc of ["README.md", "docs/GUIDE.md", "docs/DESIGN.md"])
    for (const [, n] of read(doc).matchAll(/`((?:code|doc|mail|site|share|safe|hotel|secret|task|calendar|wallet|note|reminder|file|page)_[a-z_]+)`/g))
      assert.ok(tools.has(n!), `${doc} names ${n}, which isn't a tool`);
});

test("docs: nothing private", () => {
  // assert.ok, and no match in the message, so a failure doesn't print the secret into a log.
  const banned: [RegExp, string][] = [
    [/sk-ant-[\w-]{8,}|ghp_\w{8,}|xox[bp]-\w+|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|AGE-SECRET-KEY-/, "a key"],
    [/[?&](?:k|sig|token)=[\w-]{8,}/i, "a signed link"],
    [/\/(?:s|(?:bot|app)\/enroll)\/[\w-]{20,}/, "a one-time link"],
    [/\b0x[0-9a-fA-F]{40}\b/, "a wallet address"],
    [/\b(?!git@github\.com|noreply@)[\w.+-]+@(?!(?:[\w-]+\.)*(?:example\.(?:com|org|net)|example|invalid)\b)[\w-]+\.(?:com|org|net|io|me|ch)\b/i, "an email address"],
    [/(?<![\w.])\+\d[\d ()-]{8,}\d/, "a phone number"],
  ];
  for (const doc of DOCS) for (const [re, what] of banned) assert.ok(!re.test(read(doc)), `${doc} contains ${what}`);
});
