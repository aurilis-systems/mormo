# Voice notes: how they become text

Voice notes are transcribed on the host. The audio never leaves it; only the resulting text
goes to the model, like any message. The code is `src/agent/voice.ts`; the agent-facing label is
built in `src/agent/attachments.ts`; the wiring is in `src/main.ts`.

## What it was (before 2026-12-11)

Investigated after a 10 s note on 2026-12-10 came through as "It still feels like it. You get
it. I have to give it. Oh, oh. Oh, oh. Oh, I.", which was noise or a pocket recording.

| | |
|---|---|
| Engine | whisper.cpp v1.9.5, built from source by `scripts/setup-whisper.sh` |
| Model | `ggml-large-v3-turbo-q8_0.bin`: large-v3 encoder with the 4-layer "turbo" decoder, 8-bit quantised |
| Language | `auto` (`voice.language` in config): whisper guessed the language per note |
| Preprocessing | ffmpeg to 16 kHz mono 16-bit WAV, nothing else |
| VAD / silence handling | none: silence and noise went to whisper as they were |
| Prompt / vocabulary | none |
| Confidence | none: whatever whisper printed went to the agent as the owner's message |
| Speed | `--audio-ctx` shrinks the encoder window to the note's length; an 11 s note took 3.4 s (was 4.7 s) with 16 threads |
| Audio kept | no: deleted as soon as it was transcribed |

Whisper never answers "nothing here". Given silence or noise it still writes sentences, usually
looping on a word or phrase, and with `auto` it can also pick the wrong language for noise. That
text then reached the agent with the same label as a clean transcript.

## What it is now

1. **ffmpeg, as before**: whatever container the channel uses (m4a/AAC, CAF, Ogg/Opus, AMR, MP3)
   to 16 kHz mono WAV, fed on stdin with only the pipe protocol allowed.
2. **Silence trim** (`TRIM_FILTER`): a second ffmpeg pass over that WAV with an 80 Hz high-pass
   (handling and wind rumble) and `silenceremove`: leading silence goes, and any pause
   quieter than -50 dB for over 0.6 s is cut to 0.3 s. That pause rule left about 0.9 s at the
   end, so the end is trimmed again (reverse, trim the start, reverse back): trailing silence is
   where whisper starts repeating itself. If less than 0.5 s is left, the note is
   "no speech recognised" and **whisper isn't run at all**, so silence can't turn into words.
   This is energy-based: it removes silence, not noise. Noise that whisper turns into words is
   caught by step 5.
3. **English first** (`voice.language = "en"`): no per-note language guess for noise to fool.
4. **Vocabulary hint**: whisper's `--prompt` gets the configured terms (`voice.vocabulary`:
   Mormo, Pasiphae, Mysafe, Ganymede, Callisto, Jovitrack, Aave, wstETH, Safe, Signal, Verizon,
   CPD, Proton, Turo) followed by names from the 300 newest saved notes (capitalised words that
   aren't the first of a sentence or a common word, most frequent first), capped at 600
   characters because whisper only reads the last ~224 tokens of a prompt. It's rebuilt for every
   note, so a newly saved name helps the next note. The prompt only goes to the local whisper
   process (as an argument, so it is visible in the host's process list while whisper runs).
5. **Confidence check** (`assessTranscript`), on whisper's full JSON output
   (`--output-json-full`, which carries each token's probability). Any one of these makes the
   transcript low-confidence:
   - the same word 4+ times running, or the same 2 to 4 words 3+ times running;
   - a quarter or more of the words are sounds (oh, uh, um, ah, hmm, ...), at least three of them;
   - gzip compression ratio over 2.4 (whisper's own threshold for looping output), on 50+ characters;
   - average token log-probability under -1.0 (whisper's own threshold);
   - more than 6 words per second of speech (fast speech is about 4);
   - a stock caption whisper invents over silence ("thanks for watching", "subtitles by", ...);
   - 70% or more of the words come from the vocabulary hint (a prompted whisper reading its prompt back).

   whisper.cpp's JSON has no per-segment no-speech probability, so that signal is covered by the
   silence trim instead. `--suppress-nst` keeps "[MUSIC]"-style tokens out of the text.
5a. **Loops on clean short notes** (2026-12-29: a 4 s note came back as its one sentence 4
   times, an 8 s note 13 times, every word right; `voice_retranscribe` reproduced it, so it was
   decoding, not a double upload). Each whisper pass now:
   - runs with `--max-context 0`: no conditioning on previous text, so a sentence already written
     can't prime whisper to write it again (the vocabulary `--prompt` still applies);
   - is retried at temperature 0.4, then 0.8, when the text compresses like a loop (gzip ratio
     over 2.4 on 50+ characters) or repeats a sentence the clip can't hold. The retries also drop
     `--audio-ctx`, since a shrunken encoder window is itself known to make whisper loop. The
     least repetitive attempt is kept;
   - as a last guard (`collapseRepeats`), cuts each run of an exact repeated sentence (case and
     punctuation aside) to one, but only when the text has more than 3 words per second of
     trimmed speech, which a real repeat ("No. No. No.") doesn't reach. The confidence check
     then runs on the collapsed text.

   A clean note still costs one pass; a looping one up to three per language.
6. **Auto-detect as a fallback** (`voice.fallback_language = "auto"`): only when the English pass
   is low-confidence, whisper runs again with language detection, and that result is used only if
   it has fewer doubts. A clean note costs one pass; a doubtful one, two.
7. **Label for the agent**: a doubtful transcript arrives as
   `[voice note, 0:10, ...: LOW CONFIDENCE (the same word repeated; ...). ... Don't act on it ...]`
   followed by the text, and the system prompt tells the agent to say it didn't come through and
   ask for a resend or typed message instead of acting. A clean one keeps the usual label.
8. **Audio kept 24 h**: the owner's own notes (not mail attachments) are saved in
   `<home>/voice/` (0700 directory, 0600 files, random ids) before transcribing; an hourly prune
   removes anything older than a day. The id appears in the transcript label (and in the error if
   transcription failed), and `voice_retranscribe` (read-only, no approval) transcribes it again,
   optionally with `language: "auto"` or a language code.

The 2026-12-10 text trips two checks (a word repeated five times running; 5 of 18 words are
"oh"), so it would now arrive marked low-confidence; `test/voice.test.ts` checks exactly that.

## Model size and timings

The model stays `large-v3-turbo-q8_0`. It is already the large-v3 encoder; the only bigger option
is full `large-v3`, whose 32-layer decoder (against turbo's 4) makes decoding several times slower
on a CPU for little accuracy gain on English. The target was a 30 s clip in about 10 s.

**Not measured in this change**: the build sandbox can't run whisper-cli, so there are no new
timings here. The only measured figure is the one above (11 s note, 3.4 s, turbo, 16 threads),
which extrapolates (unverified) to well under 10 s for a 30 s clip. The silence trim shortens what whisper hears, and
the fallback pass doubles the time only for doubtful notes. To time it on the host, with a
30 s 16 kHz WAV:

    time /opt/whisper/bin/whisper-cli -m /opt/whisper/models/ggml-large-v3-turbo-q8_0.bin -f clip.wav -l en -t 16 -nt -np

and the same with `ggml-large-v3.bin` to compare. `voice.model` in config switches models
without a code change; `scripts/setup-whisper.sh` only fetches the turbo model.

## Not done

- **Neural VAD** (Silero, whisper.cpp's `--vad`): it needs a model file that
  `scripts/setup-whisper.sh` doesn't fetch, and that script can't be changed by a self-edit build.
  The energy-based trim plus the confidence checks cover the reported case; Silero would also
  drop non-speech noise (rustling, traffic) before whisper sees it.

## Config

    [voice]
    language = "en"             # tried first
    fallback_language = "auto"  # on a low-confidence first pass; "" turns it off
    vocabulary = ["Mormo", "Pasiphae", ...]  # replaces the default list
