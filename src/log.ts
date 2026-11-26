// One JSON line per event, for journald. Never log message bodies or email content.
export type Level = "debug" | "info" | "warn" | "error";

export interface LogLine {
  t: string;
  level: Level;
  msg: string;
  fields?: Record<string, unknown>;
}

// The last lines, in memory only, for the ops page's log tail (which redacts them again on the
// way out: a field logged by mistake still never reaches the page).
const RING_SIZE = 500;
const ring: LogLine[] = [];

/** Newest last. */
export function recentLogs(max = RING_SIZE): LogLine[] {
  return ring.slice(-max);
}

function emit(level: Level, msg: string, fields?: Record<string, unknown>): void {
  if (level === "debug" && !process.env.MORMO_DEBUG) return;
  const t = new Date().toISOString();
  ring.push({ t, level, msg, ...(fields ? { fields } : {}) });
  if (ring.length > RING_SIZE) ring.splice(0, ring.length - RING_SIZE);
  const line = JSON.stringify({ t, level, msg, ...fields });
  (level === "error" || level === "warn" ? process.stderr : process.stdout).write(line + "\n");
}

export const log = {
  debug: (m: string, f?: Record<string, unknown>) => emit("debug", m, f),
  info: (m: string, f?: Record<string, unknown>) => emit("info", m, f),
  warn: (m: string, f?: Record<string, unknown>) => emit("warn", m, f),
  error: (m: string, f?: Record<string, unknown>) => emit("error", m, f),
};
