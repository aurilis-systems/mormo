import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";

const updatesStatus = defineTool({
  name: "updates_status",
  description:
    "What Mormo keeps up to date and how that's going: the server's software and Debian packages, the browser, Mormo's npm packages, the Claude models, the map data and the copy of Wikipedia, each with its version or date, whether it's current, and why not. Use it for 'is everything up to date?'. Updates run by themselves. New major versions of a package and new Claude models are tested first and then offered for approval.",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.updates) throw new Error("update tracking isn't running here");
    // Details can quote a download site's or the browser's own words.
    return untrusted("updates", ctx.updates.status());
  },
});

export const UPDATE_TOOLS: ToolDef[] = [updatesStatus] as ToolDef[];
