// Pure helpers, no DOM, so tests run them as they are. Times are display only: a stored instant as
// "2026-12-30 03:23 UTC (22:23 local)" in the reader's zone, with formatTime's day marker when the
// local date differs ("(22:23[-1] local)"; dmark is dayMark's twin, src/time.ts). sentText is the
// server's twin too: blank lines around a message go, but a pasted block keeps its first indent.
function p2(n) {
  return String(n).padStart(2, '0');
}
function zparts(ms, tz) {
  const o = {};
  for (const x of new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(ms)))
    o[x.type] = x.value;
  return o;
}
function zcity(tz) {
  return (tz.split('/').pop() || tz).replace(/_/g, ' ');
}
function isUtc(tz) {
  return /^(Etc\/)?(UTC|UCT|Universal|Zulu|Greenwich|GMT([+-]?0)?)$/.test(tz);
}
function dmark(ms, l) {
  const d = new Date(ms),
    n = Math.round(
      (Date.UTC(+l.year, +l.month - 1, +l.day) - Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())) / 864e5,
    );
  return n ? '[' + (n > 0 ? '+' : '-') + Math.abs(n) + ']' : '';
}
function stamp(ms, tz, city) {
  const d = new Date(ms),
    u =
      d.getUTCFullYear() +
      '-' +
      p2(d.getUTCMonth() + 1) +
      '-' +
      p2(d.getUTCDate()) +
      ' ' +
      p2(d.getUTCHours()) +
      ':' +
      p2(d.getUTCMinutes()) +
      ' UTC';
  if (isUtc(tz)) return u;
  const l = zparts(ms, tz);
  return u + ' (' + l.hour + ':' + l.minute + dmark(ms, l) + ' ' + (city ? zcity(tz) : 'local') + ')';
}
function fullStamp(ms, tz) {
  const u = new Date(ms).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
  if (isUtc(tz)) return u;
  const l = zparts(ms, tz);
  return u + ' (' + l.year + '-' + l.month + '-' + l.day + ' ' + l.hour + ':' + l.minute + ':' + l.second + ' ' + tz + ')';
}
function sentText(s) {
  const t = s.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd();
  return t.includes('\n') ? t : t.trim();
}
function pasteAction(cd) {
  if (!cd) return '';
  const types = [...(cd.types || [])],
    files = [...(cd.files || [])],
    rich = types.includes('text/html') && !!(cd.getData('text/plain') || '').trim();
  if (files.length && !rich) return 'files';
  return rich ? 'text' : '';
}

// "11h 20m", "4m", "under a minute": how long is left.
function left(ms) {
  const m = Math.floor(ms / 60000);
  return m < 1 ? 'under a minute' : m < 60 ? m + 'm' : Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
}
