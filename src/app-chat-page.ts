import { LIMITS, CHUNK, MAX_FILES } from "./app-uploads.js";
import type { AppPrefs } from "./app-prefs.js";
import type { Nav } from "./app-nav.js";
import { appPage, ICONS, OUT, type AppPageOut } from "./app-page.js";

// The chat's page: the thread and the composer (docs/app.md). What it does is src/web/chat.js,
// cards.js and composer.js; what it talks to is src/app-chat.ts.

/** What the file picker offers: what Mormo can read. The server decides from the bytes anyway. */
const ACCEPT_FILES = ".pdf,.txt,.md,.csv,.json,.mp4,.mov,.m4v,.webm,application/pdf,text/plain,text/markdown,text/csv,application/json,video/mp4,video/quicktime,video/x-m4v,video/webm";
/** The server's limits, so the composer can refuse an oversized file before uploading it, and a video's piece size. */
const CLIENT_LIMITS = { image: LIMITS.image, pdf: LIMITS.pdf, text: LIMITS.text, video: LIMITS.video, chunk: CHUNK, files: MAX_FILES };

const COMPOSER = `<div id="composer">
<div id="menu" hidden><button type="button" id="pick-photo">${ICONS.photo}Photos</button><button type="button" id="pick-camera">${ICONS.camera}Camera</button><button type="button" id="pick-file">${ICONS.file}File</button></div>
<div id="tray" hidden></div>
<form id="say" class="row">
<button type="button" id="add" class="ib" aria-label="Attach" aria-expanded="false" hidden>${ICONS.plus}</button>
<button type="button" id="rec-x" class="ib" aria-label="Cancel recording" hidden>${ICONS.x}</button>
<div id="rec" hidden><span id="rec-dot"></span><span id="rec-time">0:00</span><span id="rec-hint" class="meta">slide left to cancel</span></div>
<textarea id="text" rows="1" placeholder="Message Mormo" aria-label="Message" autocomplete="off"></textarea>
<button type="submit" id="send" class="ib pri" aria-label="Send">${ICONS.send}</button>
<button type="button" id="mic" class="ib pri" aria-label="Voice note: hold to record, or click to start" hidden>${ICONS.mic}</button>
</form>
<input type="file" id="f-photo" accept="image/*,video/*" multiple hidden><input type="file" id="f-camera" accept="image/*" capture="environment" hidden><input type="file" id="f-file" accept="${ACCEPT_FILES}" multiple hidden>
</div>`;

export function chatPage(nav: Nav, prefs?: AppPrefs): AppPageOut {
  return appPage({
    title: "Chat",
    nav,
    prefs,
    body: `<div id="waiting" role="region" aria-label="Waiting on you" hidden></div>
<div id="chat"><div id="log" aria-live="polite"><button type="button" id="older" class="btn" hidden>Earlier messages</button><p id="empty" class="meta">No messages yet.</p></div>
<button type="button" id="latest" class="btn pri" hidden>New messages</button></div>
<p id="typing" class="meta" hidden>Mormo is typing…</p>${OUT}<a id="mode-line" class="meta" href="/app/settings" hidden></a>
${COMPOSER}`,
    scripts: ["markdown.js", "cards.js", "composer.js", "chat.js"],
    styles: ["markdown.css", "cards.css", "chat.css"],
    cfg: { limits: CLIENT_LIMITS },
  });
}
