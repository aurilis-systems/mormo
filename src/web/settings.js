// Settings: how Mormo runs, notifications on this device, how the chat looks, who is signed in,
// and the chat's history. Everything saves as it is changed.
const PUSH = API + 'push';
let pushKey = '';
function vis(id, on) {
  $(id).hidden = !on;
}
function pushSays(t, on, off) {
  $('push-state').textContent = t;
  vis('push-on', !!off);
  vis('push-test', !!on);
  vis('push-off', !!on);
  if (on) vis('push-all', true);
}
function deviceName() {
  const u = navigator.userAgent;
  const os = /iPhone/.test(u)
    ? 'iPhone'
    : /iPad/.test(u)
      ? 'iPad'
      : /Android/.test(u)
        ? 'Android'
        : /Mac OS X/.test(u)
          ? 'Mac'
          : /Windows/.test(u)
            ? 'Windows'
            : /Linux/.test(u)
              ? 'Linux'
              : 'device';
  const br = /Edg\//.test(u)
    ? 'Edge'
    : /Firefox\//.test(u)
      ? 'Firefox'
      : /Chrome\//.test(u)
        ? 'Chrome'
        : /Safari\//.test(u)
          ? 'Safari'
          : '';
  return (os + ' ' + br).trim();
}
async function pushSub() {
  const r = await navigator.serviceWorker.ready;
  return r.pushManager.getSubscription();
}
async function pushInit() {
  try {
    const r = await fetch(PUSH, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json();
    pushKey = j.key;
    vis('mirror-set', !!j.mirror);
    if (j.mirror) {
      $('mirror').value = j.mirror;
      $('mirror-to').textContent = j.mirror_to + ' also gets';
    }
    vis('push-all', j.devices > 0);
  } catch (e) {
    $('push-set').hidden = true;
    return;
  }
  if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
    const ios = /iPhone|iPad/.test(navigator.userAgent) && !navigator.standalone;
    return pushSays(
      ios
        ? 'On iPhone, add Mormo to the Home Screen first (Share, then Add to Home Screen) and open it from there.'
        : "This browser can't show notifications.",
    );
  }
  if (Notification.permission === 'denied') return pushSays("Notifications are blocked for Mormo in this browser's settings.");
  const s = Notification.permission === 'granted' ? await pushSub() : null;
  if (!s) return pushSays('Off on this device.', false, true);
  // Seen again: tell the server, so a subscription it pruned or one the browser renewed is current.
  try {
    await post(PUSH, { action: 'subscribe', subscription: s.toJSON(), device: deviceName() });
    pushSays('On for this device.', true);
  } catch (e) {
    pushSays('Not saved: ' + e.message, false, true);
  }
}
$('push-on').addEventListener('click', async () => {
  const b = $('push-on');
  b.disabled = true;
  try {
    const p = await Notification.requestPermission();
    if (p !== 'granted')
      return pushSays(
        p === 'denied' ? "Notifications are blocked for Mormo in this browser's settings." : 'Not turned on.',
        false,
        p !== 'denied',
      );
    const r = await navigator.serviceWorker.ready;
    const s = await r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: unb(pushKey) });
    await post(PUSH, { action: 'subscribe', subscription: s.toJSON(), device: deviceName() });
    pushSays('On for this device.', true);
  } catch (e) {
    pushSays('Not turned on: ' + e.message, false, true);
  } finally {
    b.disabled = false;
  }
});
$('push-test').addEventListener('click', async () => {
  const b = $('push-test');
  b.disabled = true;
  try {
    const s = await pushSub();
    if (!s) throw new Error('not subscribed here');
    const j = await post(PUSH, { action: 'test', endpoint: s.endpoint });
    $('push-state').textContent = j.delivered
      ? 'Test sent. It should arrive in a few seconds.'
      : "The push service didn't take it; try turning notifications off and on.";
  } catch (e) {
    $('push-state').textContent = 'Test failed: ' + e.message;
  } finally {
    b.disabled = false;
  }
});
$('push-off').addEventListener('click', async () => {
  try {
    const s = await pushSub();
    if (s) {
      await post(PUSH, { action: 'unsubscribe', endpoint: s.endpoint });
      await s.unsubscribe();
    }
    pushSays('Off on this device.', false, true);
  } catch (e) {
    $('push-state').textContent = 'Not turned off: ' + e.message;
  }
});
$('push-all').addEventListener('click', async () => {
  if (!confirm('Stop notifications on every device, this one included?')) return;
  try {
    await post(PUSH, { action: 'unsubscribe', all: true });
    const s = await pushSub();
    if (s) await s.unsubscribe();
    vis('push-all', false);
    pushSays('Off on every device.', false, true);
  } catch (e) {
    $('push-state').textContent = 'Not turned off: ' + e.message;
  }
});
$('mirror').addEventListener('change', async () => {
  try {
    await post(PUSH, { action: 'mirror', value: $('mirror').value });
    say('Setting saved.');
  } catch (e) {
    say('Not saved: ' + e.message);
  }
});
// Mode: how Mormo runs, as the server last gave it.
// A tap goes through mode_set's own code on the server and applies from the next message.
let modeKey = '';
function drawMode(v) {
  const k = JSON.stringify(v);
  if (k === modeKey) return;
  modeKey = k;
  $('mode-set').hidden = false;
  $('mode-now').textContent = 'Now: ' + v.text + '.';
  const box = $('mode-pick');
  box.textContent = '';
  for (const m of v.modes) {
    const on = m.mode === v.mode,
      b = el('button', on ? 'btn pri' : 'btn', m.mode + ' · ' + (m.cost === 1 ? '1x' : '~' + m.cost + 'x'));
    b.type = 'button';
    b.title = m.model;
    b.setAttribute('aria-pressed', String(on));
    b.addEventListener('click', () => pickMode(m.mode, b));
    box.append(b);
  }
  const d = $('mode-dur');
  if (!d.options.length) {
    for (const o of v.durations) {
      const x = el('option', null, o.label);
      x.value = o.key;
      d.append(x);
    }
    d.value = 'day';
  }
  if (v.mode !== 'standard' && !v.until) d.value = 'changed';
}
async function pickMode(m, x) {
  if (x) x.disabled = true;
  try {
    drawMode(await post(API + 'mode', m === 'standard' ? { mode: m } : { mode: m, duration: $('mode-dur').value }));
    say('Mode set to ' + m + '. It applies from your next message.');
  } catch (e) {
    say('Not changed: ' + e.message);
  } finally {
    if (x) x.disabled = false;
  }
}
$('mode-dur').addEventListener('change', () => {
  const v = modeKey ? JSON.parse(modeKey) : null;
  if (v && v.mode !== 'standard') pickMode(v.mode);
});
// Display settings, per user on the server: sender colors and the zone times show in.
let ZONES = [];
try {
  ZONES = Intl.supportedValuesOf('timeZone');
} catch (e) {}
function findZone(q) {
  const s = q.trim().toLowerCase().replace(/\s+/g, '_');
  if (!s) return '';
  return (
    ZONES.find(z => z.toLowerCase() === s) ||
    ZONES.find(z => z.toLowerCase().split('/').pop() === s) ||
    ZONES.find(z => z.toLowerCase().includes(s)) ||
    ''
  );
}
function applyPrefs() {
  const r = document.documentElement.style;
  r.setProperty('--c-you', prefs.colors.you);
  r.setProperty('--c-mormo', prefs.colors.mormo);
  for (const w of ['you', 'mormo']) {
    const box = $('col-' + w);
    box.textContent = '';
    for (const p of CFG.presets) {
      const b = el('button', 'sw');
      b.type = 'button';
      b.setAttribute('aria-label', p.name + ' for ' + w);
      b.setAttribute('aria-pressed', String(p.hex === prefs.colors[w]));
      const s = el('span');
      s.style.background = p.hex;
      b.append(s);
      b.addEventListener('click', () => savePrefs({ colors: { [w]: p.hex } }));
      box.append(b);
    }
    $('pick-' + w).value = prefs.colors[w];
  }
  $('tz').value = prefs.tz === 'auto' ? '' : prefs.tz;
  $('tz-city').checked = !!prefs.city;
  $('tz-note').textContent =
    'Local times show in ' +
    zcity(zone()) +
    (prefs.tz === 'auto' ? ', from this device.' : '.') +
    ' Clear the box for auto (device).';
}
async function savePrefs(p) {
  try {
    prefs = await post(API + 'prefs', p);
    applyPrefs();
    say('Settings saved.');
  } catch (e) {
    say('Not saved: ' + e.message);
  }
}
for (const w of ['you', 'mormo']) $('pick-' + w).addEventListener('change', e => savePrefs({ colors: { [w]: e.target.value } }));
{
  const dl = $('tz-list');
  const o = el('option');
  o.value = 'auto (device)';
  dl.append(o);
  for (const z of ZONES) {
    const x = el('option');
    x.value = z;
    x.label = zcity(z);
    dl.append(x);
  }
}
$('tz').addEventListener('change', () => {
  const v = $('tz').value.trim();
  if (!v || /^auto/i.test(v)) return savePrefs({ tz: 'auto' });
  const z = findZone(v);
  if (!z) return say('No time zone found for "' + v + '".');
  savePrefs({ tz: z });
});
$('tz-city').addEventListener('change', e => savePrefs({ city: !!e.target.checked }));
$('others').addEventListener('click', async e => {
  if (!confirm('Sign out every other device? Each needs its passkey or password again.')) return;
  e.target.disabled = true;
  try {
    const j = await post(API + 'signout', {});
    $('sessions').textContent = 'Signed in on this device only.';
    $('others').hidden = true;
    say(j.message);
  } catch (x) {
    say('Not done: ' + x.message);
    e.target.disabled = false;
  }
});
// History: starting over hides it and can be undone; erasing deletes it, so it takes the passkey.
function historySays(h) {
  $('hist-now').textContent = h.text;
  $('fresh').hidden = !h.shown;
  $('unhide').hidden = !h.hidden;
}
async function historyDo(b, body) {
  b.disabled = true;
  try {
    const j = await post(API + 'history', body);
    if (j.history) historySays(j.history);
    say(j.message);
  } catch (e) {
    say('Not done: ' + e.message);
  } finally {
    b.disabled = false;
  }
}
$('fresh').addEventListener('click', e => historyDo(e.target, { action: 'start_over' }));
$('unhide').addEventListener('click', e => historyDo(e.target, { action: 'show_again' }));
$('erase').addEventListener('click', async e => {
  const older = $('erase-what').value;
  if (!confirm('Erase ' + $('erase-what').selectedOptions[0].textContent.toLowerCase() + ' for good? This can’t be undone here.')) return;
  const b = e.target;
  b.disabled = true;
  try {
    const c = await post(API + 'history', { action: 'erase', step: 'begin', older });
    const assertion = await passkey(c);
    await historyDo(b, { action: 'erase', step: 'finish', challenge: c.challenge, assertion });
  } catch (x) {
    say('Nothing erased: ' + x.message);
    b.disabled = false;
  }
});
if (CFG.mode) drawMode(CFG.mode);
if (CFG.history) historySays(CFG.history);
applyPrefs();
pushInit();
