import { z } from "zod";
import { scrub } from "../ops.js";
import { LOGS, REPAIRS, type Repair } from "../repair.js";
import { defineTool, untrusted, type ToolCtx, type ToolDef } from "./types.js";

const pipelineStatus = defineTool({
  name: "pipeline_status",
  description:
    "What the self-edit builder, the shipper, the research runner and any research jobs are doing right now: which build is on which step and for how long, that step's time limit, when it last printed anything, the end of its log, which ship is under way, what's queued and what each thing waits for, and anything stuck with the reason. Read-only, checked live. Use it whenever the owner asks how a build, ship or trial is going, or says one is slow or stuck, before saying anything about why. For a finished build's result or logs use code_changes; for a trial's result, research_report; for a research job's, research_job (research_cancel stops one).",
  input: z.object({}),
  async run(_i, ctx) {
    if (!ctx.pipeline) throw new Error("the self-edit pipeline isn't set up on this server");
    const { tail, ...s } = await ctx.pipeline.status(ctx.now());
    // The log tail is whatever the builder's model and the tests printed.
    return { ...s, ...(tail.length ? { log_tail: untrusted("self-edit builder log", tail.join("\n")).untrusted_content } : {}) };
  },
});

function repairs(ctx: ToolCtx) {
  if (!ctx.repairs?.available) throw new Error("repairs aren't set up on this server");
  return ctx.repairs;
}

const buildName = (ctx: ToolCtx, id: string | undefined) => {
  const title = ctx.selfEdit?.jobs().find((j) => j.id === id)?.title;
  return `#${id}${title ? ` (${title})` : ""}`;
};

/** What the owner approves, in full. The build number is the only part that varies. */
function describe(action: Repair, build: string | undefined, ctx: ToolCtx): string {
  switch (action) {
    case "run_queue":
      return "Run the build queue now: start the builder, which retries a failed push to GitHub and then builds what's waiting. Does nothing if it's already running.";
    case "restart_build":
      return `Restart build ${buildName(ctx, build)}: stop it and start it over. What it has spent so far is lost, and it can cost that again (up to $8).`;
    case "give_up_build":
      return `Give up on build ${buildName(ctx, build)}: stop it and mark it failed. Its logs are kept, and the next queued build starts.`;
    case "restart_research":
      return "Restart the research worker. A trial that's running starts again from the beginning.";
    case "start_ship":
      return "Start the shipper on the ship you already approved. It ships only that exact diff, with the usual checks and rollback.";
  }
}

const pipelineRepair = defineTool({
  name: "pipeline_repair",
  description:
    "Repair the self-edit pipeline or the research worker, from a fixed list. Always needs the owner's approval, then runs at once and returns what happened. run_queue: start the builder now (it also retries a push to GitHub that failed). restart_build: stop the running build and start it over (build: its number). give_up_build: stop the running build and mark it failed, so the next one can start (build: its number). restart_research: restart the research worker. start_ship: start the shipper when an approved ship is waiting and hasn't started. Call pipeline_status first, and propose a repair only for something it shows; a build that's slow but printing is fine, and a stuck step is stopped by its own time limit. Can't stop a ship, roll back, or restart Mormo or the server.",
  input: z.object({ action: z.enum(REPAIRS), build: z.string().regex(/^\d{1,9}$/).optional() }),
  confirm: (i, ctx) => describe(i.action, i.build, ctx),
  // Always asks. Checked here too, so the owner isn't asked for something that can't work.
  needsApproval: async (i, ctx) => {
    repairs(ctx);
    if (i.action === "restart_build" || i.action === "give_up_build") {
      if (!i.build) throw new Error("say which build: the number of the one that's running");
      if (ctx.selfEdit?.projectOf(i.build)) throw new Error(`#${i.build} is a build of an app, and repairs are only for Mormo's own; a stuck step there is stopped by its own time limit`);
      if (ctx.selfEdit?.result(i.build)?.status !== "building") throw new Error(`build #${i.build} isn't running`);
    } else if (i.build) throw new Error(`${i.action} doesn't take a build number`);
    return true;
  },
  async run(i, ctx) {
    return repairs(ctx).run(i.action, i.build);
  },
});

const pipelineLog = defineTool({
  name: "pipeline_log",
  description:
    "The last 100 lines of the server's own log for the self-edit builder, the shipper or the research worker: starts, stops, errors and why a unit failed. Read-only. Use it when pipeline_status shows something failed or won't start and doesn't say why. For what a build itself printed, use code_changes with log.",
  input: z.object({ service: z.enum(LOGS) }),
  async run(i, ctx) {
    const text = await repairs(ctx).log(i.service);
    return untrusted(`${i.service} log`, text.split("\n").map(scrub).join("\n").slice(-12_000));
  },
});

export const PIPELINE_TOOLS: ToolDef[] = [pipelineStatus] as ToolDef[];
export const REPAIR_TOOLS: ToolDef[] = [pipelineRepair, pipelineLog] as ToolDef[];
