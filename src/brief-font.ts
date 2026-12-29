import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// Berkeley Mono for the brief themes, served by Mormo's own pages server from the copy already
// installed on this machine for render_printout (src/render.ts). Nothing external: the page
// loads it from /briefs/font/<file> on the same tailnet host, the brief CSP allows font-src
// 'self' and nothing else. Without the font installed, the themes fall back to the system mono.

export const FONT_PATH = "/briefs/font/";

// Where fontconfig looks for the mormo user's and the system's fonts.
const DIRS = [join(homedir(), ".local/share/fonts"), join(homedir(), ".fonts"), "/usr/local/share/fonts", "/usr/share/fonts"];
const FILE = /^berkeley[\s_-]*mono.*\.(woff2|woff|otf|ttf)$/i;
const TYPES: Record<string, string> = { woff2: "font/woff2", woff: "font/woff", otf: "font/otf", ttf: "font/ttf" };
const FORMATS: Record<string, string> = { woff2: "woff2", woff: "woff", otf: "opentype", ttf: "truetype" };
// The smaller format wins when a face is installed more than once.
const RANK = ["woff2", "woff", "otf", "ttf"];

export interface FontFile {
  /** What the URL ends in: berkeley-mono-400-normal.woff2. */
  name: string;
  path: string;
  weight: number;
  style: "normal" | "italic";
  ext: string;
}

function weightOf(name: string): number {
  const n = name.toLowerCase();
  if (/variable/.test(n)) return 0;
  if (/(extra|ultra)\s*-?bold|black|heavy/.test(n)) return 800;
  if (/semi\s*-?bold|demi/.test(n)) return 600;
  if (/bold/.test(n)) return 700;
  if (/medium/.test(n)) return 500;
  if (/(extra|ultra)\s*-?light|thin/.test(n)) return 200;
  if (/light/.test(n)) return 300;
  return 400;
}

function scan(dir: string, depth: number, out: string[]): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory() && depth > 0) scan(join(dir, e.name), depth - 1, out);
    else if (e.isFile() && FILE.test(e.name)) out.push(join(dir, e.name));
  }
}

/** The installed Berkeley Mono faces, one file per weight and style, regular to bold only. */
export function findFonts(dirs: string[] = DIRS): FontFile[] {
  const paths: string[] = [];
  for (const d of dirs) scan(d, 3, paths);
  const best = new Map<string, FontFile>();
  for (const path of paths) {
    const file = path.split("/").pop()!;
    const ext = file.split(".").pop()!.toLowerCase();
    const weight = weightOf(file);
    if (![400, 500, 600, 700].includes(weight)) continue;
    const style = /italic|oblique/i.test(file) ? "italic" : "normal";
    const key = `${weight}-${style}`;
    const had = best.get(key);
    if (had && RANK.indexOf(had.ext) <= RANK.indexOf(ext)) continue;
    best.set(key, { name: `berkeley-mono-${key}.${ext}`, path, weight, style, ext });
  }
  return [...best.values()].sort((a, b) => a.name.localeCompare(b.name));
}

let found: FontFile[] | undefined;
const bodies = new Map<string, Buffer>();

/** The faces, looked up once per process. */
export function briefFonts(): FontFile[] {
  return (found ??= findFonts());
}

/** For tests: use these fonts instead of looking. */
export function setBriefFonts(fonts: FontFile[] | undefined): void {
  found = fonts;
  bodies.clear();
}

/** The @font-face rules for the faces found; "" without any. URLs are same-origin paths. */
export function fontFaceCss(fonts: FontFile[] = briefFonts()): string {
  return fonts
    .map((f) => `@font-face{font-family:"Berkeley Mono";src:url("${FONT_PATH}${f.name}") format("${FORMATS[f.ext]}");font-weight:${f.weight};font-style:${f.style};font-display:swap}`)
    .join("");
}

/** A font file by its served name, only from the list found: never a path from the request. */
export function fontFile(name: string): { type: string; body: Buffer } | undefined {
  const f = briefFonts().find((x) => x.name === name);
  if (!f) return undefined;
  let body = bodies.get(name);
  if (!body) {
    try {
      body = readFileSync(f.path);
    } catch {
      return undefined;
    }
    bodies.set(name, body);
  }
  return { type: TYPES[f.ext]!, body };
}
