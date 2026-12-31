import { z } from "zod";
import { modelName, familyOf } from "../models.js";
import { withIntegration } from "./available.js";
import { defineTool, type ToolDef } from "./types.js";

const modelSwitch = defineTool({
  name: "model_switch",
  description:
    "Change which version of Claude Opus, Sonnet or Haiku Mormo runs on, wherever that family is used, when the owner asks ('switch to the new Sonnet', 'go back to Sonnet 5.6'). Always needs the owner's approval. Mormo finds and tests new versions by itself and offers them; updates_status shows what's in use and what a trial found. To change between standard, smart and fast, use mode_set instead.",
  input: z.object({ model: z.string().regex(/^claude-(opus|sonnet|haiku)-\d{1,2}-\d{1,2}$/).describe("Like claude-sonnet-5-6") }),
  ownerOnly: true,
  confirm: (i) => `Run Mormo on ${modelName(i.model)} wherever it uses ${familyOf(i.model) ? modelName(i.model).split(" ").slice(0, 2).join(" ") : "that family"} now. It applies from the next message, and you can switch back the same way.`,
  needsApproval: async (i, ctx) => {
    const no = ctx.models!.refuse(i.model);
    if (no) throw new Error(no);
    return true;
  },
  async run(i, ctx) {
    return ctx.models!.switchTo(i.model);
  },
});

export const MODEL_TOOLS: ToolDef[] = withIntegration("model versions", (c) => !!c.models, [modelSwitch] as ToolDef[]);
