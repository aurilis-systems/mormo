import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ASKED, words } from "./places.js";

// Mormo's own index of what things are and where their official site is, from Wikipedia's search dump
// (CC BY-SA): each article's title, other names, opening lines and the website its infobox gives.
// Built by the data worker (worker.ts), only read by Mormo.

export interface Entry {
  title: string;
  summary: string;
  website?: string;
}
export interface Row extends Entry {
  names: string[];
  score: number;
}

/** The official site an article's source gives: the infobox's, or the "Official website" link. */
export function officialSite(source: string): string | undefined {
  const url = (s: string) => {
    const m = /https?:\/\/[^\s|}\]<>"]+/i.exec(s)?.[0] ?? /\{\{\s*(?:url|official (?:url|website))\s*\|\s*(?:1\s*=\s*)?([\w-]+(?:\.[\w-]+)+[^\s|}]*)/i.exec(s)?.[1];
    if (!m) return undefined;
    try {
      const u = new URL(/^https?:/i.test(m) ? m : `https://${m}`);
      return /(^|\.)(wikipedia|wikimedia|wikidata|archive)\.org$/.test(u.hostname) ? undefined : u.href;
    } catch {
      return undefined;
    }
  };
  for (const m of source.matchAll(/^\s*\|\s*(?:website|homepage|url)\s*=([^\n]*)/gim)) {
    const u = url(m[1]!);
    if (u) return u;
  }
  return url(/\{\{\s*official (?:website|url)\s*\|[^}]*\}\}/i.exec(source)?.[0] ?? "");
}

/** One line of the dump as a row, or nothing: a redirect, a list of meanings, or not an article. */
export function article(line: string): Row | undefined {
  // Each article follows a one-line "index" record, and most lines that short are that or a redirect.
  if (line.length < 400 || line.includes('"page_type":"redirect"')) return undefined;
  const d = JSON.parse(line) as { page_type?: string; namespace?: number; title?: string; opening_text?: string; source_text?: string; redirect?: { title: string }[]; popularity_score?: number; incoming_links?: number; template?: string[] };
  if (d.page_type === "redirect" || d.namespace !== 0 || !d.title || !d.opening_text || d.template?.includes("Template:Disambiguation")) return undefined;
  return {
    title: d.title,
    names: [d.title, ...(d.redirect ?? []).map((r) => r.title)].slice(0, 60),
    summary: d.opening_text.slice(0, 700),
    website: officialSite(d.source_text ?? ""),
    score: (d.popularity_score ?? 0) * 1e6 + Math.log10(1 + (d.incoming_links ?? 0)),
  };
}

const NAME_MAX = 8;

export function openReference(file: string): { add: (r: Row) => void; finish: () => number } {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -500000;
    CREATE TABLE entries(id INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, website TEXT);
    CREATE TABLE raw(name TEXT NOT NULL, id INTEGER NOT NULL, score REAL NOT NULL);`);
  const entry = db.prepare("INSERT INTO entries(title, summary, website) VALUES(?, ?, ?)");
  const name = db.prepare("INSERT INTO raw(name, id, score) VALUES(?, ?, ?)");
  let n = 0;
  db.exec("BEGIN");
  return {
    add(r) {
      const id = entry.run(r.title, r.summary, r.website ?? null).lastInsertRowid;
      // An article's own title beats another's redirect of the same name.
      const own = words(r.title).join(" ");
      for (const k of new Set(r.names.map((x) => words(x)).filter((w) => w.length && w.length <= NAME_MAX).map((w) => w.join(" ")))) name.run(k, id, r.score + (k === own ? 5 : 0));
      if (++n % 50_000 === 0) db.exec("COMMIT; BEGIN");
    },
    finish() {
      db.exec(`COMMIT;
        CREATE TABLE names(name TEXT PRIMARY KEY, id INTEGER NOT NULL) WITHOUT ROWID;
        INSERT INTO names SELECT name, id FROM (SELECT name, id, row_number() OVER (PARTITION BY name ORDER BY score DESC) AS n FROM raw) WHERE n = 1;
        DROP TABLE raw;`);
      db.exec("VACUUM");
      db.close();
      return n;
    },
  };
}

/** Beside what ASKED covers: words that ask for a thing's official side. */
const OFFICIAL = new Set("customer service support help line helpline homepage page url main general inquiries info information us usa who what whats".split(" "));

export class Reference {
  constructor(private file: string) {}

  /** The thing a query is plainly about: its whole name starts the query, and the rest only asks for its site, phone, hours or the like. */
  find(query: string): Entry | undefined {
    if (!existsSync(this.file)) return undefined;
    let ws = words(query);
    while (ws.length > 1 && /^(what|whats|who|whos|is|was|are|a|an)$/.test(ws[0]!)) ws = ws.slice(1);
    const db = new DatabaseSync(this.file, { readOnly: true });
    try {
      const get = db.prepare("SELECT e.title, e.summary, e.website FROM names n JOIN entries e ON e.id = n.id WHERE n.name = ?");
      for (let n = Math.min(NAME_MAX, ws.length); n > 0; n--) {
        const name = ws.slice(0, n);
        const rest = ws.slice(n);
        if (name.every((w) => ASKED.has(w))) return undefined;
        if (!rest.every((w) => ASKED.has(w) || OFFICIAL.has(w))) return undefined;
        const r = get.get(name.join(" ")) as { title: string; summary: string; website: string | null } | undefined;
        if (r) return { title: r.title, summary: r.summary, ...(r.website ? { website: r.website } : {}) };
      }
      return undefined;
    } finally {
      db.close();
    }
  }
}
