// The chat: one thread, newest at the bottom, above the composer. What waits on the owner is also
// in a strip on top (waiting()), so nothing said since can bury it. A notice, alert or task card is
// one line until tapped, unless it wants something.
const GROUP_MS = 5 * 60000,
  waiting = new Set();
let after = 0,
  oldest = 0,
  first = true,
  timer,
  typing = false,
  polling = false,
  repoll = false,
  stripKey = '',
  lastHead = null;
function transcript(p, f) {
  if (f.transcript == null && !f.gone) {
    p.textContent = 'Transcribing…';
    p.className = 'tr meta';
    waiting.add(f.id);
  } else {
    p.textContent = f.transcript || '(no transcript)';
    p.className = 'tr';
    waiting.delete(f.id);
  }
}
function files(fs) {
  const d = el('div', 'mf');
  for (const f of fs) {
    const u = API + 'file/' + f.id;
    if (f.kind === 'audio') {
      const w = el('div', 'au');
      if (f.gone) w.append(el('span', 'chip', 'voice note · no longer kept'));
      else {
        const a = el('audio');
        a.controls = true;
        a.preload = 'metadata';
        a.src = u;
        w.append(a);
      }
      const p = el('p');
      p.dataset.f = f.id;
      transcript(p, f);
      w.append(p);
      d.append(w);
      continue;
    }
    if (f.gone) {
      d.append(el('span', 'chip', f.name + ' · no longer kept'));
      continue;
    }
    if (f.kind === 'video' && f.own) {
      const w = el('div', 'au');
      const v = el('video');
      v.controls = true;
      v.playsInline = true;
      v.preload = 'metadata';
      v.src = u;
      const a = el('a', 'chip', f.name + ' · ' + size(f.size));
      a.href = u;
      a.download = f.name;
      w.append(v, a);
      d.append(w);
      continue;
    }
    if (f.kind === 'video') {
      d.append(el('span', 'chip', f.name + ' · video · ' + size(f.size)));
      continue;
    }
    if (f.kind === 'image') {
      const a = el('a', 'ph');
      a.href = u;
      a.target = '_blank';
      a.rel = 'noopener';
      const i = el('img');
      i.src = u;
      i.alt = f.name;
      i.loading = 'lazy';
      i.addEventListener('error', () => a.replaceWith(el('span', 'chip', f.name + ' · no longer kept')));
      a.append(i);
      d.append(a);
    } else {
      const a = el('a', 'chip', f.name + ' · ' + size(f.size));
      a.href = u;
      a.download = f.name;
      d.append(a);
    }
  }
  return d;
}
// A message's header: the sender in their color, its kind if an event, and its time in the reader's
// zone. The next message from the same sender, of the same kind, within 5 minutes shares it.
function msgHead(who, kind, at, fallback) {
  const h = el('p', 'mh');
  h.append(el('span', 'who', who));
  if (kind) h.append(' · ' + kind);
  h.append(' · ');
  if (at) {
    const t = el('button', 'tm', stamp(at, zone(), prefs.city));
    t.type = 'button';
    t.dataset.at = String(at);
    h.append(t);
  } else h.append(fallback || '');
  return h;
}
// A system message's card, folded to its title and state; its buttons unfold it when they matter (cards.js).
function eventCard(m) {
  const c = el('details', 'sc'),
    s = el('summary');
  s.append(el('span', 'st', m.card.title), ' ', el('span', 'ss', m.card.status));
  s.addEventListener('click', () => (c.dataset.touched = '1'));
  c.append(s, el('p', 'sk', m.card.kind), mdDoc(m.doc));
  const b = m.alert ? buttonsFor('alert', m.alert) : m.reminder ? buttonsFor('reminder', m.reminder, m.at || 0) : null;
  if (b) {
    c.append(b.box);
    b.draw();
  }
  return c;
}
// One message. `head` is the last header drawn above it: the same sender and kind within five minutes shares it.
function draw(m, head) {
  const ev = m.kind && m.kind !== 'reply';
  const who = m.role === 'owner' ? 'you' : 'mormo',
    key = who + '|' + (ev ? m.kind : '');
  const cont = !!head && head.key === key && m.at && m.at - head.at < GROUP_MS && m.at >= head.at;
  const d = el('div', 'msg ' + (m.role === 'owner' ? 'me' : 'mo') + (ev ? ' ev' : '') + (cont ? ' cont' : ''));
  if (!cont) d.append(msgHead(who, ev ? m.kind : '', m.at, m.time));
  if (m.doc) {
    d.append(m.card ? eventCard(m) : mdDoc(m.doc));
    for (const n of m.notes || []) {
      const p = el('p', 'note');
      p.append(body(n));
      d.append(p);
    }
  } else if (m.text) {
    const t = el('p', 'mt');
    t.append(body(m.text));
    d.append(t);
  }
  if (m.files) d.append(files(m.files));
  for (const b of m.approvals || []) {
    const c = el('section', 'appr');
    c.dataset.batch = String(b);
    c.append(el('p', 'meta', 'Approval'));
    d.append(c);
    cards.delete(b);
    open.add(b);
  }
  return { el: d, head: { key, at: m.at || 0 } };
}
const atEnd = () => {
  const l = $('log');
  return l.scrollHeight - l.scrollTop - l.clientHeight < 80;
};
function toEnd() {
  const l = $('log');
  l.scrollTop = l.scrollHeight;
  $('latest').hidden = true;
}
function addMsgs(ms) {
  const l = $('log'),
    near = atEnd();
  let n = 0;
  for (const m of ms) {
    if (m.id <= after) continue;
    const r = draw(m, lastHead);
    lastHead = r.head;
    if (live) live.before(r.el);
    else l.append(r.el);
    after = Math.max(after, m.id);
    if (!oldest) oldest = m.id;
    n++;
  }
  if (n) $('empty').hidden = true;
  if (n && (near || first)) toEnd();
  else if (n) $('latest').hidden = false;
  first = false;
}
// Earlier messages go in above, and the thread stays where the reader has it.
async function earlier() {
  const b = $('older'),
    l = $('log');
  b.disabled = true;
  try {
    const r = await fetch(API + 'messages?before=' + oldest, { headers: { accept: 'application/json' } });
    if (!r.ok) throw new Error(r.status);
    const j = await r.json(),
      f = document.createDocumentFragment(),
      was = l.scrollHeight;
    let head = null;
    for (const m of j.messages) {
      const d = draw(m, head);
      head = d.head;
      f.append(d.el);
    }
    b.after(f);
    if (j.messages.length) oldest = j.messages[0].id;
    b.hidden = !j.more;
    update(j.cards);
    alertsUpdate(j.alerts);
    remindersUpdate(j.reminders);
    l.scrollTop += l.scrollHeight - was;
  } catch (e) {
    say('Not loaded: ' + e.message);
  } finally {
    b.disabled = false;
  }
}
$('older').addEventListener('click', earlier);
$('latest').addEventListener('click', toEnd);
$('log').addEventListener('scroll', () => {
  if (atEnd()) $('latest').hidden = true;
});
// The strip under the nav: each approval waiting, how long it has, and urgent alerts still open.
function strip(approvals, alerts) {
  const rows = [
    ...approvals.map(a => ['Needs your OK', a.title, left(a.expires - Date.now()) + ' left', '#batch-' + a.batch]),
    ...alerts.map(a => [cap(a.severity) + ' alert', a.title, '', '#alert-' + a.id]),
  ];
  const k = JSON.stringify(rows);
  if (k === stripKey) return;
  stripKey = k;
  const box = $('waiting');
  box.textContent = '';
  box.hidden = !rows.length;
  for (const [what, title, note, hash] of rows.slice(0, 2)) {
    const a = el('a', 'wt');
    a.href = CFG.inbox + hash;
    a.append(el('b', null, what), el('span', 'wn', title), el('span', 'meta', note));
    box.append(a);
  }
  if (rows.length > 2) {
    const a = el('a', 'wt', rows.length - 2 + ' more in the inbox');
    a.href = CFG.inbox;
    box.append(a);
  }
}
// What Mormo runs as, only while it isn't the usual mode: the others cost more.
function modeLine(v) {
  $('mode-line').hidden = v.mode === 'standard';
  $('mode-line').textContent = v.text;
}
async function poll() {
  if (polling) {
    repoll = true;
    return;
  }
  polling = true;
  clearTimeout(timer);
  try {
    const r = await fetch(
      API +
        'messages?after=' +
        after +
        (waiting.size ? '&files=' + [...waiting].join(',') : '') +
        (open.size ? '&cards=' + [...open].join(',') : '') +
        (shownAlerts.size ? '&alerts=' + [...shownAlerts].slice(-50).join(',') : '') +
        (shownReminders.size ? '&reminders=' + [...shownReminders].slice(-50).join(',') : '') +
        (document.hidden ? '' : '&fg=1'),
      { headers: { accept: 'application/json' } },
    );
    if (r.redirected || r.status === 401) {
      location.href = '/app/login';
      return;
    }
    const j = await r.json();
    if (j.prefs) {
      prefs = j.prefs;
      applyPrefs();
    }
    if (j.mode) modeLine(j.mode);
    if (j.more !== undefined) $('older').hidden = !j.more;
    if (stale && (!repoll || j.messages.some(m => m.role === 'mormo'))) unlive();
    // What's below can change heights (the strip, cards and their buttons): read to the end stays there.
    const end = atEnd();
    addMsgs(j.messages);
    update([...(j.cards || []), ...j.approvals]);
    strip(j.approvals, j.loud || []);
    badge(j.waiting || 0);
    alertsUpdate(j.alerts || []);
    remindersUpdate(j.reminders || []);
    typing = !!j.typing;
    $('typing').hidden = !typing;
    if (!!j.attach !== attach) {
      attach = !!j.attach;
      buttons();
    }
    for (const f of j.files || []) for (const p of document.querySelectorAll('[data-f="' + f.id + '"]')) transcript(p, f);
    if (end) toEnd();
  } catch (e) {
  } finally {
    polling = false;
  }
  if (repoll) {
    repoll = false;
    return poll();
  }
  timer = setTimeout(poll, document.hidden ? 15000 : typing || waiting.size ? 1500 : 3000);
}
// The reply as it's written: one message at the end of the thread, replaced by the finished one
// from the log in the same frame. If this stream is down, the poll above still brings everything.
let es,
  live = null,
  stale = false,
  relisten;
function unlive() {
  stale = false;
  if (live) live.remove();
  live = null;
}
function showLive(doc) {
  const l = $('log'),
    near = l.scrollHeight - l.scrollTop - l.clientHeight < 80;
  stale = false;
  if (!live) {
    live = el('div', 'msg mo');
    live.setAttribute('aria-live', 'off');
    live.append(msgHead('mormo', '', 0, 'now'), el('div'));
    l.append(live);
  }
  live.lastChild.replaceWith(mdDoc(doc));
  if (near) l.scrollTop = l.scrollHeight;
}
function listen() {
  clearTimeout(relisten);
  if (es) es.close();
  es = null;
  if (document.hidden || !window.EventSource) return;
  const s = (es = new EventSource(API + 'stream'));
  s.onmessage = e => {
    const j = JSON.parse(e.data);
    if (j.doing) {
      $('typing').textContent = j.doing + '…';
      $('typing').hidden = false;
      return;
    }
    $('typing').textContent = 'Mormo is typing…';
    if (j.doc) return showLive(j.doc);
    stale = true;
    poll();
  };
  s.onerror = () => {
    if (s === es && s.readyState === 2) relisten = setTimeout(listen, 5000);
  };
}
function applyPrefs() {
  const r = document.documentElement.style;
  r.setProperty('--c-you', prefs.colors.you);
  r.setProperty('--c-mormo', prefs.colors.mormo);
}
// Tap a time for the full stamp, copied; tap again for the short one.
$('log').addEventListener('click', e => {
  const t = e.target && e.target.closest ? e.target.closest('.tm') : null;
  if (!t) return;
  const at = Number(t.dataset.at);
  if (t.dataset.full) {
    delete t.dataset.full;
    t.textContent = stamp(at, zone(), prefs.city);
    return;
  }
  const f = fullStamp(at, zone());
  t.dataset.full = '1';
  t.textContent = f;
  if (navigator.clipboard && navigator.clipboard.writeText)
    navigator.clipboard.writeText(f).then(
      () => say('Copied ' + f),
      () => {},
    );
});
// The iOS keyboard shrinks the visual viewport, not the layout one: the page follows it, so the
// thread and the composer stay whole above the keyboard.
const vv = window.visualViewport;
function fit() {
  const r = document.documentElement.style,
    kb = innerHeight - vv.height > 80,
    end = atEnd();
  r.setProperty('--vh', kb ? Math.round(vv.height) + 'px' : '100dvh');
  r.setProperty('--vt', kb ? Math.round(vv.offsetTop) + 'px' : '0px');
  $('composer').classList.toggle('kb', kb);
  if (end) toEnd();
}
if (vv) {
  vv.addEventListener('resize', fit);
  vv.addEventListener('scroll', fit);
}
document.addEventListener('visibilitychange', () => {
  listen();
  if (!document.hidden) poll();
});
// Links from before the inbox went to an approval's card in the thread.
function onHash(h) {
  if (/^#batch-\d+$/.test(h)) location.href = CFG.inbox + h;
}
onHash(location.hash);
applyPrefs();
buttons();
poll();
listen();
