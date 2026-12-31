import type { Config } from "./config.js";
import { audit, type DB } from "./db.js";
import { logAuto } from "./activity.js";
import { formatTime } from "./time.js";
import { describeMode, getMode, MODE_COST, MODES, setupFor, switchMode, type Mode } from "./agent/mode.js";

// The app settings' mode selector (docs/app.md): what the mode is, and a switch that goes
// through switchMode as mode_set does, logged under mode_set, so the chat, the status page and the
// ops page read the same state. Behind the owner's session and the same-origin check
// (src/app-chat.ts); no approval, because the owner pressed it themselves: mode_set asks for long
// switches only because text the model read could otherwise turn one on.
// A later manual model pick or automatic selection adds its fields to ModeView and the request.

export const DURATIONS = ["hour", "day", "changed"] as const;
export type Duration = (typeof DURATIONS)[number];

export interface ModeView {
  mode: Mode;
  model: string;
  /** "fast" when output runs fast, which only some models can (agent/mode.ts). */
  speed: "standard" | "fast";
  advisor?: string;
  /** When smart or fast lapses back to standard (ms), and that time in the owner's format; absent: until changed. */
  until?: number;
  until_text?: string;
  /** In plain words, as mode_set reports it. */
  text: string;
  /** Each mode with its model and rough cost against standard's (MODE_COST). */
  modes: { mode: Mode; model: string; cost: number }[];
  /** The choices for how long smart or fast lasts; "day" is mode_set's default. */
  durations: { key: Duration; label: string }[];
}

export class ModeError extends Error {}

const fmt = (cfg: Config) => (ms: number) => formatTime(ms, cfg.timezone);

export function modeView(db: DB, cfg: Config, now: number): ModeView {
  const s = getMode(db, now);
  const setup = setupFor(cfg, s.mode);
  const h = cfg.mode_default_hours;
  return {
    mode: s.mode,
    model: setup.model,
    speed: setup.speed,
    ...(setup.advisor ? { advisor: setup.advisor } : {}),
    ...(s.until ? { until: s.until, until_text: fmt(cfg)(s.until) } : {}),
    text: describeMode(s, setup, fmt(cfg)),
    modes: MODES.map((m) => ({ mode: m, model: setupFor(cfg, m).model, cost: MODE_COST[m] })),
    durations: [
      { key: "hour", label: "1 hour" },
      { key: "day", label: h === 24 ? "1 day" : `${h} hours` },
      { key: "changed", label: "until changed" },
    ],
  };
}

/** Hours for switchMode: 0 is until changed. Standard takes no duration. */
function hoursFor(cfg: Config, mode: Mode, d: unknown): number | undefined {
  if (mode === "standard") {
    if (d !== undefined) throw new ModeError("standard has no duration");
    return undefined;
  }
  if (d === "hour") return 1;
  if (d === "day") return cfg.mode_default_hours;
  if (d === "changed") return 0;
  throw new ModeError("pick 1 hour, 1 day or until changed");
}

/** Switch from the app; anything but a known mode and duration is refused whole. */
export function setModeFromApp(db: DB, cfg: Config, body: unknown, now: number): ModeView {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new ModeError("bad request");
  const b = body as Record<string, unknown>;
  if (Object.keys(b).some((k) => k !== "mode" && k !== "duration")) throw new ModeError("bad request");
  if (!MODES.includes(b.mode as Mode)) throw new ModeError("pick standard, smart or fast");
  const mode = b.mode as Mode;
  const hours = hoursFor(cfg, mode, b.duration);
  const { after, setup } = switchMode(db, cfg, mode, now, hours);
  // The entry mode_set makes in the chat, so the activity log reads the same either way.
  const input = { mode, ...(hours === undefined ? {} : { hours }) };
  audit(db, "action.auto", { tool: "mode_set", kind: "app" });
  logAuto(db, "mode_set", input, "app", now, { now: describeMode(after, setup, fmt(cfg)) });
  return modeView(db, cfg, now);
}
