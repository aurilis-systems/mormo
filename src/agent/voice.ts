import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

// Voice notes become text on this machine: ffmpeg normalises whatever container
// the channel uses (Signal's m4a/AAC, iMessage's CAF, Ogg/Opus, AMR, MP3) to 16 kHz
// mono WAV, and whisper.cpp transcribes it. Audio never leaves the host.

export interface Transcript {
  text: string;
  seconds: number;
}

export type Transcriber = (data: Buffer) => Promise<Transcript>;

export interface WhisperOptions {
  bin: string;
  model: string;
  ffmpeg: string;
  threads: number;
  language: string;
}

const MAX_SECONDS = 20 * 60;

export function whisperAvailable(o: WhisperOptions): boolean {
  return existsSync(o.bin) && existsSync(o.model) && existsSync(o.ffmpeg);
}

/** One transcription at a time: whisper already uses every thread it's given. */
export function whisperTranscriber(o: WhisperOptions): Transcriber {
  let lane: Promise<unknown> = Promise.resolve();
  const once = async (data: Buffer): Promise<Transcript> => {
    const dir = mkdtempSync(join(tmpdir(), "mormo-voice-"));
    try {
      const input = join(dir, "in");
      const wav = join(dir, "voice.wav");
      writeFileSync(input, data, { mode: 0o600 });
      // Arguments go straight to execFile: no shell, so nothing in a filename or stream can be interpreted.
      await run(o.ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-i", input, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], {
        timeout: 60_000,
      });
      const seconds = Math.max(0, (statSync(wav).size - 44) / 32_000);
      if (seconds > MAX_SECONDS) throw new Error(`voice note is ${Math.round(seconds / 60)} minutes, over the ${MAX_SECONDS / 60}-minute limit`);
      const { stdout } = await run(o.bin, ["-m", o.model, "-f", wav, "-l", o.language, "-t", String(o.threads), "-nt", "-np"], {
        timeout: Math.max(90_000, seconds * 4_000),
        maxBuffer: 4 * 1024 * 1024,
      });
      const text = stdout
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
      return { text, seconds };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return (data) => {
    const p = lane.then(() => once(data));
    lane = p.catch(() => undefined);
    return p;
  };
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
