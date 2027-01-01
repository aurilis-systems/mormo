// Approval, alert and reminder cards, the same on the chat and the inbox. Each is drawn from the
// state the server last gave, so one answered on another device changes here too. The page has a
// poll() that fetches again. Approving needs a fresh passkey check; denying needs only the session.
const cards = new Map(),
  open = new Set(),
  shownAlerts = new Set(),
  alertViews = new Map(),
  shownReminders = new Set(),
  reminderViews = new Map();
const cap = s => s.charAt(0).toUpperCase() + s.slice(1);

// Text with Mormo's own addresses as links. The server says which those are; any other stays text.
function linked(box, text, urls) {
  if (!urls) {
    box.append(text);
    return box;
  }
  for (const x of text.split(/(\bhttps?:\/\/[^\s<>"'`()[\]]+)/)) {
    const u = x.replace(/[.,;:!?]+$/, '');
    if (!urls.includes(u)) {
      box.append(x);
      continue;
    }
    const l = el('a', null, u);
    l.href = u;
    l.target = '_blank';
    l.rel = 'noopener noreferrer';
    box.append(l, x.slice(u.length));
  }
  return box;
}

function cardItems(box, a, live) {
  for (const i of a.items) {
    const p = el('div', 'it'),
      t = (a.items.length > 1 ? i.item + '. ' : '') + i.summary + (i.outcome && a.items.length > 1 ? ' · ' + i.outcome : '');
    if (live && a.items.length > 1) {
      const c = el('input');
      c.type = 'checkbox';
      c.checked = true;
      c.dataset.item = String(i.item);
      const lb = el('label');
      lb.append(c, linked(el('span'), t, i.urls));
      p.append(lb);
    } else linked(p, t, i.urls);
    if (t) box.append(p);
    if (i.more) {
      const m = el('details', 'more');
      m.append(el('summary', null, i.moreLabel || 'Full brief'), linked(el('div', 'it'), i.more, i.urls));
      box.append(m);
    }
    if (i.link && /^\/changes\/\d+$/.test(i.link)) {
      const p = el('p', 'rv'),
        l = el('a', null, 'Full review');
      l.href = i.link;
      p.append(l);
      box.append(p);
    }
    if (i.note) box.append(el('p', 'meta', i.note));
  }
}
// Every command and field in full. A ship's own review page is its details.
function details(box, a) {
  if (a.items.every(i => i.link)) return;
  const p = el('p', 'rv'),
    l = el('a', null, 'Full details');
  l.href = '/approvals/' + a.batch;
  p.append(l);
  box.append(p);
}
// Open: what it would do, with the buttons. Closed: one line, how it went, the rest a tap away.
function card(d, a) {
  const live = a.state === 'pending';
  d.textContent = '';
  d.className = 'appr ' + a.state;
  d.dataset.batch = String(a.batch);
  d.setAttribute('aria-label', 'Approval');
  if (!live) {
    const x = el('details'),
      s = el('summary');
    s.append(el('span', 'st', a.title), ' ', el('span', 'ss', a.status));
    x.append(s);
    // Its first line is the title already.
    const [i] = a.items;
    cardItems(x, a.items.length === 1 && i.summary.startsWith(a.title) ? { ...a, items: [{ ...i, summary: i.summary.slice(a.title.length).trim() }] } : a, false);
    details(x, a);
    d.append(x);
    if (a.again) {
      const acts = el('div', 'acts');
      acts.append(button('Ask again', 'btn', b => again(a.batch, b)));
      d.append(acts);
    }
    return;
  }
  const h = el('p', 'ah', 'Needs your OK');
  h.append(el('span', 'exp', a.status));
  d.append(h);
  cardItems(d, a, true);
  details(d, a);
  if (a.items.length > 1) d.append(el('p', 'meta', 'Untick an item to approve all except it.'));
  const acts = el('div', 'acts');
  acts.append(
    button('Approve with passkey', 'btn pri', b => approve(a.batch, d, b)),
    button('Deny', 'btn', b => deny(a.batch, b)),
  );
  d.append(acts);
}
// Redrawn only when their batch changed, so ticks survive a poll.
function update(list) {
  for (const a of list) {
    if (a.state === 'pending') open.add(a.batch);
    else open.delete(a.batch);
    const k = JSON.stringify(a);
    if (cards.get(a.batch) === k) continue;
    cards.set(a.batch, k);
    for (const d of document.querySelectorAll('.appr[data-batch="' + a.batch + '"]')) card(d, a);
  }
}
async function answered(btn, what, not, f) {
  btn.disabled = true;
  try {
    await f();
    say(what);
  } catch (e) {
    say(not + ': ' + e.message);
  } finally {
    btn.disabled = false;
    poll();
  }
}
const approve = (batch, d, btn) =>
  answered(btn, 'Approved. Mormo is on it.', 'Not approved', async () => {
    const except = [...d.querySelectorAll('input[type=checkbox]')].filter(c => !c.checked).map(c => Number(c.dataset.item));
    const c = await post(API + 'approve', { step: 'begin', batch, except });
    await post(API + 'approve', { step: 'finish', challenge: c.challenge, assertion: await passkey(c) });
  });
const deny = (batch, btn) => answered(btn, 'Denied.', 'Not denied', () => post(API + 'deny', { batch }));
const again = (batch, btn) =>
  answered(btn, 'Asked Mormo to set it up again. A new request will follow in the chat.', 'Not asked', () => post(API + 'again', { batch }));

// A folded card opens itself while it wants something from the owner, unless they folded or opened it.
function unfold(b, wants) {
  const d = b.closest ? b.closest('details') : null;
  if (d && !d.dataset.touched) d.open = wants;
}
const pillOf = b => (b.parentNode && b.parentNode.querySelector && b.closest && b.closest('.sc') ? b.closest('.sc').querySelector('.ss') : null);
// A button that shows a second row of choices.
function menuButton(t, menu) {
  const b = button(t, 'btn', () => {
    menu.hidden = !menu.hidden;
    b.setAttribute('aria-expanded', String(!menu.hidden));
  });
  menu.hidden = true;
  b.setAttribute('aria-expanded', 'false');
  return b;
}
// Acknowledge, Snooze (1h, 4h, next 09:00 local) and Investigate.
function drawAlert(b, a) {
  b.textContent = '';
  const z = zone(),
    pill = pillOf(b),
    loud = a.severity === 'urgent' || a.severity === 'critical';
  if (pill)
    pill.textContent =
      a.status === 'acked' ? 'acknowledged' : a.status === 'resolved' ? 'resolved' : a.snoozedUntil ? 'snoozed' : a.severity;
  unfold(b, loud && a.status === 'open' && !a.snoozedUntil);
  const lines = [];
  if (a.status === 'acked' && a.ackedAt) lines.push('acknowledged ' + stamp(a.ackedAt, z, prefs.city));
  if (a.snoozedUntil) lines.push('snoozed until ' + stamp(a.snoozedUntil, z, prefs.city));
  if (a.investigating) lines.push('investigating (read-only)…');
  else if (a.findings) lines.push('investigated ' + stamp(a.findings.at, z, prefs.city) + ': ' + a.findings.text);
  for (const t of lines) b.append(el('p', 'note', t));
  const acts = el('div', 'acts'),
    menu = el('div', 'acts');
  if (a.status === 'open') {
    acts.append(button('Acknowledge', 'btn', x => alertAct(a.id, { action: 'ack' }, x)), menuButton('Snooze', menu));
    for (const [k, t] of [
      ['1h', '1 hour'],
      ['4h', '4 hours'],
      ['9am', 'next 09:00'],
    ])
      menu.append(button(t, 'btn', x => alertAct(a.id, { action: 'snooze', for: k, tz: zone() }, x)));
  }
  if (a.investigate && !a.investigating) acts.append(button('Investigate', 'btn inv', x => alertAct(a.id, { action: 'investigate' }, x)));
  if (acts.children.length) b.append(acts, menu);
}
function alertsUpdate(list) {
  for (const a of list) {
    const k = JSON.stringify(a);
    if (alertViews.get(a.id) === k) continue;
    alertViews.set(a.id, k);
    for (const b of document.querySelectorAll('.aa[data-alert="' + a.id + '"]')) drawAlert(b, a);
  }
}
async function cardAct(path, body, x, redraw) {
  x.disabled = true;
  try {
    const j = await post(API + path, body);
    redraw(j);
    say(j.message || '');
  } catch (e) {
    say('Not done: ' + e.message);
  } finally {
    x.disabled = false;
    poll();
  }
}
const alertAct = (id, b, x) => cardAct('alert', Object.assign({ id }, b), x, j => j.alert && alertsUpdate([j.alert]));
// Snooze (the configured choices) and Done. A card sent before the reminder's latest firing is for
// an earlier occurrence: it says so and has no buttons.
function drawReminder(b, v) {
  b.textContent = '';
  const z = zone(),
    at = Number(b.dataset.at) || 0,
    pill = pillOf(b);
  const stale = !!(v.firedAt && at && v.firedAt > at + 60000);
  if (pill && !stale && v.state !== 'open' && v.state !== 'scheduled') pill.textContent = v.state === 'expired' ? 'too old to snooze' : v.state;
  unfold(b, !stale && v.state === 'open');
  const lines = [];
  if (stale) lines.push('went off again ' + stamp(v.firedAt, z, prefs.city));
  else if (v.state === 'snoozed' && v.snoozedUntil) lines.push('snoozed until ' + stamp(v.snoozedUntil, z, prefs.city));
  else if (v.state === 'done' && v.doneAt) lines.push('done ' + stamp(v.doneAt, z, prefs.city));
  for (const t of lines) b.append(el('p', 'note', t));
  if (stale || (v.state !== 'open' && v.state !== 'snoozed')) return;
  const acts = el('div', 'acts'),
    menu = el('div', 'acts');
  acts.append(
    menuButton('Snooze', menu),
    button('Done', 'btn', x => reminderAct(v.id, { action: 'done', at }, x)),
  );
  for (const o of v.snooze) menu.append(button(o.label, 'btn', x => reminderAct(v.id, { action: 'snooze', for: o.key, at }, x)));
  b.append(acts, menu);
}
function remindersUpdate(list) {
  for (const v of list) {
    const k = JSON.stringify(v);
    if (reminderViews.get(v.id) === k) continue;
    reminderViews.set(v.id, k);
    for (const b of document.querySelectorAll('.aa[data-reminder="' + v.id + '"]')) drawReminder(b, v);
  }
}
const reminderAct = (id, b, x) => cardAct('reminder', Object.assign({ id }, b), x, j => j.reminder && remindersUpdate([j.reminder]));
function buttonsFor(kind, id, at) {
  const a = el('div', 'aa');
  a.dataset[kind] = String(id);
  if (at !== undefined) a.dataset.at = String(at);
  (kind === 'alert' ? shownAlerts : shownReminders).add(id);
  const v = (kind === 'alert' ? alertViews : reminderViews).get(id);
  return { box: a, draw: () => v && (kind === 'alert' ? drawAlert : drawReminder)(a, JSON.parse(v)) };
}
