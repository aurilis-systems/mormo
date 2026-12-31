// What the open chat panel hears as it happens (src/app-chat.ts, /app/chat/stream): that something
// changed, so it fetches now instead of at its next poll, and the reply being written. Memory only.
// Only text the agent has released reaches here (Agent's Shown), and what is stored and sent is
// always the finished reply, so a draft lost, cut off or replaced costs nothing.

export class ChatLive {
  private listeners = new Set<() => void>();
  private current?: { id: number; text: string; doing?: string };
  private seq = 0;

  /** The reply being written, as far as it can be shown. */
  get text(): string | undefined {
    return this.current?.text || undefined;
  }

  /** What Mormo is doing for it, in words, while there is no more text to show. */
  get doing(): string | undefined {
    return this.current?.doing;
  }

  listen(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  /** Something to fetch: a message, typing. */
  changed(): void {
    for (const fn of this.listeners) fn();
  }

  /** The finished reply is in the log, so its draft goes. */
  clear(): void {
    this.current = undefined;
  }

  /** One turn's draft. Turns queue, so ending one never clears the draft of the next. */
  draft(): { show: (text: string, tool?: string) => void; end: () => void } {
    const id = ++this.seq;
    return {
      show: (text, tool) => {
        const doing = tool ? (doingWhat(tool) ?? this.current?.doing ?? "Looking it up") : undefined;
        this.current = text || doing ? { id, text, ...(doing ? { doing } : {}) } : undefined;
        this.changed();
      },
      end: () => {
        if (this.current?.id !== id) return;
        this.current = undefined;
        this.changed();
      },
    };
  }
}

const DOING: [RegExp, string][] = [
  [/^(?:search_web|web_search)$/, "Searching the web"],
  [/^(?:browse_page|web_fetch)$/, "Reading a web page"],
  [/^advisor$/, "Thinking it over"],
  [/^(?:mail|triage|followup)/, "Checking mail"],
  [/^calendar/, "Checking the calendar"],
  [/^(?:doc|vault)/, "Looking through your docs"],
  [/^(?:flight|hotel|trip|travel|booking|jovitrack|credit)/, "Checking travel"],
  [/^weather/, "Checking the weather"],
  [/^news/, "Reading the news"],
  [/^(?:wallet|chain|eth|token|market|price|position|trade|aave|coinbase)/, "Checking wallets and markets"],
  [/^(?:reminder|task|note)/, "Checking reminders and tasks"],
];

/** A tool call in the owner's words: only what kind of thing it is, never its input. Undefined for the code web lookups run in, which starts seconds before the search inside it is named. */
export function doingWhat(tool: string): string | undefined {
  if (/code_execution$/.test(tool)) return undefined;
  return DOING.find(([re]) => re.test(tool))?.[1] ?? "Working on it";
}

/** The part of unfinished markdown that already reads as it will: no open bold, code or link, no half table row. */
export function settled(text: string): string {
  const at = text.lastIndexOf("\n") + 1;
  let line = text.slice(at);
  if (line.startsWith("|")) return text.slice(0, at);
  for (const mark of ["**", "`"]) if (line.split(mark).length % 2 === 0) line = line.slice(0, line.lastIndexOf(mark));
  const open = /\[[^\]]*(?:\](?:\([^)]*)?)?$/.exec(line);
  return text.slice(0, at) + (open ? line.slice(0, open.index) : line);
}
