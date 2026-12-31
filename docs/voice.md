# Voice notes

Voice notes are turned into text on your server, by whisper.cpp. The recording never leaves it, and only the
text goes to the model. Install it with `scripts/setup-whisper.sh`. The code is `src/agent/voice.ts`.

## How it works

1. ffmpeg converts the recording, whatever format it came in.
2. Silence is cut out, because Whisper invents words for silence. If less than half a second of speech is
   left, Mormo says it heard nothing.
3. Whisper runs in English first, with a hint of names to expect: `vocabulary` from the config, and names
   from your recent notes.
4. The result is checked for signs that it's wrong, such as repeated words, mostly "um" and "oh", a stock
   caption like "thanks for watching", or low confidence from Whisper itself.
5. A doubtful result is tried again with the language detected. If it's still doubtful, Mormo is told not
   to act on it and asks you to resend.
6. A short note whose sentence comes back several times over is transcribed again, and any repeats left are
   removed.

Recordings are kept for 24 hours, so "try that voice note again" works. A note can be up to 20 minutes, or 10
when recorded in the app.

## Settings

```toml
[voice]
language = "en"               # tried first
fallback_language = "auto"    # tried when the first result is doubtful; "" turns it off
vocabulary = ["Mormo", "Aave", "wstETH"]   # names and jargon; replaces the built-in list
```

`model` picks another Whisper model file. The setup script downloads `large-v3-turbo`, 8-bit. An 11-second
note took 3.4 seconds with it, on 16 threads.

## Known limits

Silence is cut by loudness, so rustling and traffic still reach Whisper, and the checks have to catch what it
makes of them. [The investigation](archive/2026-12/voice.md) behind these steps has the thresholds and
the notes that went wrong.
