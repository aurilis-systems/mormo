import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assessTranscript, collapseRepeats, compressionRatio, keptVoiceNotes, looping, parseWhisperJson, vocabularyHint, VoiceStore, whisperTranscriber } from "../src/agent/voice.js";
import { toBlocks } from "../src/agent/attachments.js";
import { TOOLS } from "../src/tools/index.js";
import type { ToolCtx } from "../src/tools/types.js";

// The voice-note pipeline's guards against transcribing noise as words (src/agent/voice.ts).

// ── Confidence heuristics ───────────────────────────────────────────────────

test("the garbled 10 s note from 2026-12-10 is flagged", () => {
  const doubts = assessTranscript({ text: "It still feels like it. You get it. I have to give it. Oh, oh. Oh, oh. Oh, I.", speech: 10 });
  assert.ok(doubts.includes("the same word repeated"), doubts.join("; "));
  assert.ok(doubts.includes("mostly sounds like oh/uh/um"), doubts.join("; "));
});

test("ordinary notes, names included, aren't flagged", () => {
  const prompt = "Mormo, Pasiphae, Aave, Safe, Signal.";
  for (const text of [
    "Can you check whether the Aave position on the Safe is still healthy and tell me on Signal.",
    "Remind me to call Verizon tomorrow at ten about the bill.",
    "Yes.",
    "No, no, don't send it yet.",
    "Book the Turo for Friday, the same one as last time.",
  ])
    assert.deepEqual(assessTranscript({ text, speech: 6, logprobs: [-0.1, -0.3, -0.2], prompt }), [], text);
});

test("repeated phrases, loops and stock captions are flagged", () => {
  assert.ok(assessTranscript({ text: "I'm going to I'm going to I'm going to" }).includes("a phrase repeated"));
  const loop = "and then we went there. ".repeat(8);
  assert.ok(assessTranscript({ text: loop }).some((d) => d.startsWith("repetitive text")));
  assert.ok(assessTranscript({ text: "Thank you for watching!" }).some((d) => d.startsWith("a stock phrase")));
  assert.ok(assessTranscript({ text: "Subtitles by the Amara.org community" }).length);
});

test("low token probabilities, impossible word rates and an echoed prompt are flagged", () => {
  assert.ok(assessTranscript({ text: "call the bank", logprobs: [-1.6, -0.9, -1.4] }).some((d) => d.startsWith("the model was unsure")));
  assert.deepEqual(assessTranscript({ text: "call the bank", logprobs: [-0.4, -0.9, -0.2] }), []);
  const many = "one two three four five six seven eight nine ten eleven twelve thirteen fourteen";
  assert.ok(assessTranscript({ text: many, speech: 1 }).includes("more words than the audio could hold"));
  assert.deepEqual(assessTranscript({ text: many, speech: 5 }), []);
  assert.ok(assessTranscript({ text: "Mormo, Pasiphae, Mysafe.", prompt: "Mormo, Pasiphae, Mysafe, Ganymede." }).includes("it repeats the vocabulary hint"));
});

test("an empty transcript has nothing to doubt", () => {
  assert.deepEqual(assessTranscript({ text: "" }), []);
  assert.deepEqual(assessTranscript({ text: " ... " }), []);
});

// ── whisper output and the vocabulary hint ─────────────────────────────────

test("whisper's full JSON gives text, language and token log-probabilities without special tokens", () => {
  const json = JSON.stringify({
    result: { language: "en" },
    transcription: [
      { text: " Hello", tokens: [{ text: "[_BEG_]", p: 0.01 }, { text: " Hello", p: 0.5 }, { text: "[_TT_50]", p: 0.01 }] },
      { text: " there.", tokens: [{ text: " there", p: 1 }, { text: ".", p: 1 }, { text: "<|endoftext|>", p: 0.01 }] },
    ],
  });
  const r = parseWhisperJson(json)!;
  assert.equal(r.text, "Hello there.");
  assert.equal(r.language, "en");
  assert.deepEqual(r.logprobs.map((x) => Number(x.toFixed(3))), [Number(Math.log(0.5).toFixed(3)), 0, 0]);
  assert.equal(parseWhisperJson("not json"), undefined);
  assert.equal(parseWhisperJson("{}"), undefined);
});

test("the vocabulary hint lists the configured terms, then names from notes", () => {
  const notes = ["Dinner with Sam at Nopa on Friday.", "Sam's sister is Alex. Ask Alex about the lease.", "The dentist is Dr Okafor."];
  const hint = vocabularyHint(["Mormo", "Aave", "wstETH"], notes);
  assert.match(hint, /^Mormo, Aave, wstETH, /);
  for (const name of ["Sam", "Nopa", "Alex", "Okafor"]) assert.ok(hint.includes(name), `${name} in ${hint}`);
  for (const word of ["Dinner", "Friday", "The", "Ask"]) assert.ok(!hint.split(/[ ,.]+/).includes(word), `${word} isn't a name`);
  assert.ok(vocabularyHint(["Mormo"], ["Mormo said hi to mormo"]).split(", ").length === 1, "no duplicates");
  assert.ok(vocabularyHint(["Mormo"], Array.from({ length: 200 }, (_, i) => `met Person${i} today`)).length <= 600, "capped");
  assert.equal(vocabularyHint([], []), "");
});

// ── Kept audio ──────────────────────────────────────────────────────────────

test("owner voice notes are kept 24 hours, then pruned", () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voicestore-"));
  try {
    const store = new VoiceStore(join(dir, "voice"));
    const id = store.put(Buffer.from("audio"));
    assert.match(id, /^[0-9a-f]{16}$/);
    assert.equal(store.get(id)?.toString(), "audio");
    assert.equal(store.get("../../etc/passwd"), undefined, "ids are checked, not paths");
    const day = Date.now() + 25 * 3600_000;
    assert.equal(store.get(id, day), undefined, "expired notes aren't served before the prune runs");
    const old = store.put(Buffer.from("old"));
    utimesSync(join(dir, "voice", old), new Date(Date.now() - 25 * 3600_000), new Date(Date.now() - 25 * 3600_000));
    store.prune();
    assert.ok(!existsSync(join(dir, "voice", old)));
    assert.ok(existsSync(join(dir, "voice", id)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("owner notes are kept before transcribing, and voice_retranscribe reads them back", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voicestore-"));
  try {
    const seen: (string | undefined)[] = [];
    const plain = async (_d: Buffer, o?: { language?: string }) => (seen.push(o?.language), { text: "Hola.", seconds: 2, language: "es", doubts: [] });
    const owner = keptVoiceNotes(join(dir, "voice"), plain);
    const t = await owner.transcribe(Buffer.from("audio"));
    assert.equal(owner.store.get(t.audioId!)?.toString(), "audio");
    // A failed transcription still keeps the audio, and says where.
    const failing = keptVoiceNotes(join(dir, "voice2"), async () => {
      throw new Error("whisper crashed");
    });
    await assert.rejects(failing.transcribe(Buffer.from("x")), /^Error: audio kept 24 h as [0-9a-f]{16} for voice_retranscribe; whisper crashed/);

    const tool = TOOLS.find((x) => x.name === "voice_retranscribe")!;
    assert.ok(!tool.confirm, "read-only, no approval");
    const ctx = { transcribe: plain, voiceAudio: (id: string) => owner.store.get(id) } as unknown as ToolCtx;
    const r = (await tool.run(tool.input.parse({ id: t.audioId, language: "auto" }), ctx)) as { text: string; low_confidence: boolean };
    assert.equal(r.text, "Hola.");
    assert.equal(r.low_confidence, false);
    assert.deepEqual(seen, [undefined, "auto"]);
    await assert.rejects(tool.run(tool.input.parse({ id: "0000000000000000" }), ctx), /removed after 24 hours/);
    assert.throws(() => tool.input.parse({ id: "../../etc/passwd" }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Fixture audio through the real ffmpeg ──────────────────────────────────

/** 16 kHz mono 16-bit WAV: silence, or a 300 Hz tone loud enough to count as sound. */
function wav(parts: { seconds: number; tone?: boolean }[]): Buffer {
  const samples: number[] = [];
  for (const p of parts) for (let i = 0; i < p.seconds * 16000; i++) samples.push(p.tone ? Math.round(Math.sin((2 * Math.PI * 300 * i) / 16000) * 8000) : 0);
  const b = Buffer.alloc(44 + samples.length * 2);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + samples.length * 2, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(16000, 24);
  b.writeUInt32LE(32000, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => b.writeInt16LE(s, 44 + i * 2));
  return b;
}

const FFMPEG = ["/usr/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"].find(existsSync);

/**
 * A stand-in whisper: logs each call's language and the length of the audio it got, and
 * writes full JSON like whisper.cpp's. In English it "hears" the 2026-12-10 garble; with
 * auto-detect it finds Spanish, so the fallback path can be checked.
 */
function fakeWhisper(dir: string): string {
  const bin = join(dir, "whisper");
  writeFileSync(
    bin,
    `#!/bin/sh
while [ $# -gt 0 ]; do case "$1" in --output-file) out="$2"; shift;; -l) lang="$2"; shift;; -f) wav="$2"; shift;; --prompt) prompt="$2"; shift;; esac; shift; done
echo "$lang $(wc -c < "$wav") $prompt" >> "${dir}/calls"
if [ "$lang" = en ]; then text=" Oh, oh. Oh, oh. Oh, I."; det=en; p=0.6; else text=" Hola, llego tarde."; det=es; p=0.9; fi
printf '{"result":{"language":"%s"},"transcription":[{"text":"%s","tokens":[{"text":"[_BEG_]","p":0.1},{"text":"%s","p":%s}]}]}' "$det" "$text" "$text" "$p" > "$out.json"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "model.bin"), "");
  return bin;
}

test("silence never reaches whisper", { skip: !FFMPEG && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voice-fixture-"));
  try {
    const transcribe = whisperTranscriber({ bin: fakeWhisper(dir), model: join(dir, "model.bin"), ffmpeg: FFMPEG!, threads: 1, language: "en", fallbackLanguage: "auto" });
    const t = await transcribe(wav([{ seconds: 10 }]));
    assert.equal(t.text, "");
    assert.ok(Math.abs(t.seconds - 10) < 0.1, `length ${t.seconds}`);
    assert.ok(t.speech! < 0.5, `speech ${t.speech}`);
    assert.ok(!existsSync(join(dir, "calls")), "whisper wasn't run");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("long pauses are trimmed, a garbled English pass falls back to auto-detect", { skip: !FFMPEG && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voice-fixture-"));
  try {
    const transcribe = whisperTranscriber({
      bin: fakeWhisper(dir),
      model: join(dir, "model.bin"),
      ffmpeg: FFMPEG!,
      threads: 1,
      language: "en",
      fallbackLanguage: "auto",
      prompt: () => "Mormo, Pasiphae.",
    });
    const t = await transcribe(wav([{ seconds: 2 }, { seconds: 1.5, tone: true }, { seconds: 6 }, { seconds: 1.5, tone: true }, { seconds: 2 }]));
    assert.ok(Math.abs(t.seconds - 13) < 0.1, `length ${t.seconds}`);
    assert.ok(t.speech! > 2.5 && t.speech! < 5, `13 s with 10 s of silence trims to about 3.5 s, got ${t.speech}`);
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    assert.deepEqual(calls.map((c) => c.split(" ")[0]), ["en", "auto"], "English first, auto-detect after a low-confidence pass");
    assert.ok(calls[0]!.endsWith("Mormo, Pasiphae."), "the vocabulary hint is passed as whisper's prompt");
    assert.ok(Number(calls[0]!.split(" ")[1]) < 44 + 5 * 32000, "whisper got the trimmed audio");
    assert.equal(t.text, "Hola, llego tarde.");
    assert.equal(t.language, "es");
    assert.deepEqual(t.doubts, []);

    // With the fallback off, the English garble comes back flagged.
    rmSync(join(dir, "calls"));
    const englishOnly = whisperTranscriber({ bin: join(dir, "whisper"), model: join(dir, "model.bin"), ffmpeg: FFMPEG!, threads: 1, language: "en", fallbackLanguage: "" });
    const g = await englishOnly(wav([{ seconds: 3, tone: true }]));
    assert.equal(g.text, "Oh, oh. Oh, oh. Oh, I.");
    assert.ok(g.doubts!.length > 0);
    assert.equal(readFileSync(join(dir, "calls"), "utf8").trim().split("\n").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Loops on short clips (2026-12-29: a 4 s note came back 4 times, an 8 s note 13 times) ──

const SENTENCE = "Remind me to pick up the dry cleaning tomorrow.";

/**
 * A stand-in whisper that loops the way the owner's notes did: the one sentence `copies` times
 * at temperature 0. With `hot = "fixed"` a hotter retry decodes it once; with "loops" it loops
 * at every temperature. Each call's temperature, --max-context and --audio-ctx are logged.
 */
function loopingWhisper(dir: string, copies: number, hot: "fixed" | "loops"): string {
  const bin = join(dir, "whisper");
  writeFileSync(
    bin,
    `#!/bin/sh
ac=none
while [ $# -gt 0 ]; do case "$1" in --output-file) out="$2"; shift;; --temperature) tp="$2"; shift;; --max-context) mc="$2"; shift;; -ac) ac="$2"; shift;; esac; shift; done
echo "$tp $mc $ac" >> "${dir}/calls"
n=${copies}
if [ "$tp" != 0 ] && [ "${hot}" = fixed ]; then n=1; fi
text=""; i=0; while [ $i -lt $n ]; do text="$text ${SENTENCE}"; i=$((i+1)); done
printf '{"result":{"language":"en"},"transcription":[{"text":"%s","tokens":[{"text":"Remind","p":0.9}]}]}' "$text" > "$out.json"
`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, "model.bin"), "");
  return bin;
}

test("whisper is told not to condition on previous text, and a looping short clip is retried hotter with full context", { skip: !FFMPEG && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voice-fixture-"));
  try {
    const transcribe = whisperTranscriber({ bin: loopingWhisper(dir, 4, "fixed"), model: join(dir, "model.bin"), ffmpeg: FFMPEG!, threads: 1, language: "en", fallbackLanguage: "auto" });
    // A synthetic 4 s note: half a second of silence either side of 3 s of "speech".
    const t = await transcribe(wav([{ seconds: 0.5 }, { seconds: 3, tone: true }, { seconds: 0.5 }]));
    assert.equal(t.text, SENTENCE);
    assert.deepEqual(t.doubts, []);
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((c) => c.split(" "));
    assert.deepEqual(calls.map((c) => c[0]), ["0", "0.4"], "greedy first, then one hotter retry that stopped the loop");
    assert.ok(calls.every((c) => c[1] === "0"), "--max-context 0 on every pass");
    assert.notEqual(calls[0]![2], "none", "the first pass shrinks the audio context");
    assert.equal(calls[1]![2], "none", "the retry gets whisper's full window");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("leading and trailing silence is trimmed before whisper hears a short clip", { skip: !FFMPEG && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voice-fixture-"));
  try {
    const transcribe = whisperTranscriber({ bin: loopingWhisper(dir, 1, "fixed"), model: join(dir, "model.bin"), ffmpeg: FFMPEG!, threads: 1, language: "en", fallbackLanguage: "" });
    const t = await transcribe(wav([{ seconds: 2 }, { seconds: 2, tone: true }, { seconds: 2 }]));
    assert.ok(Math.abs(t.seconds - 6) < 0.1, `length ${t.seconds}`);
    assert.ok(t.speech! > 1.8 && t.speech! < 2.6, `6 s with 2 s of silence either end trims to about 2 s, got ${t.speech}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("as a last guard, an 8 s clip that loops at every temperature comes back as its sentence once", { skip: !FFMPEG && "ffmpeg not installed" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mormo-voice-fixture-"));
  try {
    const transcribe = whisperTranscriber({ bin: loopingWhisper(dir, 13, "loops"), model: join(dir, "model.bin"), ffmpeg: FFMPEG!, threads: 1, language: "en", fallbackLanguage: "auto" });
    const t = await transcribe(wav([{ seconds: 8, tone: true }]));
    assert.equal(t.text, SENTENCE);
    assert.deepEqual(t.doubts, [], "the collapsed text is checked, so it isn't sent back as low-confidence");
    const calls = readFileSync(join(dir, "calls"), "utf8").trim().split("\n");
    assert.deepEqual(calls.map((c) => c.split(" ")[0]), ["0", "0.4", "0.8"], "two retries at most, and no language fallback once collapsed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("repeats are collapsed only when the clip is too short to hold them", () => {
  const four = Array(4).fill(SENTENCE).join(" ");
  assert.equal(collapseRepeats(four, 4), SENTENCE, "32 words can't fit in 4 s");
  assert.equal(collapseRepeats(four, 30), four, "in 30 s they could have been said");
  assert.equal(collapseRepeats("No. No. No.", 2), "No. No. No.", "a real repeat, at a speakable rate, stays");
  // Only exact repeats go, case and punctuation aside; a different sentence in between stays.
  assert.equal(collapseRepeats(`${SENTENCE} remind me to pick up the dry cleaning tomorrow! And milk. And milk.`, 3), `${SENTENCE} And milk.`);
  assert.equal(collapseRepeats(`${SENTENCE} And milk. ${SENTENCE}`, 3), `${SENTENCE} And milk. ${SENTENCE}`);
  assert.ok(looping(four, 4));
  assert.ok(looping("and then we went there. ".repeat(8), 20), "a loop by compression ratio, whatever the length");
  assert.ok(!looping(SENTENCE, 4));
  assert.ok(compressionRatio(four) > 2.4, `ratio ${compressionRatio(four)}`);
});

// ── What the agent sees ─────────────────────────────────────────────────────

const caf = Buffer.concat([Buffer.from("caff"), Buffer.alloc(32)]);

test("a low-confidence transcript is labelled so the agent asks for a resend", async () => {
  const [b] = await toBlocks(caf, "audio/x-caf", "v.caf", {
    transcribe: async () => ({ text: "Oh, oh. Oh, oh. Oh, I.", seconds: 10, doubts: ["the same word repeated"], audioId: "0123456789abcdef" }),
  });
  const text = (b as { text: string }).text;
  assert.match(text, /LOW CONFIDENCE \(the same word repeated\)/);
  assert.match(text, /Don't act on it/);
  assert.match(text, /0123456789abcdef/);
  assert.match(text, /\nOh, oh\. Oh, oh\. Oh, I\.$/);
});

test("a confident transcript keeps the ordinary label", async () => {
  const [b] = await toBlocks(caf, "audio/x-caf", "v.caf", { transcribe: async () => ({ text: "Call Verizon.", seconds: 3, doubts: [] }) });
  const text = (b as { text: string }).text;
  assert.doesNotMatch(text, /LOW CONFIDENCE/);
  assert.match(text, /transcription can mishear names and numbers\]\nCall Verizon\.$/);
});
