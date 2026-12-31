# The app chat's composer

The chat panel on the app home (mormo.pasiphae.io, also installed as an iOS home-screen PWA)
sends text, photos, camera shots, files and voice notes. The code is `src/app-chat.ts` (routes,
markup, client script) and `src/app-uploads.ts` (checking and keeping uploads). Tests:
`test/app-chat.test.ts` and `test/app-uploads.test.ts`.

## Layout

One row, pinned to the bottom of the screen above the safe area:

- **+** opens a small menu: Photos (library, several at once), Camera (`capture=environment`)
  and File (PDF, .txt, .md, .csv, .json).
- The input grows from one line to about five, then scrolls. Placeholder "Message Mormo". It
  uses the page background with a thin border, 16px text so iOS doesn't zoom in.
- While the input is empty and nothing is attached, the **mic** sits where send goes. Once
  there is text or an attachment, it's the **send** arrow. Cmd/Ctrl+Enter also sends.
- Every button is at least 44 by 44 px.
- With the iOS keyboard open, the composer moves up by the difference between the layout
  viewport and the visual viewport (`visualViewport`), so it stays in sight.

Attachments queue above the row as thumbnails (photos) or file tiles, each with its upload
progress, an X to cancel or remove, and on failure the server's reason and a Retry. Text typed
with attachments goes as their caption. Send waits until every upload is done.

**Paste and drop.** Pasting images or files into the input attaches them the same way + does:
same thumbnails, X, limits and checks, several at once. That covers a screenshot, a copied image
and a copied file. Pasted rich text goes in as its plain text, even when the clipboard also holds
a rendering of it as an image. Plain text pastes as usual. On a desktop, files dragged onto the
page attach the same way, and the composer shows a dashed outline while they're over it. The
paste decision is `pasteAction` in `PANEL_HELPERS`. It works in the iOS home-screen app (iOS
puts copied photos on the clipboard as files) and in desktop browsers.

The thread sits in a bordered panel. Sender and time are in Berkeley Mono, served by Mormo from
`/briefs/font/` as the briefs do (the device's mono when the font isn't installed). Photos show
as thumbnails that open full size, voice notes as an audio player with the transcript under it
("Transcribing…" until it comes, "(unclear)" in front when the server doubted it), and files as
chips that download. Approvals are bordered cards with "Approve with passkey" and "Deny". Alert
cards have Acknowledge, Snooze and Investigate ([alert-actions.md](alert-actions.md)). Light and
dark follow the device; no emoji.

**Sender colors.** Each message has a colored left rule and a tinted lowercase label, "you" or
"mormo". The defaults are warm orange for you and teal for mormo. The label mixes the color
toward the text color, so it stays legible in light and dark mode. Settings offers eight presets
(`src/ui/sender-colors.ts`, where hex is allowed) and a custom color picker for each.

**Time line.** A message's header shows its time as `2026-12-30 03:23 UTC (22:23 local)`. The
local time is in the browser's zone, with the same day marker as everywhere else when its date
differs from the UTC date: `(22:23[-1] local)`. Messages from the same sender, of the same kind,
within 5 minutes of the one before share one header. Tapping a time shows the full stamp
(seconds, both dates, the zone's name) and copies it, and tapping again switches back. In
Settings the zone can be set by searching for a city, or left on "auto (device)" by clearing
the box. Another option shows the city name instead of "local". All of this is display only:
message text, stored times and what Mormo sends are unchanged.

The colors and time settings are stored per user on the server (`src/app-prefs.ts`, kv
`app.prefs.<user>`). Every device shows the same settings, and they come with the first poll.
`POST /app/chat/prefs` validates them: colors must be `#rrggbb` and the zone a real IANA zone.

Settings also show the mode (standard, smart or fast), its model, when it lapses, and each
mode's rough cost from `MODE_COST` in `src/agent/mode.ts`. Every poll carries the mode, so a
switch made in the chat shows without a reload. `POST /app/chat/mode` (`src/app-mode.ts`) takes
`{mode, duration}` with duration `hour`, `day` (the `mode_set` default) or `changed`, none for
standard, and refuses anything else. It goes through `switchMode` as `mode_set` does and is
logged as `mode_set`. It needs no approval, since the owner pressed it in their own session.

## Replies as they're written

`/app/chat/stream` sends server-sent events to the open panel (`AppChat.stream`, `src/chat-live.ts`):
the reply so far, what Mormo is doing ("Searching the web…"), or that there is something to fetch.
The 3-second poll stays, so if the stream is down everything still arrives, only later. What is
stored, pushed and sent to Signal is always the finished reply, which replaces the draft.

- The fact check still comes first. Until something was looked up, only whole sentences up to the
  first one it would want to check are shown (`releasable`, `src/agent/factcheck.ts`); the rest
  waits for its verdict. After a web search the reply shows word by word, though the API usually
  sends a searched answer all at once.
- Codes are taken out as in any message, and unfinished markdown is held back until it's whole.
- Only turns the owner is waiting on are streamed (`Shown`, `src/agent/agent.ts`). If a stream
  breaks off, the request is made once more without streaming.
- The session is checked again every 20 seconds while a stream is open.

The `agent: step` log line has `ms`, and `first_ms` when text could be shown before the step ended.
Tests: `test/live-reply.test.ts`.

## Voice notes

- **Touch:** hold the mic to record, release to send. Slide left past about 100px, or tap X, to
  cancel. Slide up to lock, then tap send when done. A timer and a "slide left to cancel" hint
  show while recording. A tap shorter than half a second cancels and says to hold.
- **Mouse or keyboard:** click the mic to start, click send to stop and send, X or Escape to cancel.
- The microphone is asked for on first use only. If the first hold ends while the permission
  prompt is up, nothing is recorded and the panel says the mic is ready. If access is denied,
  the panel says how to allow it in Settings.
- `MediaRecorder` records `audio/mp4` where it can (iOS Safari), otherwise WebM/Opus or Ogg.
  Recordings stop by themselves at 10 minutes.

A recording uploads like any file and is sent as a message with no text. It then goes through
the same voice pipeline as a Signal voice note: `keptVoiceNotes` keeps the audio for a day so
`voice_retranscribe` can work, whisper transcribes it, the transcript becomes the message
("the transcript above is the message"), and a doubtful one is flagged LOW CONFIDENCE so the
agent asks for a resend. `ChatLog.heard` copies the transcript to the thread.

**Playback on iOS.** iOS's `MediaRecorder` writes fragmented MP4, whose index has no duration,
so Safari's player showed 0:00 / 0:00; WebM/Ogg Opus from other browsers doesn't reliably play
on iOS at all. So on upload a voice note goes through `playableAudio` (`src/agent/voice.ts`):
AAC is copied into a plain MP4 with its index (and duration) first (`-movflags +faststart`),
anything else is encoded to AAC 96 kbit/s, and metadata is dropped. The stored file is that copy,
named `.m4a` and served as `audio/mp4`; the transcription reads it too. If ffmpeg is missing or
can't read the file, the original is kept. The player is `preload="metadata"`, so the length shows
before play, and files are served with an explicit `Content-Length` on 200 and 206 replies.

**Shown once.** One voice note once appeared as two bubbles (2026-12-30 02:43 UTC) though the
server got it once: sending it starts a poll while the regular one is still in flight, and both
appended the same new rows. Now only one poll runs at a time (a poll asked for meanwhile runs
right after, from the newest message), and a message whose id is already shown is never drawn
again. Each send also carries a client message id (`cid`, random, kept across a retry of the
same message: a voice note gets it when recorded, typed text keeps it until sent or edited).
The server remembers ids for 30 minutes and acknowledges a repeat with `duplicate: true`
instead of saying it again, so a retry after a lost reply can't double a message.

## Photos and files

Photos are re-encoded in the browser as JPEG, at most 2048px on the long side. That turns HEIC
into something the model reads, keeps a 12 MP shot under the 5 MB image limit, and drops the
location in the photo's metadata. GIFs under the limit go as they are. A photo the browser
can't decode gets an error asking for a JPEG.

Sent files reach the handler as attachments, the same as a Signal message's: images and PDFs go
to the model natively through the Files API, and text files go inline.

## Server side and security

- `POST /app/chat/upload`: raw bytes, one file per request, behind the app session (owner only).
  It isn't JSON, so instead of the JSON check it needs the exact app Origin, a same-origin
  fetch, and an `X-Upload-Name` header. No cross-site form can send that header, and a
  cross-origin script can't send it without a preflight that is never answered. Limited to 30
  uploads a minute.
- The type comes from the file's first bytes, never from the name or the declared type: JPEG,
  PNG, GIF, WebP; MP4/M4A, WebM, Ogg, WAV, MP3 audio; PDF; and UTF-8 text with no NUL bytes
  named .txt/.md/.csv/.json. Everything else is refused with a 415 that says what is accepted:
  HTML, SVG, scripts, HEIC, Office files, archives. Limits: photos 5 MB, voice notes 25 MB,
  PDFs 25 MB, text 1 MB; at most 10 files per message.
- Files are stored under random names in `<home>/app/uploads` (directory 0700, files 0600).
  They are never executed. Audio goes to ffmpeg on stdin with only the pipe protocol.
- `POST /app/chat/send` with `{text, uploads: [ids], cid}` takes the uploads all or none. Each must
  exist, be unsent and still be kept, so nothing goes out twice and the page never names a path.
- `GET /app/chat/file/<id>` serves a file back with its checked type, `nosniff`, a
  `default-src 'none'; sandbox` CSP and `no-store`. PDFs and text download rather than open on
  the app's origin. Ranges are supported for Safari's audio player, with `Content-Length` set.
- Retention is a day, the same as the dash's files and the kept voice notes. An hourly prune
  deletes files over a day old. A photo or PDF that was sent is then served from the copy Mormo
  keeps until the owner deletes it (`src/kept.ts`); for anything else the thread says "no longer
  kept", and a voice note keeps its transcript. Uploads that were never sent go entirely.
- The home page's CSP adds only same-origin fonts and media, plus `blob:` for the composer's own
  previews. Scripts still run only by nonce.
- Attachments never approve anything: a message with files skips the approval matching, as on
  Signal, and approvals still need the passkey.
