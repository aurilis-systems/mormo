import { z } from "zod";
import { defineTool, untrusted, type ToolDef } from "./types.js";

const fleetStatus = defineTool({
  // Host load, node peers and outage times aren't the owner's mail or money, but they map the
  // infrastructure: publishing them should ask first, like other private data.
  readsPrivateData: true,
  name: "fleet_status",
  description:
    "Network health and up/down status of the owner's fleet: the host Mormo runs on (uptime, load, disk, memory, pending reboot, unattended-upgrades), Mormo itself (uptime, version), the Ethereum node (latest block and its age, peers, syncing), Jovitrack, any configured websites (HTTPS status, latency, certificate expiry), the Anthropic API, and the research runner (whether its worker's heartbeat is fresh, queue depth, oldest queued job's age). Each target is checked live now and gives status (up, degraded, down, unknown), latency_ms, last_checked and short details, plus uptime % and outage windows (start, end or ongoing, duration) over the last `hours` from checks recorded every 5 minutes. Read-only. Use for 'is the server ok?', 'was anything down overnight?', and the Fleet section of the brief.",
  input: z.object({ hours: z.number().positive().max(24 * 90).default(24) }),
  async run(i, ctx) {
    if (!ctx.fleet) throw new Error("fleet checks aren't running");
    const targets = await ctx.fleet.report(i.hours, ctx.now());
    return {
      hours: i.hours,
      summary: targets.map((t) => `${t.name}: ${t.status}`).join(", "),
      // Details can carry text from remote answers (an error body, a status line).
      ...untrusted("fleet checks", targets),
    };
  },
});

export const FLEET_TOOLS: ToolDef[] = [fleetStatus] as ToolDef[];
