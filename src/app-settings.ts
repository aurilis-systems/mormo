import * as ui from "./ui/index.js";
import type { Nav } from "./app-nav.js";
import { appPage, OUT, type AppPageOut } from "./app-page.js";
import type { ModeView } from "./app-mode.js";
import type { AppPrefs } from "./app-prefs.js";
import { SENDER_PRESETS } from "./ui/sender-colors.js";
import { ERASE, type HistoryView } from "./history.js";

// Settings: how Mormo runs, notifications, how the chat looks, who is signed in, and the chat's
// history. The script is src/web/settings.js; its requests go to the chat's routes (src/app-chat.ts).

export interface SettingsView {
  prefs?: AppPrefs;
  mode?: ModeView;
  history?: HistoryView;
  /** Live sessions, this one counted. */
  sessions: number;
  version: string;
}

export function settingsPage(v: SettingsView, nav: Nav): AppPageOut {
  const others = v.sessions - 1;
  return appPage({
    title: "Settings",
    nav,
    prefs: v.prefs,
    body: `${OUT}<div id="mode-set" hidden><h2>Mode</h2><p id="mode-now" class="meta"></p>
<div id="mode-pick" class="acts" role="group" aria-label="Mode"></div>
<label for="mode-dur" class="ah">Smart and fast last</label><select id="mode-dur"></select>
<p class="meta">Costs are rough, against standard. A change applies from your next message.</p></div>
<div id="push-set"><h2>Notifications</h2><p id="push-state" class="meta">Checking…</p>
<div class="acts"><button type="button" id="push-on" class="btn pri" hidden>Turn on notifications</button><button type="button" id="push-test" class="btn" hidden>Send test notification</button><button type="button" id="push-off" class="btn" hidden>Turn off here</button><button type="button" id="push-all" class="btn" hidden>Turn off on all devices</button></div>
<div id="mirror-set" hidden><label for="mirror" class="ah" id="mirror-to"></label><select id="mirror"><option value="all">Everything</option><option value="urgent">Urgent and critical alerts only</option><option value="off">Nothing</option></select>
<p class="meta">It also gets anything a notification couldn't reach.</p></div></div>
<h2>Display</h2><p class="ah">Sender colors</p>
<div class="cl"><span class="meta">you</span><span id="col-you"></span><input type="color" id="pick-you" aria-label="Custom color for you"></div><div class="cl"><span class="meta">mormo</span><span id="col-mormo"></span><input type="color" id="pick-mormo" aria-label="Custom color for mormo"></div>
<label for="tz" class="ah">Time zone for local times</label><input id="tz" list="tz-list" placeholder="auto (device)" autocomplete="off" spellcheck="false" aria-describedby="tz-note"><datalist id="tz-list"></datalist>
<p id="tz-note" class="meta"></p><label class="ck"><input type="checkbox" id="tz-city">Show the city name instead of "local"</label>
<h2>Signed in</h2><p id="sessions" class="meta">${others > 0 ? `This device and ${others} other session${others === 1 ? "" : "s"}. A session lasts 30 days.` : "Signed in on this device only."}</p>
<div class="acts"><button type="button" id="others" class="btn"${others > 0 ? "" : " hidden"}>Sign out other devices</button></div>
${
  v.history
    ? `<h2>Chat history</h2><p id="hist-now" class="meta"></p>
<p>Start over clears the chat and begins a new conversation. Mormo keeps its notes, and you can bring the messages back.</p>
<div class="acts"><button type="button" id="fresh" class="btn">Start over</button><button type="button" id="unhide" class="btn" hidden>Show earlier messages</button></div>
<p>Erase deletes messages from this server for good, both what you see and what the model was sent. It asks for your passkey.</p>
<div class="acts"><select id="erase-what" aria-label="What to erase">${Object.entries(ERASE).map(([k, t]) => `<option value="${k}">${t}</option>`).join("")}</select><button type="button" id="erase" class="btn inv">Erase</button></div>
<p class="meta">Not touched: <a href="/app/library/files">files</a>, notes, approvals, alerts, tasks, briefs and reports. Out of reach here: encrypted backups, which expire after 90 days, snapshots taken before deploys, which stay until they're removed on the server, and what the model's maker keeps under its own terms.</p>`
    : `<div hidden><p id="hist-now"></p><button id="fresh"></button><button id="unhide"></button><select id="erase-what"></select><button id="erase"></button></div>`
}
<h2>About</h2><p class="meta">Mormo ${ui.esc(v.version)} · <a href="/app/ops/system">what it runs on</a></p>`,
    scripts: ["settings.js"],
    styles: ["cards.css", "settings.css"],
    cfg: { presets: SENDER_PRESETS, mode: v.mode, history: v.history },
  });
}
