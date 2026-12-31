import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";

const pipelineStatus = defineTool({
  name: "pipeline_status",
  description:
    "What the self-edit builder, the shipper and the research runner are doing right now: which build is on which step and for how long, that step's time limit, when it last printed anything, the end of its log, which ship is under way, what's queued and what each thing waits for, and anything stuck with the reason. Read-only, checked live. Use it whenever the owner asks how a build, ship or trial is going, or says one is slow or stuck, before saying anything about why. For a finished build's result or logs use code_changes; for a trial's result, research_report.",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.pipeline) throw new Error("the self-edit pipeline isn't set up on this server");
    const { tail, ...s } = await ctx.pipeline.status(ctx.now());
    // The log tail is whatever the builder's model and the tests printed.
    return { ...s, ...(tail.length ? { log_tail: untrusted("self-edit builder log", tail.join("\n")).untrusted_content } : {}) };
  },
});

export const PIPELINE_TOOLS: ToolDef[] = [pipelineStatus] as ToolDef[];
