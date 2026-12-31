// The browser side of src/markdown.ts: builds a parsed reply with createElement and textContent
// only. Every href is checked again here, so a tree that somehow carried another scheme still makes
// no live link. A hash shows short; a tap shows it whole and copies it, a second tap folds it again.
// A code block's Copy button copies its text exactly as sent; it sits in a row of its own above the
// code, so it never covers the end of a long line. The languages are CODE_LANGS there.
const MD_LANGS = [
  'sh',
  'bash',
  'shell',
  'console',
  'js',
  'javascript',
  'ts',
  'typescript',
  'json',
  'py',
  'python',
  'toml',
  'yaml',
  'yml',
  'sql',
  'diff',
  'html',
  'css',
  'go',
  'rust',
  'text',
];
function mdEl(t, c, x) {
  const e = document.createElement(t);
  if (c) e.className = c;
  if (x != null) e.textContent = x;
  return e;
}
function mdCopy(v) {
  const b = mdEl('button', 'cp', 'Copy');
  b.type = 'button';
  b.title = 'Copy code';
  b.onclick = () => {
    if (navigator.clipboard)
      navigator.clipboard.writeText(v).then(
        () => {
          b.textContent = 'Copied';
          setTimeout(() => {
            b.textContent = 'Copy';
          }, 1500);
        },
        () => {},
      );
  };
  return b;
}
function mdSafe(h) {
  return typeof h === 'string' && /^(https?:|mailto:)/i.test(h) && !/[\u0000-\u0020]/.test(h);
}
function mdLink(a, h) {
  a.href = h;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  return a;
}
function mdInl(ns, p) {
  for (const n of ns || []) {
    if (n.t === 'text') p.append(String(n.v));
    else if (n.t === 'br') p.append(mdEl('br'));
    else if (n.t === 'b' || n.t === 'i') p.append(mdInl(n.c, mdEl(n.t === 'b' ? 'strong' : 'em')));
    else if (n.t === 'code') p.append(mdEl('code', null, String(n.v)));
    else if (n.t === 'hash') p.append(mdHash(String(n.v), String(n.short)));
    else if (n.t === 'a') {
      if (!mdSafe(n.href)) {
        mdInl(n.c, p);
        continue;
      }
      const a = mdLink(mdEl('a'), n.href);
      a.title = n.href;
      p.append(mdInl(n.c, a));
    }
  }
  return p;
}
function mdHash(v, s) {
  const c = mdEl('code', 'hash', s);
  c.title = v;
  c.tabIndex = 0;
  c.setAttribute('role', 'button');
  c.setAttribute('aria-label', 'copy ' + v);
  c.onclick = () => {
    const open = c.textContent !== v;
    c.textContent = open ? v : s;
    if (open && navigator.clipboard)
      navigator.clipboard.writeText(v).then(
        () => {
          c.dataset.copied = '1';
          setTimeout(() => {
            delete c.dataset.copied;
          }, 1500);
        },
        () => {},
      );
  };
  c.onkeydown = e => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      c.onclick();
    }
  };
  return c;
}
function mdList(bs) {
  const f = document.createDocumentFragment();
  for (const b of bs || []) f.append(mdBlk(b));
  return f;
}
function mdBlk(b) {
  switch (b.t) {
    case 'p':
      return mdInl(b.c, mdEl('p'));
    case 'ul':
    case 'ol': {
      const l = mdEl(b.t);
      if (b.t === 'ol' && b.start > 1) l.start = b.start;
      for (const it of b.items) {
        const li = mdEl('li');
        li.append(mdList(it));
        l.append(li);
      }
      return l;
    }
    case 'pre': {
      const w = mdEl('div', 'cb'),
        p = mdEl('pre'),
        v = String(b.v);
      p.append(mdEl('code', MD_LANGS.includes(b.lang) ? 'lang-' + b.lang : null, v));
      w.append(mdCopy(v), p);
      return w;
    }
    case 'quote': {
      const q = mdEl('blockquote');
      q.append(mdList(b.c));
      return q;
    }
    case 'table': {
      const w = mdEl('div', 'tw'),
        t = mdEl('table'),
        th = mdEl('thead'),
        hr = mdEl('tr'),
        tb = mdEl('tbody');
      for (const c of b.head) hr.append(mdInl(c, mdEl('th')));
      th.append(hr);
      for (const r of b.rows) {
        const tr = mdEl('tr');
        for (const c of r) tr.append(mdInl(c, mdEl('td')));
        tb.append(tr);
      }
      t.append(th, tb);
      w.append(t);
      return w;
    }
    case 'card': {
      if (!mdSafe(b.href)) return mdEl('p', null, String(b.title));
      const a = mdLink(mdEl('a', 'card'), b.href);
      a.append(mdEl('span', 'ct', String(b.title)), mdEl('span', 'cl', String(b.line)));
      return a;
    }
  }
  return mdEl('span');
}
function mdDoc(bs) {
  const d = mdEl('div', 'md');
  d.append(mdList(bs));
  return d;
}

