import { createInterface } from "node:readline";
import type { Channel, InboundMessage } from "./types.js";

/** Local development channel: you are the owner by virtue of having the terminal. */
export class ConsoleChannel implements Channel {
  readonly name = "console";
  private rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "you › " });

  async start(onMessage: (msg: InboundMessage) => void): Promise<void> {
    this.rl.prompt();
    this.rl.on("line", (line) => {
      const text = line.trim();
      if (text) onMessage({ text, ref: String(Date.now()), receivedAt: Date.now() });
      else this.rl.prompt();
    });
    this.rl.on("close", () => process.exit(0));
  }

  async send(text: string, files?: string[]): Promise<void> {
    const extra = files?.length ? `\n        [files: ${files.join(", ")}]` : "";
    process.stdout.write(`\nmormo › ${text.replace(/\n/g, "\n        ")}${extra}\n\n`);
    this.rl.prompt();
  }

  async stop(): Promise<void> {
    this.rl.close();
  }
}
