import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Mormo's logo files, generated once by design/logo/gen.py and committed. design/ ships next
// to dist/ (and sits next to src/ in a checkout), so the same relative path works for both.

export const LOGO_DIR = fileURLToPath(new URL("../design/logo/", import.meta.url));

/** Mormo's Signal avatar. signal-cli reads it from here, so it must stay outside Mormo's private dirs. */
export const AVATAR = join(LOGO_DIR, "mormo-logo-512.png");

/** The names pages link to, and the file and content type behind each. */
const FILES: Record<string, { file: string; type: string }> = {
  "favicon.ico": { file: "favicon.ico", type: "image/x-icon" },
  "favicon.svg": { file: "mormo-logo-small.svg", type: "image/svg+xml" },
  "apple-touch-icon.png": { file: "mormo-logo-180.png", type: "image/png" },
};

export type Icon = { name: string; type: string; body: Buffer };

/** The icons present in `dir`. A missing file is left out (its link 404s) rather than failing startup. */
export function loadIcons(dir = LOGO_DIR): Map<string, Icon> {
  const out = new Map<string, Icon>();
  for (const [name, { file, type }] of Object.entries(FILES)) {
    const p = join(dir, file);
    if (existsSync(p)) out.set(name, { name, type, body: readFileSync(p) });
  }
  return out;
}

/** A short hash of the icon set, so a new logo lands at a new public path instead of replacing objects. */
export function iconsHash(icons: Map<string, Icon>): string {
  const h = createHash("sha256");
  for (const i of [...icons.values()].sort((a, b) => a.name.localeCompare(b.name))) h.update(i.name).update("\0").update(i.body);
  return h.digest("hex").slice(0, 12);
}

/**
 * Head tags for the icons under `base` (a path ending in "/"). The .ico is the fallback for
 * browsers without SVG favicons; sizes="32x32" keeps Chrome from preferring it over the SVG.
 */
export function iconLinks(base: string): string {
  return `<link rel="icon" href="${base}favicon.ico" sizes="32x32"><link rel="icon" href="${base}favicon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="${base}apple-touch-icon.png">`;
}
