import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { deflateSync } from "node:zlib";

const run = promisify(execFile);

// Voice notes become text on this machine: ffmpeg normalises whatever container
// the channel uses (Signal's m4a/AAC, iMessage's CAF, Ogg/Opus, AMR, MP3) to 16 kHz
// mono WAV, trims the silence out of it, and whisper.cpp transcribes what's left
// (retrying hotter, and collapsing impossible repeats, when it loops).
// Audio never leaves the host. docs/voice.md describes the whole pipeline.

export interface Transcript {
  text: string;
  seconds: number;
  /** Seconds of audio left once silence is trimmed: what whisper actually heard. */
  speech?: number;
  /** The language whisper transcribed in ("en", or what auto-detect found on the fallback). */
  language?: string;
  /**
   * Why the text may not be what was said (repetition, low model certainty, ...). Empty or
   * missing means it looks like real speech; anything here makes it a low-confidence transcript.
   */
  doubts?: string[];
  /** The kept audio's id (owner voice notes only), for voice_retranscribe within a day. */
  audioId?: string;
}

export type Transcriber = (data: Buffer, opts?: { language?: string }) => Promise<Transcript>;

export interface WhisperOptions {
  bin: string;
  model: string;
  ffmpeg: string;
  threads: number;
  /** Tried first; "en" by default, since the owner speaks English. */
  language: string;
  /** Tried when the first pass comes back low-confidence ("auto" detects; "" turns it off). */
  fallbackLanguage?: string;
  /** whisper's initial prompt: names and jargon it should expect. Read per note, so new notes count. */
  prompt?: () => string;
}

const MAX_SECONDS = 20 * 60;
/** Less speech than this after trimming is silence or a tap: whisper would only invent text for it. */
export const MIN_SPEECH_SECONDS = 0.5;

/**
 * The silence trim, before whisper sees the audio. Whisper hallucinates on silence (and the
 * longer the silence, the more it invents), so every stretch quieter than -50 dB for over
 * 0.6 s is cut down to 0.3 s, and the start and end are trimmed. -50 dB is below quiet speech
 * on a phone mic but above a still room. The high-pass drops handling and wind rumble that
 * would otherwise count as sound. This is energy-based: it removes silence, not noise; the
 * confidence checks below catch noise that whisper turns into words.
 * The pause rule alone leaves about 0.9 s at the end (its 0.6 s window plus the 0.3 s it keeps),
 * and trailing silence is where whisper starts repeating itself, so the end is trimmed again by
 * reversing the audio and trimming its start. Reversing holds the note in memory: at most 20
 * minutes of 16 kHz mono, under 80 MB.
 */
export const TRIM_FILTER =
  "highpass=f=80,silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB:stop_periods=-1:stop_duration=0.6:stop_threshold=-50dB:stop_silence=0.3,areverse,silenceremove=start_periods=1:start_duration=0:start_threshold=-50dB,areverse";

export function whisperAvailable(o: WhisperOptions): boolean {
  return existsSync(o.bin) && existsSync(o.model) && existsSync(o.ffmpeg);
}

function ffmpeg(bin: string, args: string[], input?: Buffer): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const p = spawn(bin, ["-hide_banner", "-loglevel", "error", ...args], { stdio: [input ? "pipe" : "ignore", "ignore", "pipe"], timeout: 60_000 });
    let err = "";
    p.stderr!.on("data", (d) => (err += d));
    p.on("error", reject);
    p.on("close", (c) => (c === 0 ? resolve() : reject(new Error(`ffmpeg failed: ${err.slice(0, 200)}`))));
    if (input) {
      p.stdin!.on("error", () => {}); // ffmpeg may close stdin early on bad input; the exit code reports it
      p.stdin!.end(input);
    }
  });
}

/**
 * An app voice note as iOS Safari can play it and show its length: AAC in an MP4 whose index
 * (moov, with the duration) comes first. iOS's MediaRecorder writes fragmented MP4, whose index
 * has no duration, so the player showed 0:00 / 0:00; other browsers record WebM or Ogg Opus,
 * which iOS doesn't reliably play. AAC is copied as is (no second lossy pass); anything else is
 * encoded. Fed on stdin with only the pipe protocol, like the transcription, and metadata is
 * dropped. Undefined when ffmpeg is missing or can't read it: the original is kept then.
 */
export async function playableAudio(bin: string, data: Buffer, type: string): Promise<Buffer | undefined> {
  if (!existsSync(bin)) return undefined;
  const dir = mkdtempSync(join(tmpdir(), "mormo-audio-"));
  try {
    const out = join(dir, "voice.m4a");
    const encode = ["-c:a", "aac", "-b:a", "96k"];
    for (const codec of type === "audio/mp4" ? [["-c:a", "copy"], encode] : [encode]) {
      try {
        // The MP4 muxer needs a seekable output to put the index first, so it writes a file.
        await ffmpeg(bin, ["-protocol_whitelist", "pipe", "-i", "pipe:0", "-vn", "-map_metadata", "-1", ...codec, "-movflags", "+faststart", "-f", "mp4", "-y", out], data);
        return readFileSync(out);
      } catch {
        // not AAC after all, or unreadable: try encoding, then give up
      }
    }
    return undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const wavSeconds = (path: string) => (existsSync(path) ? Math.max(0, (statSync(path).size - 44) / 32_000) : 0);

/** One transcription at a time: whisper already uses every thread it's given. */
export function whisperTranscriber(o: WhisperOptions): Transcriber {
  let lane: Promise<unknown> = Promise.resolve();
  const once = async (data: Buffer, language: string): Promise<Transcript> => {
    const dir = mkdtempSync(join(tmpdir(), "mormo-voice-"));
    try {
      const wav = join(dir, "voice.wav");
      // The audio is untrusted: feed it on stdin and allow only the pipe protocol, so a crafted
      // file (a playlist, a concat list) can't make ffmpeg open anything else. No shell involved.
      await ffmpeg(o.ffmpeg, ["-protocol_whitelist", "pipe", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], data);
      const seconds = wavSeconds(wav);
      if (seconds > MAX_SECONDS) throw new Error(`voice note is ${Math.round(seconds / 60)} minutes, over the ${MAX_SECONDS / 60}-minute limit`);
      // A second pass over our own WAV, so the note's full length above stays what the owner recorded.
      const speechWav = join(dir, "speech.wav");
      await ffmpeg(o.ffmpeg, ["-i", wav, "-af", TRIM_FILTER, "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", speechWav]);
      const speech = wavSeconds(speechWav);
      if (speech < MIN_SPEECH_SECONDS) return { text: "", seconds, speech, doubts: [] };
      const prompt = (o.prompt?.() ?? "").trim();
      const pass = async (lang: string) => {
        let r = await whisper(o, dir, speechWav, speech, lang, prompt, 0);
        // A looping decode (the same sentence over and over) is retried hotter, as whisper's own
        // reference decoder does; the least repetitive attempt is kept.
        for (const temperature of FALLBACK_TEMPERATURES) {
          if (!looping(r.text, speech)) break;
          const again = await whisper(o, dir, speechWav, speech, lang, prompt, temperature);
          if (again.text && repetitiveness(again.text, speech) < repetitiveness(r.text, speech)) r = again;
        }
        const text = collapseRepeats(r.text, speech);
        return { ...r, text, doubts: assessTranscript({ text, logprobs: r.logprobs, speech, prompt }) };
      };
      let best = await pass(language);
      // English first; auto-detect only when the English pass looks wrong, and only kept if it
      // looks better (fewer doubts), so a garbled note doesn't come back in some other language.
      const fallback = o.fallbackLanguage ?? "";
      if (best.doubts.length && fallback && fallback !== language) {
        const again = await pass(fallback);
        if (again.doubts.length < best.doubts.length) best = again;
      }
      return { text: best.text, seconds, speech, language: best.language, doubts: best.doubts };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
  return (data, opts) => {
    const p = lane.then(() => once(data, opts?.language || o.language));
    lane = p.catch(() => undefined);
    return p;
  };
}

/**
 * One whisper run. The full JSON output carries each token's probability; plain stdout is the fallback.
 * At temperature 0 it is the fast greedy pass; a retry (temperature above 0) also gives the encoder
 * its full 30 s window, because a shrunken --audio-ctx is itself known to make whisper loop.
 */
async function whisper(o: WhisperOptions, dir: string, wav: string, seconds: number, language: string, prompt: string, temperature: number) {
  const out = join(dir, `out-${language}-${temperature}`);
  rmSync(`${out}.json`, { force: true });
  const { stdout } = await run(
    o.bin,
    [
      ...["-m", o.model, "-f", wav, "-l", language, "-t", String(o.threads), "--no-timestamps", "--no-prints"],
      // Non-speech tokens are "[MUSIC]", "(sighs)" and the like: never something the owner said.
      "--suppress-nst",
      // No conditioning on previous text: each 30 s window is decoded on its own, so a sentence
      // already written can't prime whisper to write it again. (The --prompt still applies.)
      ...["--max-context", "0"],
      ...["--temperature", String(temperature)],
      ...["--output-json-full", "--output-file", out],
      ...(prompt ? ["--prompt", prompt] : []),
      ...(temperature > 0 ? [] : audioCtx(seconds)),
    ],
    { timeout: whisperTimeout(seconds), maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = existsSync(`${out}.json`) ? parseWhisperJson(readFileSync(`${out}.json`, "utf8")) : undefined;
  return parsed ?? { text: joinLines(stdout), logprobs: undefined, language };
}

const joinLines = (s: string) =>
  s
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();

/**
 * whisper.cpp's --output-json-full: segments with their tokens, each with a probability `p`.
 * Special tokens ([_BEG_], [_TT_42], <|endoftext|>) aren't words, so they don't count.
 * Returns undefined for output it doesn't recognise, so the caller falls back to stdout.
 */
export function parseWhisperJson(json: string): { text: string; logprobs: number[]; language?: string } | undefined {
  let j: { result?: { language?: unknown }; transcription?: { text?: unknown; tokens?: { text?: unknown; p?: unknown }[] }[] };
  try {
    j = JSON.parse(json);
  } catch {
    return undefined;
  }
  if (!Array.isArray(j.transcription)) return undefined;
  const logprobs: number[] = [];
  for (const s of j.transcription)
    for (const t of Array.isArray(s.tokens) ? s.tokens : []) {
      if (typeof t.text !== "string" || typeof t.p !== "number" || /^\s*(\[_|<\|)/.test(t.text) || !t.text.trim()) continue;
      logprobs.push(Math.log(Math.max(t.p, 1e-6)));
    }
  const text = joinLines(j.transcription.map((s) => (typeof s.text === "string" ? s.text : "")).join("\n"));
  return { text, logprobs, language: typeof j.result?.language === "string" ? j.result.language : undefined };
}

// ── Confidence ──────────────────────────────────────────────────────────────
//
// Whisper never says "I don't know": on noise or a pocket recording it still writes
// sentences, typically looping on a word or phrase ("Oh, oh. Oh, oh. Oh, I."). These checks
// are whisper's own failure signals (average token log-probability and gzip compression
// ratio, with its thresholds of -1.0 and 2.4) plus the text-level patterns its failures leave.
// Any one of them makes the transcript low-confidence; the agent then asks for a resend
// instead of acting on it. A real note rarely trips one; a resend request costs little.

/** Sounds, not words: a note made mostly of these is breath, rustle or a hallucination. */
const FILLERS = new Set(["oh", "uh", "um", "umm", "uhm", "ah", "ahh", "eh", "er", "erm", "hm", "hmm", "mm", "mhm", "huh", "ha", "la", "na"]);

/** What whisper writes over silence and noise: captions from the video it was trained on. */
const STOCK = /thanks? (you )?for watching|please subscribe|like and subscribe|subtitles? (by|from)|captions? by|amara\.org|transcribed by|see you in the next video/i;

export function assessTranscript(t: { text: string; logprobs?: number[]; speech?: number; prompt?: string }): string[] {
  const words = t.text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? [];
  if (!words.length) return [];
  const doubts: string[] = [];

  // The same word four times running, or the same 2 to 4 words three times running.
  let run = 1;
  let longest = 1;
  for (let i = 1; i < words.length; i++) longest = Math.max(longest, (run = words[i] === words[i - 1] ? run + 1 : 1));
  if (longest >= 4) doubts.push("the same word repeated");
  else if (repeatedPhrase(words)) doubts.push("a phrase repeated");

  const fillers = words.filter((w) => FILLERS.has(w)).length;
  if (fillers >= 3 && fillers / words.length >= 0.25) doubts.push("mostly sounds like oh/uh/um");

  if (t.text.length >= 50) {
    const ratio = compressionRatio(t.text);
    if (ratio > LOOP_RATIO) doubts.push(`repetitive text (compresses ${ratio.toFixed(1)}x)`);
  }

  if (t.logprobs?.length) {
    const avg = t.logprobs.reduce((a, b) => a + b, 0) / t.logprobs.length;
    if (avg < -1) doubts.push(`the model was unsure (average log-probability ${avg.toFixed(2)})`);
  }

  // Fast speech is about 4 words a second; far more means whisper made text up.
  if (t.speech && words.length >= 8 && words.length / t.speech > 6) doubts.push("more words than the audio could hold");

  if (STOCK.test(t.text)) doubts.push("a stock phrase whisper invents over silence");

  // On near-silence a prompted whisper tends to read its prompt back.
  if (t.prompt && words.length >= 3) {
    const hint = new Set(t.prompt.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []);
    if (words.filter((w) => hint.has(w)).length / words.length >= 0.7) doubts.push("it repeats the vocabulary hint");
  }
  return doubts;
}

// ── Loops ───────────────────────────────────────────────────────────────────
//
// On a short, clean note whisper can still loop: a 4 s note came back as its one sentence 4 times,
// an 8 s note 13 times, every word right (2026-12-29). Three guards, in order: no conditioning on
// previous text (in whisper()), a hotter retry when the output compresses like a loop, and, last,
// collapsing exact repeats the clip is too short to have held.

/** whisper's own threshold: text that gzips smaller than this ratio is a decoding loop. */
const LOOP_RATIO = 2.4;
/** The retries for a looping decode, as in whisper's reference decoder (which steps 0.2 to 1.0). */
const FALLBACK_TEMPERATURES = [0.4, 0.8];
/**
 * Words per second of trimmed speech above which repeated sentences can't all have been said.
 * Conversational speech is 2.5 to 3, the silence trim already removes the pauses, and only an
 * exact repeat is ever collapsed, so a real "No. No. No." stays.
 */
const HOLDABLE_WPS = 3;

export const compressionRatio = (text: string) => (text ? Buffer.byteLength(text) / deflateSync(text).length : 0);

/** Sentences, each with its comparison key (case and punctuation ignored). */
function sentences(text: string): { s: string; key: string }[] {
  return (text.match(/[^.!?。！？]+(?:[.!?。！？]+|$)/gu) ?? []).map((s) => s.trim()).filter(Boolean).map((s) => ({ s, key: (s.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).join(" ") }));
}

/** Whether `text` has more words than `speech` seconds hold at a fast-but-real rate. */
const tooMany = (text: string, speech: number) => speech > 0 && (text.match(/[\p{L}\p{N}']+/gu) ?? []).length / speech > HOLDABLE_WPS;

/**
 * The text with each run of an identical sentence cut to one, when the clip is too short to hold
 * the run as transcribed. Otherwise it is returned unchanged.
 */
export function collapseRepeats(text: string, speech: number): string {
  if (!tooMany(text, speech)) return text;
  const out: { s: string; key: string }[] = [];
  for (const x of sentences(text)) if (!x.key || x.key !== out.at(-1)?.key) out.push(x);
  const collapsed = out.map((x) => x.s).join(" ");
  return collapsed.length < text.length ? collapsed : text;
}

/** A decode worth retrying: it compresses like a loop (on enough text to tell), or it repeats sentences the clip can't hold. */
export function looping(text: string, speech: number): boolean {
  return (text.length >= 50 && compressionRatio(text) > LOOP_RATIO) || collapseRepeats(text, speech) !== text;
}

/** For picking between attempts: lower is less loop-like. */
const repetitiveness = (text: string, speech: number) => compressionRatio(text) + (collapseRepeats(text, speech) !== text ? LOOP_RATIO : 0);

function repeatedPhrase(words: string[]): boolean {
  for (let n = 2; n <= 4; n++)
    for (let i = 0; i + 3 * n <= words.length; i++) {
      const a = words.slice(i, i + n).join(" ");
      if (a === words.slice(i + n, i + 2 * n).join(" ") && a === words.slice(i + 2 * n, i + 3 * n).join(" ")) return true;
    }
  return false;
}

// ── Vocabulary hint ─────────────────────────────────────────────────────────

/** Capitalised words that aren't names. */
const NOT_NAMES = new Set(
  "the a an and but or if so to of in on at for by with from this that these those it its i i'm i've i'll my me we our you your he she they them his her their is are was were be been has have had do does did not no yes ok okay please thanks also then when where what which who why how all any some every each one two new next last today tomorrow yesterday monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december".split(
    " ",
  ),
);

/**
 * whisper's initial prompt: the configured terms, then names from saved notes, most frequent
 * first. whisper only uses the last ~224 tokens of a prompt, so it's capped well under that.
 * A name here is a capitalised word that isn't the first of a sentence and isn't a common word.
 */
export function vocabularyHint(terms: string[], notes: string[], maxChars = 600): string {
  const counts = new Map<string, number>();
  for (const note of notes)
    for (const m of note.matchAll(/\b[A-Z][\p{L}'-]{2,}/gu)) {
      const sentenceStart = /(^|[.!?:]|\n)\s*$/.test(note.slice(0, m.index));
      if (sentenceStart || NOT_NAMES.has(m[0].toLowerCase())) continue;
      counts.set(m[0], (counts.get(m[0]) ?? 0) + 1);
    }
  const seen = new Set<string>();
  const out: string[] = [];
  let len = 0;
  for (const w of [...terms, ...[...counts].sort((a, b) => b[1] - a[1]).map(([w]) => w)]) {
    const k = w.trim().toLowerCase();
    if (!k || seen.has(k)) continue;
    if (len + w.length + 2 > maxChars) break;
    seen.add(k);
    out.push(w.trim());
    len += w.length + 2;
  }
  return out.length ? `${out.join(", ")}.` : "";
}

/** The newest saved notes, where the hint finds names. They only go to the local whisper. */
export function notesText(db: DatabaseSync, limit = 300): string[] {
  return (db.prepare("SELECT text FROM notes ORDER BY id DESC LIMIT ?").all(limit) as { text: string }[]).map((r) => r.text);
}

// ── Kept audio ──────────────────────────────────────────────────────────────

const KEEP_MS = 24 * 3600_000;

/**
 * The owner's voice notes, kept a day so a doubtful one can be transcribed again (another
 * language, a newer model) without asking for a resend. Only in Mormo's state dir, owner-only.
 */
export class VoiceStore {
  constructor(
    private dir: string,
    private keepMs = KEEP_MS,
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  put(data: Buffer): string {
    const id = randomBytes(8).toString("hex");
    writeFileSync(join(this.dir, id), data, { mode: 0o600 });
    return id;
  }

  get(id: string, now = Date.now()): Buffer | undefined {
    if (!/^[0-9a-f]{16}$/.test(id)) return undefined;
    const p = join(this.dir, id);
    if (!existsSync(p) || statSync(p).mtimeMs < now - this.keepMs) return undefined;
    return readFileSync(p);
  }

  prune(now = Date.now()): void {
    for (const f of readdirSync(this.dir)) {
      const p = join(this.dir, f);
      if (statSync(p).mtimeMs < now - this.keepMs) rmSync(p, { force: true });
    }
  }
}

/**
 * The owner's own voice notes go through this: each is kept before transcribing, its id rides
 * on the transcript (or the error), and an hourly prune drops anything over a day old. Mail
 * audio uses the plain transcriber and isn't kept.
 */
export function keptVoiceNotes(dir: string, transcribe: Transcriber): { store: VoiceStore; transcribe: Transcriber } {
  const store = new VoiceStore(dir);
  setInterval(() => store.prune(), 3600_000).unref();
  return {
    store,
    transcribe: async (data, opts) => {
      const audioId = store.put(data);
      try {
        return { ...(await transcribe(data, opts)), audioId };
      } catch (e) {
        // The id first: the attachment note shortens long errors.
        throw new Error(`audio kept 24 h as ${audioId} for voice_retranscribe; ${e instanceof Error ? e.message : String(e)}`);
      }
    },
  };
}

const BASE_TIMEOUT_MS = 90_000;

/**
 * Whisper gets 4 s per second of audio, never less than the base. The length comes from
 * the WAV size so it's usually fractional, and execFile rejects a timeout that isn't an
 * unsigned integer: round up so the limit is never shorter than intended.
 */
export function whisperTimeout(seconds: number): number {
  if (!Number.isFinite(seconds) || seconds <= 0) return BASE_TIMEOUT_MS;
  return Math.max(BASE_TIMEOUT_MS, Math.ceil(seconds * 4_000));
}

/**
 * Whisper's encoder always processes a 30 s window, which is most of the cost for a
 * short note. Shrinking the context to the note's length (plus margin, in steps of 64
 * frames; 1500 frames = 30 s) cut an 11 s note from 4.7 s to 3.4 s on the owner's server.
 */
export function audioCtx(seconds: number): string[] {
  if (!Number.isFinite(seconds) || seconds >= 28) return [];
  const frames = Math.min(1500, Math.ceil(((seconds + 1.5) / 30) * 1500 / 64) * 64);
  return ["-ac", String(Math.max(frames, 256))];
}

export function formatDuration(seconds: number): string {
  const s = Math.round(seconds);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
