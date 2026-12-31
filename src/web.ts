import { readFileSync } from "node:fs";

// The app's browser code and styles, real files in src/web (copied to dist/web by the build). They
// are read once and put in the page itself, scripts by nonce, so a page's CSP loads nothing.
//
// Scripts are plain and share one scope: a page lists the files it needs, in order.

const dir = new URL("./web/", import.meta.url);
const cache = new Map<string, string>();

export function web(name: string): string {
  let s = process.env.MORMO_PREVIEW ? undefined : cache.get(name);
  if (s === undefined) cache.set(name, (s = readFileSync(new URL(name, dir), "utf8")));
  return s;
}

export const webAll = (names: readonly string[]): string => names.map(web).join("\n");
