import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { ASKED, words } from "./places.js";

// Mormo's own copy of the English Wikipedia, from its search dump (CC BY-SA): each article's text, its
// other names, and the official website its infobox gives. Tables and infoboxes aren't in the text, so
// every entry links to the live article. Built by the data worker (worker.ts), only read by Mormo.

export interface Entry {
  title: string;
  /** The live article. */
  article: string;
  summary: string;
  website?: string;
  /** When the copied version was last edited. */
  edited?: string;
}
export interface Row {
  title: string;
  summary: string;
  website?: string;
  edited?: string;
  names: string[];
  score: number;
  /** The article's text, compressed. */
  body: Uint8Array;
}

/** Brackets are written out, or they'd end a Markdown link early. */
export function articleUrl(title: string): string {
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replaceAll(" ", "_")).replace(/%(2F|3A|2C)/g, (c) => decodeURIComponent(c)).replaceAll("(", "%28").replaceAll(")", "%29")}`;
}

/** Far longer than any article; a guard against a damaged entry. */
const TEXT_MAX = 32 * 1024 ** 2;

/** An article's infobox, up to where its braces close. */
function infobox(source: string): string {
  const at = source.search(/\{\{\s*infobox/i);
  if (at < 0) return "";
  let depth = 0;
  for (const m of source.slice(at, at + 40_000).matchAll(/\{\{|\}\}/g)) {
    depth += m[0] === "{{" ? 1 : -1;
    // Citations in it have a website and a url of their own, and those are whoever is cited.
    if (!depth) return source.slice(at, at + m.index).replace(/<ref[^>/]*>[\s\S]*?<\/ref>/gi, "").replace(/\{\{\s*cite[^{}]*\}\}/gi, "");
  }
  return "";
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
  for (const m of infobox(source).matchAll(/^\s*\|\s*(?:website|homepage|url)\s*=([^\n]*)/gim)) {
    const u = url(m[1]!);
    if (u) return u;
  }
  return url(/\{\{\s*official (?:website|url)\s*\|[^}]*\}\}/i.exec(source)?.[0] ?? "");
}

/** One line of the dump as a row, or nothing: a redirect, a list of meanings, or not an article. */
export function article(line: string): Row | undefined {
  // Each article follows a one-line "index" record.
  if (line.startsWith('{"index":') || line.includes('"page_type":"redirect"')) return undefined;
  const d = JSON.parse(line) as { page_type?: string; namespace?: number; title?: string; opening_text?: string; text?: string; timestamp?: string; source_text?: string; redirect?: { title: string }[]; popularity_score?: number; incoming_links?: number; template?: string[] };
  if (d.page_type === "redirect" || d.namespace !== 0 || !d.title || !d.opening_text || d.template?.includes("Template:Disambiguation")) return undefined;
  return {
    title: d.title,
    names: [d.title, ...(d.redirect ?? []).map((r) => r.title)].slice(0, 60),
    summary: d.opening_text.slice(0, 700),
    website: officialSite(d.source_text ?? ""),
    edited: d.timestamp?.slice(0, 10),
    body: zstdCompressSync(Buffer.from(d.text || d.opening_text), { params: { [constants.ZSTD_c_compressionLevel]: 9 } }),
    score: (d.popularity_score ?? 0) * 1e6 + Math.log10(1 + (d.incoming_links ?? 0)),
  };
}

const NAME_MAX = 8;

export function openReference(file: string): { add: (r: Row) => void; finish: () => number } {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA cache_size = -500000;
    CREATE TABLE entries(id INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, website TEXT, edited TEXT, score REAL NOT NULL);
    CREATE TABLE texts(id INTEGER PRIMARY KEY, body BLOB NOT NULL);
    CREATE VIRTUAL TABLE find USING fts5(title, names, summary, content='', tokenize='porter unicode61');
    CREATE TABLE raw(name TEXT NOT NULL, id INTEGER NOT NULL, score REAL NOT NULL);`);
  const entry = db.prepare("INSERT INTO entries(title, summary, website, edited, score) VALUES(?, ?, ?, ?, ?)");
  const text = db.prepare("INSERT INTO texts(id, body) VALUES(?, ?)");
  const fts = db.prepare("INSERT INTO find(rowid, title, names, summary) VALUES(?, ?, ?, ?)");
  const name = db.prepare("INSERT INTO raw(name, id, score) VALUES(?, ?, ?)");
  let n = 0;
  db.exec("BEGIN");
  return {
    add(r) {
      const id = entry.run(r.title, r.summary, r.website ?? null, r.edited ?? null, r.score).lastInsertRowid;
      text.run(id, r.body);
      fts.run(id, r.title, r.names.slice(1).join(" "), r.summary);
      // An article's own title beats another's redirect of the same name.
      const own = words(r.title).join(" ");
      for (const k of new Set(r.names.map((x) => words(x)).filter((w) => w.length && w.length <= NAME_MAX).map((w) => w.join(" ")))) name.run(k, id, r.score + (k === own ? 5 : 0));
      if (++n % 50_000 === 0) db.exec("COMMIT; BEGIN");
    },
    finish() {
      db.exec(`COMMIT;
        CREATE TABLE names(name TEXT PRIMARY KEY, id INTEGER NOT NULL) WITHOUT ROWID;
        INSERT INTO names SELECT name, id FROM (SELECT name, id, row_number() OVER (PARTITION BY name ORDER BY score DESC) AS n FROM raw) WHERE n = 1;
        DROP TABLE raw;
        CREATE INDEX titles ON entries(title);`);
      db.close();
      return n;
    },
  };
}

/** Beside what ASKED covers: words that ask for a thing's official side. */
const OFFICIAL = new Set("customer service support help line helpline homepage page url main general inquiries info information us usa who what whats".split(" "));

type Found = { id: number; title: string; summary: string; website: string | null; edited: string | null };
const COLUMNS = "e.id, e.title, e.summary, e.website, e.edited";
const entryOf = (r: Found): Entry => ({ title: r.title, article: articleUrl(r.title), summary: r.summary, ...(r.website ? { website: r.website } : {}), ...(r.edited ? { edited: r.edited } : {}) });

export class Reference {
  constructor(private file: string) {}

  get ready(): boolean {
    return existsSync(this.file);
  }

  /** Opened for each use: the worker replaces the whole file. */
  private using<T>(f: (db: DatabaseSync) => T): T | undefined {
    if (!this.ready) return undefined;
    const db = new DatabaseSync(this.file, { readOnly: true });
    try {
      return f(db);
    } finally {
      db.close();
    }
  }

  private named(db: DatabaseSync, name: string[]): Found | undefined {
    return db.prepare(`SELECT ${COLUMNS} FROM names n JOIN entries e ON e.id = n.id WHERE n.name = ?`).get(name.join(" ")) as Found | undefined;
  }

  /** The thing a query is plainly about: its whole name starts the query, and the rest only asks for its site, phone, hours or the like. */
  find(query: string): Entry | undefined {
    let ws = words(query);
    while (ws.length > 1 && /^(what|whats|who|whos|is|was|are|a|an)$/.test(ws[0]!)) ws = ws.slice(1);
    return this.using((db) => {
      for (let n = Math.min(NAME_MAX, ws.length); n > 0; n--) {
        const name = ws.slice(0, n);
        if (name.every((w) => ASKED.has(w)) || !ws.slice(n).every((w) => ASKED.has(w) || OFFICIAL.has(w))) return undefined;
        const r = this.named(db, name);
        if (r) return entryOf(r);
      }
      return undefined;
    });
  }

  /** The whole article of this name, or one that redirects to it. */
  read(title: string): (Entry & { text: string }) | undefined {
    return this.using((db) => {
      // The exact title first: "ABBA" and "Abba" are different articles.
      const r = (db.prepare(`SELECT ${COLUMNS} FROM entries e WHERE e.title = ?`).get(title) as Found | undefined) ?? this.named(db, words(title));
      if (!r) return undefined;
      const { body } = db.prepare("SELECT body FROM texts WHERE id = ?").get(r.id) as { body: Uint8Array };
      return { ...entryOf(r), text: zstdDecompressSync(body, { maxOutputLength: TEXT_MAX }).toString("utf8") };
    });
  }

  /** Articles whose title, other names or opening lines have every word, the best known first among close matches. */
  search(query: string, limit = 6): Entry[] {
    const ws = [...new Set(query.normalize("NFKC").toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w && !COMMON.has(w)))].slice(0, 12);
    if (!ws.length) return [];
    return (
      this.using((db) =>
        (db.prepare(`SELECT ${COLUMNS} FROM find f JOIN entries e ON e.id = f.rowid WHERE find MATCH ? ORDER BY bm25(find, 10, 5, 1) - e.score LIMIT ?`).all(ws.map((w) => `"${w}"`).join(" AND "), limit) as Found[]).map(entryOf),
      ) ?? []
    );
  }
}

/** In nearly every article, so they'd only slow a search down. */
const COMMON = new Set("a an and are as at by did do does for from how in is it of on or that the to was were what when where which who why with".split(" "));
