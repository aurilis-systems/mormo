// What every page of the app shares: small DOM helpers, the reader's zone, the inbox count in the
// nav, and where a tapped notification goes.
const API = CFG.api,
  ICON = CFG.icons;
let prefs = CFG.prefs;
const $ = i => document.getElementById(i);
function el(t, c, x) {
  const e = document.createElement(t);
  if (c) e.className = c;
  if (x != null) e.textContent = x;
  return e;
}
function icon(n) {
  const s = el('span');
  s.innerHTML = ICON[n];
  return s.firstChild;
}
function size(n) {
  return n < 1024 * 1024 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(1) + ' MB';
}
function clock(s) {
  s = Math.floor(s);
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
}
function body(t) {
  const f = document.createDocumentFragment();
  let last = 0;
  for (const m of t.matchAll(/https:\/\/[^\s<>"']*[^\s<>"'.,;:!?)]/g)) {
    f.append(t.slice(last, m.index));
    const a = el('a', null, m[0]);
    a.href = m[0];
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    f.append(a);
    last = m.index + m[0].length;
  }
  f.append(t.slice(last));
  return f;
}
function newCid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  return [...a].map(b => b.toString(16).padStart(2, '0')).join('');
}
function button(t, cls, f) {
  const x = el('button', cls, t);
  x.type = 'button';
  x.addEventListener('click', () => f(x));
  return x;
}
function okZone(z) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: z });
    return true;
  } catch (e) {
    return false;
  }
}
function zone() {
  if (prefs.tz && prefs.tz !== 'auto' && okZone(prefs.tz)) return prefs.tz;
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch (e) {
    return 'UTC';
  }
}
function badge(n) {
  for (const b of document.querySelectorAll('[data-count]')) {
    b.textContent = n ? String(n) : '';
    b.hidden = !n;
  }
}
// A tapped notification: the service worker focuses this window and says where to go. On the same
// page only the hash changes, and the page's own onHash (if it has one) scrolls there.
function go(u) {
  if (typeof u !== 'string' || !u.startsWith('/') || u.startsWith('//')) return;
  const to = new URL(u, location.href);
  if (to.pathname !== location.pathname) return void (location.href = u);
  if (to.hash) history.replaceState(null, '', u);
  if (to.hash && typeof onHash === 'function') onHash(to.hash);
}
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register(CFG.sw, { scope: '/' }).catch(() => {});
  navigator.serviceWorker.addEventListener('message', e => go(e.data && e.data.open));
}
// On a phone the tabs can be wider than the screen: bring the one that's open into view.
{
  const tab = document.querySelector('nav[aria-label=tabs] [aria-current]');
  if (tab) tab.parentElement.scrollLeft = tab.offsetLeft - 60;
}
