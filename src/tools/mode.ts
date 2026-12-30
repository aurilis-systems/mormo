import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";
import { describeMode, getMode, MODES, setMode, setupFor } from "../agent/mode.js";
import { formatTime } from "../time.js";

const modeSet = defineTool({
  ownerOnly: true,
  // A day or less of smart/fast runs straight away (it lapses on its own). Longer, or indefinite,
  // asks first: web content Mormo read in an owner turn could otherwise switch it on for good.
  confirm: (i, ctx) =>
    `SWITCH TO ${String(i.mode).toUpperCase()} MODE ${i.hours ? `for ${i.hours} hours` : "until you switch it back"} (${setupFor(ctx.cfg, i.mode!).model}; costs more than standard)`,
  needsApproval: async (i, ctx) => i.mode !== undefined && i.mode !== "standard" && (i.hours === 0 || (i.hours ?? ctx.cfg.mode_default_hours) > 24),
  logAuto: (i) => i.mode !== undefined,
  name: "mode_set",
  description:
    "Switch how Mormo runs, when the owner asks (\"smart mode\", \"use opus\", \"fast mode\", \"back to normal\"). standard: the everyday model (Sonnet), consulting Opus on hard things; the default and cheapest. smart: Opus for every reply (about twice the cost of standard). fast: Opus with fast output, about 2.5x quicker replies at about 4x the cost of standard. smart and fast go back to standard after a day unless the owner gives a duration (hours) or says to keep it on (hours: 0). The change applies from the owner's next message. With no mode, it reports the current one.",
  input: z.object({
    mode: z.enum(MODES).optional(),
    hours: z.number().min(0).max(24 * 30).optional().describe("How long smart/fast lasts; 0 = until changed. Omit for the default (a day)."),
  }),
  async run(i, ctx) {
    const now = ctx.now();
    const fmt = (ms: number) => formatTime(ms, ctx.cfg.timezone);
    const before = getMode(ctx.db, now);
    if (!i.mode) return { current: describeMode(before, setupFor(ctx.cfg, before.mode), fmt) };
    const hours = i.mode === "standard" ? undefined : i.hours ?? ctx.cfg.mode_default_hours;
    const after = setMode(ctx.db, i.mode, now, hours || undefined);
    const setup = setupFor(ctx.cfg, after.mode);
    const note =
      i.mode === "fast" && setup.speed !== "fast" ? `Fast output isn't available on ${setup.model}, so this runs as smart. ` : "";
    return {
      now: describeMode(after, setup, fmt),
      was: describeMode(before, setupFor(ctx.cfg, before.mode), fmt),
      note: `${note}Applies from the owner's next message; this reply still runs as before. Standing tasks always run standard. Tell the owner in one line, including when it ends.`,
    };
  },
});

export const MODE_TOOLS = [modeSet] as ToolDef[];
