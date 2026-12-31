import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { JOBS } from "./selfedit.js";

// Mormo's side of pipeline repairs. Mormo can't restart anything itself: it names a repair from a
// fixed list in a file, and a root-owned script (deploy/selfedit/repair.sh) does it, checks it
// again, and writes back what happened. That script is what limits this, whatever Mormo asks.
// The owner's approval is checked before this is ever called (src/tools/pipeline.ts).

export const REPAIRS = ["run_queue", "restart_build", "give_up_build", "restart_research", "start_ship"] as const;
export type Repair = (typeof REPAIRS)[number];
export const LOGS = ["builder", "shipper", "research"] as const;
export type LogOf = (typeof LOGS)[number];

export interface RepairResult {
  status: "done" | "refused" | "failed" | "no_answer";
  detail: string;
}

const ID = "abcdefghijklmnopqrstuvwxyz0123456789";

export class Repairs {
  constructor(
    private dir = JOBS,
    /** Stopping a build waits for the builder to close its result, which can take a minute and a half. */
    private waitMs = 100_000,
    private pollMs = 300,
  ) {}

  get available(): boolean {
    return existsSync(join(this.dir, "repair")) && existsSync(join(this.dir, "repaired"));
  }

  /** Ask for one repair and wait for the answer. */
  async run(action: Repair, build?: string): Promise<RepairResult> {
    return (await this.ask(action, build)).result;
  }

  /** The end of a service's system log, which Mormo can't read itself. */
  async log(of: LogOf): Promise<string> {
    const { id, result } = await this.ask(`log_${of}`);
    if (result.status !== "done") throw new Error(`couldn't read the ${of} log: ${result.detail}`);
    return readFileSync(join(this.dir, "repaired", `${id}.log`), "utf8");
  }

  private async ask(action: Repair | `log_${LogOf}`, build?: string): Promise<{ id: string; result: RepairResult }> {
    if (!this.available) throw new Error("repairs aren't set up on this server (deploy/selfedit/setup.sh)");
    const id = Array.from(randomBytes(12), (b) => ID[b % 36]).join("");
    const file = join(this.dir, "repair", `${id}.json`);
    writeFileSync(`${file}.tmp`, JSON.stringify({ action, ...(build ? { build } : {}), at: Math.floor(Date.now() / 1000) }));
    renameSync(`${file}.tmp`, file);
    const answer = join(this.dir, "repaired", `${id}.json`);
    for (const until = Date.now() + this.waitMs; Date.now() < until; await new Promise((r) => setTimeout(r, this.pollMs))) {
      if (!existsSync(answer)) continue;
      const { status, detail } = JSON.parse(readFileSync(answer, "utf8")) as RepairResult;
      return { id, result: { status, detail } };
    }
    return { id, result: { status: "no_answer", detail: existsSync(file) ? "nothing picked the request up: mormo-repair.path may not be running on the server" : "it was picked up but hasn't finished; check pipeline_status in a minute" } };
  }
}
