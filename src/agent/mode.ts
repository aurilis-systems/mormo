import type { Config } from "../config.js";
import { kvGet, kvSet, type DB } from "../db.js";

// How Mormo runs its main conversation, switchable from the chat (mode_set) or the app's settings (src/app-mode.ts):
//   standard  config model (Sonnet), consulting the advisor (Opus) for hard things
//   smart     the smart model (Opus) for every turn
//   fast      the fast model (Opus) with fast output: ~2.5x faster at 2x Opus's price
// Smart and fast lapse back to standard after a while unless the owner keeps them on,
// so a forgotten switch can't quietly multiply the bill. Standing tasks always run standard.

export const MODES = ["standard", "smart", "fast"] as const;
export type Mode = (typeof MODES)[number];

/**
 * Rough cost of a turn against standard's. The one source for what the owner is told: mode_set's
 * description and the app's settings both read it.
 */
export const MODE_COST: Record<Mode, number> = { standard: 1, smart: 2, fast: 4 };

export interface ModeState {
  mode: Mode;
  /** ms; absent means until changed. */
  until?: number;
  set_at: number;
}

export interface Setup {
  mode: Mode;
  model: string;
  speed: "standard" | "fast";
  /** Advisor model, or undefined for none. */
  advisor?: string;
}

const KEY = "agent.mode";

export function getMode(db: DB, now: number): ModeState {
  try {
    const s = JSON.parse(kvGet(db, KEY) ?? "null") as ModeState | null;
    if (s && MODES.includes(s.mode) && (s.until === undefined || s.until > now)) return s;
  } catch {
    // A bad value reads as standard.
  }
  return { mode: "standard", set_at: 0 };
}

export function setMode(db: DB, mode: Mode, now: number, hours?: number): ModeState {
  const s: ModeState = { mode, set_at: now, ...(mode !== "standard" && hours ? { until: now + hours * 3600_000 } : {}) };
  kvSet(db, KEY, JSON.stringify(s));
  return s;
}

/**
 * The one way the mode changes, for mode_set and the app alike. `hours`: how long smart or fast
 * lasts, 0 for until changed, omitted for the configured default; standard never lapses.
 */
export function switchMode(db: DB, cfg: Config, mode: Mode, now: number, hours?: number): { before: ModeState; after: ModeState; setup: Setup } {
  const before = getMode(db, now);
  const h = mode === "standard" ? undefined : hours ?? cfg.mode_default_hours;
  const after = setMode(db, mode, now, h || undefined);
  return { before, after, setup: setupFor(cfg, mode) };
}

/** Models the Claude API runs with fast output. It refuses the setting on any other, Opus 5.6 included. */
const FAST_OUTPUT = new Set(["claude-opus-5-5", "claude-fable-5-2"]);

export function setupFor(cfg: Config, mode: Mode): Setup {
  const model = mode === "standard" ? cfg.model : mode === "fast" ? cfg.fast_model : cfg.smart_model;
  const speed = (mode === "fast" || (mode === "standard" && cfg.speed === "fast")) && FAST_OUTPUT.has(model) ? "fast" : "standard";
  const advisor = mode === "standard" && cfg.advisor_model && cfg.advisor_model !== model ? cfg.advisor_model : undefined;
  return { mode, model, speed, ...(advisor ? { advisor } : {}) };
}

/** Plain words for the owner, e.g. "smart (claude-opus-5-6) until 2026-11-30 17:30 UTC (09:30 San Diego, local)". */
export function describeMode(s: ModeState, setup: Setup, fmt: (ms: number) => string): string {
  const what =
    setup.mode === "standard"
      ? `standard (${setup.model}${setup.advisor ? `, consulting ${setup.advisor} on hard things` : ""})`
      : `${setup.mode} (${setup.model}${setup.speed === "fast" ? ", fast output" : ""})`;
  return s.until ? `${what} until ${fmt(s.until)}` : what;
}
