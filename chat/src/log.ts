// The only place the chat app writes to its log. It takes an event and a reason from fixed lists,
// and numbers, never a string that came from a request, so a message, a username, a token or an
// address can't reach the journal by accident. Error messages aren't logged either: Node's JSON
// and SQLite errors can quote their input. test/chat-app.test.ts checks no other file in
// chat/src writes to the console or stdout.

export type LogEvent = "start" | "stop" | "sweep" | "admin" | "error";

export type LogReason =
  | "http"
  | "admin_socket"
  | "uncaught"
  | "unhandled_rejection"
  | "invite"
  | "revoke"
  | "list"
  | "ban"
  | "unknown_command";

let sink: (line: string) => void = (line) => void process.stdout.write(line + "\n");

/** Tests capture lines here instead of stdout. */
export function setLogSink(f: (line: string) => void): void {
  sink = f;
}

export function log(event: LogEvent, reason?: LogReason, counts: Record<string, number> = {}): void {
  const parts: string[] = [event];
  if (reason) parts.push(reason);
  for (const [k, v] of Object.entries(counts)) {
    if (/^[a-z_]{1,32}$/.test(k) && Number.isFinite(v)) parts.push(`${k}=${v}`);
  }
  sink(parts.join(" "));
}
