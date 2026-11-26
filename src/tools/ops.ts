import { z } from "zod";
import { defineTool, type ToolDef } from "./types.js";
import { opsLink } from "../ops.js";

const opsLinkTool = defineTool({
  name: "ops_link",
  description:
    "The link to Mormo's private ops page (tailnet only, signed): a live, read-only view of what Mormo is doing right now. It shows whether a turn and tool call are running, the last 50 tool calls, the mode, every background loop's state, self-edit builds, standing tasks and watches, reminders, pending approvals, spend, host health and a redacted log tail, refreshing every 5 seconds. Use when the owner asks for the ops page or how to watch what Mormo is doing.",
  input: z.object({}),
  async run(_i, ctx) {
    return { url: opsLink(ctx.pages) };
  },
});

export const OPS_TOOLS: ToolDef[] = [opsLinkTool] as ToolDef[];
