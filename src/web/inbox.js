// The inbox: what waits on the owner now, with its buttons. Everything here is also in the chat.
let key = '',
  timer,
  busy = false,
  want = '';
function section(id, list, draw) {
  const box = $(id),
    k = JSON.stringify(list.map(x => x.id));
  box.hidden = !list.length;
  if (box.dataset.key === k) return;
  box.dataset.key = k;
  const at = box.querySelector('.list');
  at.textContent = '';
  for (const x of list) at.append(draw(x));
}
function approvalCard(a) {
  const d = el('section', 'appr');
  d.id = 'batch-' + a.id;
  d.dataset.batch = String(a.id);
  cards.delete(a.id);
  open.add(a.id);
  return d;
}
function when(at) {
  const p = el('p', 'meta', stamp(at, zone(), prefs.city));
  return p;
}
function alertCard(a) {
  const d = el('section', 'appr pending');
  d.id = 'alert-' + a.id;
  const t = el('p', 'st'),
    l = el('a', null, a.title);
  l.href = '/alerts/' + a.id;
  t.append(l);
  d.append(t, when(a.at));
  if (a.detail) d.append(el('p', 'it', a.detail));
  const b = buttonsFor('alert', a.id);
  d.append(b.box);
  b.draw();
  return d;
}
function reminderCard(r) {
  const d = el('section', 'appr');
  d.id = 'reminder-' + r.id;
  d.append(el('p', 'st', r.text), when(r.at));
  const b = buttonsFor('reminder', r.id, r.at);
  d.append(b.box);
  b.draw();
  return d;
}
async function poll() {
  if (busy) return;
  busy = true;
  clearTimeout(timer);
  try {
    const r = await fetch(API + 'inbox', { headers: { accept: 'application/json' } });
    if (r.redirected || r.status === 401) return void (location.href = '/app/login');
    const j = await r.json();
    badge(j.waiting);
    alertsUpdate(j.alerts.map(a => a.view));
    remindersUpdate(j.reminders.map(a => a.view));
    section('approvals', j.approvals.map(a => ({ id: a.batch })), approvalCard);
    section('alerts', j.alerts, alertCard);
    section('reminders', j.reminders, reminderCard);
    section('closed', j.closed.map(a => ({ id: a.batch })), approvalCard);
    update([...j.approvals, ...j.closed]);
    $('clear').hidden = !!(j.approvals.length + j.alerts.length + j.reminders.length);
    find();
  } catch (e) {
    say("Can't reach Mormo: " + e.message);
  } finally {
    busy = false;
    timer = setTimeout(poll, document.hidden ? 30000 : 4000);
  }
}
// A strip line or a notification names the card it's about.
function onHash(h) {
  want = /^#(batch|alert|reminder)-\d+$/.test(h) ? h.slice(1) : '';
  find();
}
function find() {
  const c = want && $(want);
  if (!c) return;
  want = '';
  c.scrollIntoView({ block: 'center' });
  const b = c.querySelector('button');
  if (b) b.focus({ preventScroll: true });
}
document.addEventListener('visibilitychange', () => document.hidden || poll());
onHash(location.hash);
poll();
