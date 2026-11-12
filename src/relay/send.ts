import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Sends through Messages.app with AppleScript. Text and paths go in as argv, never
// spliced into the script, so nothing in a message can change what the script does.
// The recipient is fixed in the relay's config: the API has no "to" field, so even
// a compromised Mormo can only ever message the owner.

const SCRIPT = [
  "on run argv",
  "  set theHandle to item 1 of argv",
  "  set theText to item 2 of argv",
  '  tell application "Messages"',
  "    set svc to 1st account whose service type = iMessage",
  "    set target to participant theHandle of svc",
  '    if theText is not "" then send theText to target',
  "    repeat with i from 3 to count of argv",
  "      send (POSIX file (item i of argv)) to target",
  "    end repeat",
  "  end tell",
  "end run",
];

export type Runner = (file: string, args: string[]) => Promise<unknown>;

export interface OutFile {
  name: string;
  data: Buffer;
}

export class Sender {
  // Messages can only attach files from places it's allowed to read; ~/Pictures works
  // reliably across macOS versions. Files are staged there and removed afterwards.
  private stage: string;

  constructor(
    private ownerHandle: string,
    private runner: Runner = (f, a) => run(f, a, { timeout: 60_000 }),
    stageDir = join(homedir(), "Pictures", "MormoRelay"),
  ) {
    mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    this.stage = stageDir;
  }

  async send(text: string, files: OutFile[] = []): Promise<void> {
    const dir = files.length ? mkdtempSync(join(this.stage, "out-")) : undefined;
    try {
      const paths = files.map((f, i) => {
        const safe = f.name.replace(/[^A-Za-z0-9._-]+/g, "_").slice(-100) || `file${i}`;
        const p = join(dir!, `${i}-${safe}`);
        writeFileSync(p, f.data, { mode: 0o600 });
        return p;
      });
      await this.runner("/usr/bin/osascript", [...SCRIPT.flatMap((l) => ["-e", l]), this.ownerHandle, text, ...paths]);
    } finally {
      // Messages copies the file into its own store asynchronously; give it time first.
      if (dir) setTimeout(() => rmSync(dir, { recursive: true, force: true }), 10 * 60_000).unref();
    }
  }
}
