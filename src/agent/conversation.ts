import { tx, type DB } from "../db.js";
import { log } from "../log.js";

// The conversation in Mormo's own format, one row per row of `messages`.
//
// `messages` holds exactly what the model's API sent and got, which is what a running conversation
// must replay byte for byte. But only that vendor's models can read it: signed thinking, encrypted
// search results, its own block types. This table says the same things in words any model, or a
// person, can use, so the history outlives whichever model wrote it.
//
// It is derived: written beside each message, filled in at start for rows without one (an older
// release ran for a while, or FORMAT went up), and never the reason a turn fails. `messages` stays
// the original and is never changed.
//
// Left out: thinking, which is bound to the model that wrote it. What only the vendor can read is
// marked "opaque" rather than dropped silently. Files are named by the vendor's id; their bytes are
// not here.

/** Raise it when `toParts` changes what it writes: every row is then made again at the next start. */
const FORMAT = 1;

export const CONVERSATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS conversation (
  message_id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL,
  role TEXT NOT NULL,
  at INTEGER NOT NULL,
  format INTEGER NOT NULL,
  parts TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS conversation_session ON conversation(session_id, message_id);
`;

export type Part =
  | { t: "text"; text: string; sources?: Source[] }
  /** A web page: a search hit, a page that was read (`text`), or what a sentence cites (`quote`). */
  | ({ t: "source"; text?: string } & Source)
  /** `ref` is where the bytes are, e.g. "anthropic:file_123"; `data` is base64 when they came inline. */
  | { t: "file"; kind: "image" | "document"; name?: string; type?: string; ref?: string; data?: string }
  /** `hosted`: the model's vendor ran it (web search, code execution), not Mormo. */
  | { t: "call"; id: string; tool: string; input: unknown; hosted?: true }
  | { t: "result"; id: string; parts: Part[]; error?: true; hosted?: true }
  | { t: "opaque"; what: string };

interface Source {
  url: string;
  title?: string;
  date?: string;
  quote?: string;
}

type Json = Record<string, any>;
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/** Without the keys that have nothing to say. */
const lean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
const text = (s: string): Part => ({ t: "text", text: s });

function file(b: Json): Part {
  const s = (b.source ?? {}) as Json;
  // A text document carries its words inline.
  if (s.type === "text") return text(String(s.data ?? ""));
  return lean({
    t: "file" as const,
    kind: b.type === "image" ? ("image" as const) : ("document" as const),
    name: str(b.title),
    type: str(s.media_type),
    ref: s.file_id ? `anthropic:${s.file_id}` : str(s.url),
    data: s.type === "base64" ? str(s.data) : undefined,
  });
}

/** What a vendor-run tool gave back. */
function hosted(b: Json): Part {
  const c = b.content as Json | Json[];
  const done = (parts: Part[], error = false): Part => lean({ t: "result" as const, id: String(b.tool_use_id), parts, error: error ? (true as const) : undefined, hosted: true as const });
  if (Array.isArray(c)) return done(c.flatMap((r): Part[] => (r.type === "web_search_result" ? [lean({ t: "source" as const, url: String(r.url), title: str(r.title), date: str(r.page_age) })] : parts([r]))));
  if (c?.error_code) return done([text(String(c.error_code))], true);
  if (c?.type === "web_fetch_result") {
    const doc = (c.content ?? {}) as Json;
    const words = doc.source?.type === "text" ? str(doc.source.data) : undefined;
    const page: Part = lean({ t: "source" as const, url: String(c.url), title: str(doc.title), date: str(c.retrieved_at), text: words });
    return done(words === undefined && doc.source ? [page, file(doc)] : [page]);
  }
  if (/code_execution_result$/.test(c?.type ?? "") && "return_code" in c) {
    const out: Part[] = [str(c.stdout), str(c.stderr)].flatMap((s) => (s ? [text(s)] : []));
    if (c.encrypted_stdout) out.push({ t: "opaque", what: "encrypted_stdout" });
    for (const f of (c.content ?? []) as Json[]) if (f.file_id) out.push({ t: "file", kind: "document", ref: `anthropic:${f.file_id}` });
    return done(out, c.return_code !== 0);
  }
  // Viewing or editing a file in the sandbox, and the advisor's answer.
  if (typeof c?.content === "string") return done([text(c.content)]);
  if (typeof c?.text === "string") return done([text(c.text)]);
  if (typeof c?.is_file_update === "boolean") return done([text(c.is_file_update ? "file updated" : "file created")]);
  return done([{ t: "opaque", what: String(c?.type ?? b.type) }]);
}

function parts(blocks: Json[]): Part[] {
  return blocks.flatMap((b): Part[] => {
    switch (b.type) {
      case "text": {
        const sources = ((b.citations ?? []) as Json[]).filter((c) => c.url).map((c) => lean({ url: String(c.url), title: str(c.title), quote: str(c.cited_text) }));
        return [sources.length ? { t: "text", text: b.text, sources } : text(b.text)];
      }
      case "thinking":
      case "redacted_thinking":
        return [];
      case "image":
      case "document":
        return [file(b)];
      case "tool_use":
        return [{ t: "call", id: b.id, tool: b.name, input: b.input }];
      case "server_tool_use":
        return [{ t: "call", id: b.id, tool: b.name, input: b.input, hosted: true }];
      case "tool_result":
        return [lean({ t: "result" as const, id: String(b.tool_use_id), parts: toParts(b.content ?? []), error: b.is_error ? (true as const) : undefined })];
      default:
        return [typeof b.type === "string" && b.type.endsWith("_tool_result") ? hosted(b) : { t: "opaque", what: String(b.type) }];
    }
  });
}

/** One message's content, as the Anthropic API has it, in Mormo's format. */
export function toParts(content: unknown): Part[] {
  return typeof content === "string" ? [text(content)] : parts(content as Json[]);
}

interface Raw {
  id: number;
  session_id: number;
  role: string;
  content: string;
  created_at: number;
}

/** Write one message's row. False, and logged without its content, if it couldn't be converted. */
export function keep(db: DB, m: Raw): boolean {
  try {
    db.prepare("INSERT OR REPLACE INTO conversation(message_id, session_id, role, at, format, parts) VALUES(?, ?, ?, ?, ?, ?)").run(
      m.id,
      m.session_id,
      m.role,
      m.created_at,
      FORMAT,
      JSON.stringify(toParts(JSON.parse(m.content))),
    );
    return true;
  } catch (e) {
    log.warn("conversation: message not converted; its original is kept", { id: m.id, error: e instanceof Error ? e.name : "error" });
    return false;
  }
}

/** Make the rows that are missing or in an older format. Returns how many it wrote. */
export function catchUp(db: DB): number {
  const next = db.prepare(
    `SELECT m.id, m.session_id, m.role, m.content, m.created_at FROM messages m LEFT JOIN conversation c ON c.message_id = m.id
     WHERE m.id > ? AND (c.message_id IS NULL OR c.format < ?) ORDER BY m.id LIMIT 500`,
  );
  let done = 0;
  for (let after = 0; ; ) {
    const rows = next.all(after, FORMAT) as unknown as Raw[];
    if (!rows.length) return done;
    tx(db, () => rows.forEach((r) => void (keep(db, r) && done++)));
    after = rows.at(-1)!.id;
  }
}

/** A session's messages in Mormo's format, oldest first. One that can't be converted reads as opaque. */
export function conversation(db: DB, sessionId: number): { role: string; at: number; parts: Part[] }[] {
  const rows = db
    .prepare(
      `SELECT m.role, m.created_at AS at, c.parts, CASE WHEN c.parts IS NULL THEN m.content END AS raw
       FROM messages m LEFT JOIN conversation c ON c.message_id = m.id WHERE m.session_id = ? ORDER BY m.id`,
    )
    .all(sessionId) as { role: string; at: number; parts: string | null; raw: string | null }[];
  const fromRaw = (raw: string): Part[] => {
    try {
      return toParts(JSON.parse(raw));
    } catch {
      return [{ t: "opaque", what: "message" }];
    }
  };
  return rows.map((r) => ({ role: r.role, at: r.at, parts: r.parts !== null ? (JSON.parse(r.parts) as Part[]) : fromRaw(r.raw!) }));
}
