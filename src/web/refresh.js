// Keeps an ops page current: fetches it again and swaps the part that changes, so the scroll
// position, open folds and a log's own scroll stay put. It waits while text is being selected.
const EVERY = 5000;
let timer;
const folds = box => [...box.querySelectorAll('details')].map((d, i) => [d.dataset.k || String(i), d]);
async function tick() {
  clearTimeout(timer);
  try {
    const box = $('live'),
      sel = String(getSelection() || '');
    if (!document.hidden && !sel) {
      const r = await fetch(location.href, { headers: { accept: 'text/html' } });
      if (r.redirected) return void (location.href = '/app/login');
      if (!r.ok) throw new Error(r.status);
      const doc = new DOMParser().parseFromString(await r.text(), 'text/html'),
        next = doc.getElementById('live');
      if (!next) throw new Error('page changed');
      const was = new Map(folds(box).map(([k, d]) => [k, d.open])),
        logs = [...box.querySelectorAll('pre')].map(p => p.scrollTop);
      for (const [k, d] of folds(next)) if (was.has(k)) d.open = was.get(k);
      const top = scrollY;
      box.replaceChildren(...next.childNodes);
      box.querySelectorAll('pre').forEach((p, i) => (p.scrollTop = logs[i] || 0));
      if (scrollY !== top) scrollTo(0, top);
      const n = doc.querySelector('[data-count]');
      if (n) badge(Number(n.textContent) || 0);
      $('as-of').textContent = doc.getElementById('as-of').textContent;
      say('');
    }
  } catch (e) {
    say('Not updating: ' + e.message + '. Is your VPN (Tailscale, say) on?');
  }
  timer = setTimeout(tick, EVERY);
}
document.addEventListener('visibilitychange', () => document.hidden || tick());
timer = setTimeout(tick, EVERY);
