import { test } from "node:test";
import assert from "node:assert/strict";
import { ApodServer, ApodSite, ApodSource, addDays, apodToday, parseDay, proxiable, renderApodPage } from "../src/apod.js";
import { STYLE_MARKER } from "../src/ui/index.js";

// Noon in New York on 2026-12-29: APOD's "today".
const NOON = Date.parse("2026-12-29T17:00:00Z");
const TODAY = "2026-12-29";

const picture = (date: string) => `https://assets.science.nasa.gov/apod/p${date}.jpg`;

/** A day in apod-basic's shape: url is the post's page, hdurl the picture. */
function apiBody(date: string, over: Record<string, unknown> = {}) {
  const page = `https://science.nasa.gov/apod/${date}/`;
  return { date, title: `Title ${date}`, explanation: `About ${date}.`, media_type: "image", url: page, permalink: page, hdurl: picture(date), ...over };
}

interface Fake {
  calls: string[];
  fetch: (url: string) => Promise<Response>;
  down: boolean;
}

/**
 * NASA's API answering from `days`, and a picture at any other URL, except those in `redirects`
 * (from, to). With `down`, everything returns 503.
 */
function fakeNasa(days: Record<string, Record<string, unknown>> = {}, redirects: Record<string, string> = {}): Fake {
  const f: Fake = {
    calls: [],
    down: false,
    fetch: async (url: string) => {
      f.calls.push(url);
      if (f.down) return new Response("down", { status: 503 });
      if (redirects[url]) return new Response(null, { status: 302, headers: { location: redirects[url] } });
      const ymd = /^https:\/\/science\.nasa\.gov\/wp-json\/wp\/v2\/apod-basic\/(\d{6})$/.exec(url)?.[1];
      if (!ymd) return new Response(Buffer.from("JPEGDATA"), { headers: { "content-type": "image/jpeg" } });
      const body = Object.entries(days).find(([d]) => d.slice(2).replaceAll("-", "") === ymd)?.[1];
      return body ? Response.json(body) : Response.json({ code: "not_found" }, { status: 404 });
    },
  };
  return f;
}

function site(f: Fake, now = () => NOON) {
  return new ApodSite(new ApodSource(f.fetch, now), renderApodPage, now);
}

const days = (...ds: string[]) => Object.fromEntries(ds.map((d) => [d, apiBody(d)]));

test("apod: today is New York's date", () => {
  assert.equal(apodToday(NOON), TODAY);
  assert.equal(apodToday(Date.parse("2026-12-30T03:00:00Z")), TODAY, "still the 29th in New York at 22:00");
});

test("apod: day 0, /apod and /apod/ are today's picture", async () => {
  const f = fakeNasa(days(TODAY, addDays(TODAY, -1)));
  const s = site(f);
  for (const p of ["/apod", "/apod/", "/apod/0"]) {
    const r = await s.handle(p);
    assert.equal(r.status, 200, p);
    const html = String(r.body);
    assert.match(html, /<h1>Title 2026-12-29<\/h1>/);
    assert.match(html, /2026-12-29/);
    assert.match(html, /<img src="\/apod\/img\/2026-12-29\.jpg"/, "image through our own proxy");
    assert.match(html, /<a href="https:\/\/assets\.science\.nasa\.gov\/apod\/p2026-12-29\.jpg" rel="noreferrer">full size/);
    assert.match(html, /<a href="https:\/\/science\.nasa\.gov\/apod\/2026-12-29\/" rel="noreferrer">on science\.nasa\.gov/);
    assert.match(html, /About 2026-12-29\./);
    assert.match(html, /href="\/apod\/1">← previous day/);
    assert.doesNotMatch(html, /next day/, "no tomorrow");
    assert.doesNotMatch(html, /posted yet/);
    assert.ok(html.includes(STYLE_MARKER), "the shared stylesheet");
    assert.match(r.headers["Content-Security-Policy"]!, /img-src 'self'/);
  }
  assert.deepEqual(f.calls, ["https://science.nasa.gov/wp-json/wp/v2/apod-basic/261229"], "cached after the first fetch");
});

test("apod: day n and a date give that day, with prev/next in the same form", async () => {
  // One with a time after the date, as WordPress often has it.
  const f = fakeNasa({ ...days(addDays(TODAY, -5)), "2020-03-01": apiBody("2020-03-01", { date: "2020-03-01T00:00:00" }) });
  const s = site(f);
  const r = await s.handle("/apod/5");
  assert.equal(r.status, 200);
  assert.match(String(r.body), /<h1>Title 2026-12-24<\/h1>/);
  assert.match(String(r.body), /href="\/apod\/6">← previous day/);
  assert.match(String(r.body), /href="\/apod\/4">next day →/);
  assert.equal(r.headers["Cache-Control"], "public, max-age=300", "the n form moves daily");
  const d = await s.handle("/apod/2020-03-01");
  assert.equal(d.status, 200);
  assert.match(String(d.body), /href="\/apod\/2020-02-29">← previous day/);
  assert.match(String(d.body), /href="\/apod\/2020-03-02">next day →/);
  assert.equal(d.headers["Cache-Control"], "public, max-age=86400");
});

test("apod: links at the edges of the range", () => {
  assert.deepEqual(parseDay("/365", TODAY), { date: addDays(TODAY, -365), n: 365 });
  assert.deepEqual(parseDay("/1995-06-16", TODAY), { date: "1995-06-16" });
});

test("apod: bad input, out-of-range and future dates are plain 404s without calling NASA", async () => {
  const f = fakeNasa(days(TODAY));
  const s = site(f);
  for (const p of ["/apod/366", "/apod/-1", "/apod/1.5", "/apod/abc", "/apod/0x1", "/apod/1e2", "/apod/ 1", "/apod/0001", "/apod/1/2", "/apod/1.pdf",
    "/apod/1995-06-15", "/apod/2026-12-30", "/apod/2099-01-01", "/apod/2025-02-30", "/apod/2025-13-01", "/apod/25-01-01", "/apodx", "/apod/img/../x", "/other"]) {
    const r = await s.handle(p);
    assert.equal(r.status, 404, p);
    assert.equal(r.body, "not found\n", p);
    assert.match(r.headers["Content-Type"]!, /^text\/plain/);
  }
  assert.equal(f.calls.length, 0);
});

test("apod: a day NASA has no picture for is a 404, remembered", async () => {
  const f = fakeNasa({});
  const s = site(f);
  assert.equal((await s.handle("/apod/1995-06-17")).status, 404);
  const n = f.calls.length;
  assert.equal((await s.handle("/apod/1995-06-17")).status, 404);
  assert.equal(f.calls.length, n, "not asked again");
});

test("apod: before today's picture is posted, /apod shows the latest one, with its date and links", async () => {
  const s = site(fakeNasa(days("2026-12-27", "2026-12-26")));
  const r = await s.handle("/apod");
  assert.equal(r.status, 200);
  const html = String(r.body);
  assert.match(html, /<h1>Title 2026-12-27<\/h1>/);
  assert.match(html, /<span class="mono">2026-12-27<\/span>/);
  assert.match(html, /posted yet/);
  assert.match(html, /<img src="\/apod\/img\/2026-12-27\.jpg"/);
  assert.match(html, /href="\/apod\/3">← previous day/, "counted from the day shown");
  assert.doesNotMatch(html, /next day/);
  assert.equal(r.headers["Cache-Control"], "public, max-age=300");
  assert.equal((await s.handle("/apod/1")).status, 404, "an earlier day asked for isn't swapped for another");
});

test("apod: a video is linked, not embedded", async () => {
  const f = fakeNasa({
    [TODAY]: apiBody(TODAY, { media_type: "video", hdurl: undefined }),
    "2026-12-28": apiBody("2026-12-28", { media_type: "iframe", hdurl: undefined }),
  });
  const s = site(f);
  const video = String((await s.handle("/apod")).body);
  assert.match(video, /<a href="https:\/\/science\.nasa\.gov\/apod\/2026-12-29\/" rel="noreferrer">Watch the video<\/a>/);
  const iframe = String((await s.handle("/apod/1")).body);
  assert.match(iframe, /<p><a href="https:\/\/science\.nasa\.gov\/apod\/2026-12-28\/" rel="noreferrer">See it on NASA/);
  for (const html of [video, iframe]) assert.doesNotMatch(html, /<iframe|<img|<video/i);
});

test("apod: a javascript: video url isn't linked", () => {
  const html = renderApodPage({ data: { date: TODAY, title: "t", explanation: "", media_type: "video", url: "javascript:alert(1)" } });
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /Video \(no link given\)/);
});

test("apod: NASA's HTML is stripped and its text escaped", async () => {
  // Real tags, one hidden in entities, and one that stripping the inner tag puts together.
  const evil = `<script>alert(1)</script><img src=x onerror=alert(2)>&lt;b onclick=x&gt;<scr<i>ipt>"'&amp;`;
  const f = fakeNasa({
    [TODAY]: apiBody(TODAY, { title: `T ${evil}`, explanation: `<p>The <a href="y">Moon</a> &#8212; ${evil}</p>`, copyright: `C ${evil}`, hdurl: 'https://assets.science.nasa.gov/x.jpg" onmouseover="alert(3)' }),
  });
  const html = String((await site(f).handle("/apod")).body);
  // The words may appear as text; never as a tag or a new attribute.
  assert.doesNotMatch(html, /<script|<img src=x|<b onclick|" onmouseover/);
  assert.match(html, /<title>T alert\(1\)&#60;b onclick=x&#62;&#60;script&#62;&#34;&#39;&#38;<\/title>/);
  assert.match(html, /<p>The Moon — alert\(1\)&#60;b/);
  assert.match(html, /Credit: C alert\(1\)&#60;b/);
});

test("apod: credit only when given, from copyright or credit, its HTML as text", async () => {
  const f = fakeNasa({
    [TODAY]: apiBody(TODAY, { copyright: "\nJane Example\n" }),
    "2026-12-28": apiBody("2026-12-28", { copyright: "", credit: '<a href="https://example.com" onclick="x()">Jane</a> &amp; Co' }),
    "2026-12-27": apiBody("2026-12-27"),
  });
  const s = site(f);
  assert.match(String((await s.handle("/apod")).body), /Credit: Jane Example</);
  assert.match(String((await s.handle("/apod/1")).body), /Credit: Jane &#38; Co</);
  assert.doesNotMatch(String((await s.handle("/apod/2")).body), /Credit:/);
});

test("apod: when NASA fails, a cached copy is served; with nothing cached, a page that says so", async () => {
  let now = NOON;
  const f = fakeNasa(days(TODAY, "2026-12-01"));
  const s = site(f, () => now);
  assert.equal((await s.handle("/apod")).status, 200);
  assert.equal((await s.handle("/apod/2026-12-01")).status, 200);
  now += 2 * 3_600_000; // past today's hour
  f.down = true;
  const r = await s.handle("/apod");
  assert.equal(r.status, 200, "stale copy while NASA is down");
  assert.match(String(r.body), /Title 2026-12-29/);
  assert.equal((await s.handle("/apod/2026-12-01")).status, 200, "a past day is still fresh within its day");
  const miss = await s.handle("/apod/2026-11-01");
  assert.equal(miss.status, 502);
  assert.match(miss.headers["Content-Type"]!, /^text\/html/);
  assert.match(String(miss.body), /<a href="https:\/\/science\.nasa\.gov\/apod"/);
  assert.doesNotMatch(String(miss.body), /503|wp-json/, "no upstream detail");
});

test("apod: a NASA that hangs, drops the API or answers oddly gets the same page, not a hang or a 404", async () => {
  const answers: Record<string, () => Promise<Response>> = {
    // Ignores the abort signal, as a stuck DNS lookup does.
    hang: () => new Promise(() => {}),
    "API gone": async () => Response.json({ code: "rest_no_route" }, { status: 404 }),
    "nothing for a week": async () => new Response("nope", { status: 404 }),
    "another day": async () => Response.json(apiBody("2026-12-01")),
    "not JSON": async () => new Response("<html>"),
  };
  const now = () => NOON;
  for (const [name, answer] of Object.entries(answers)) {
    const r = await new ApodSite(new ApodSource(answer, now, 20), renderApodPage, now).handle("/apod");
    assert.equal(r.status, 502, name);
    assert.match(String(r.body), /<a href="https:\/\/science\.nasa\.gov\/apod"/, name);
  }
});

test("apod: cache lifetimes: today's an hour, a past day's a day", async () => {
  let now = NOON;
  const f = fakeNasa(days(TODAY, "2026-12-01"));
  const s = site(f, () => now);
  await s.handle("/apod");
  await s.handle("/apod/2026-12-01");
  now += 30 * 60_000;
  await s.handle("/apod");
  assert.equal(f.calls.length, 2);
  now += 31 * 60_000;
  await s.handle("/apod");
  await s.handle("/apod/2026-12-01");
  assert.equal(f.calls.length, 3, "today refetched after an hour, the past day not");
});

test("apod: the image proxy fetches from NASA's image hosts only, redirects included", async () => {
  assert.ok(proxiable("https://assets.science.nasa.gov/a.jpg"));
  assert.ok(proxiable("https://science.nasa.gov/a.jpg"));
  for (const u of ["http://science.nasa.gov/a.jpg", "https://evil.example/a.jpg", "https://apod.nasa.gov/a.jpg", "https://x.science.nasa.gov/a.jpg", "https://science.nasa.gov.evil.example/a.jpg", "https://u:p@science.nasa.gov/a.jpg", "https://science.nasa.gov:8443/a.jpg", "file:///etc/passwd", "not a url"]) {
    assert.equal(proxiable(u), undefined, u);
  }
  const f = fakeNasa({ ...days(TODAY, "2026-12-27", "2026-12-26", "2026-12-25"), "2026-12-28": apiBody("2026-12-28", { hdurl: "https://169.254.169.254/latest.jpg" }) }, {
    [picture("2026-12-27")]: "https://science.nasa.gov/moved.jpg",
    [picture("2026-12-26")]: "https://science.nasa.gov/hop.jpg",
    "https://science.nasa.gov/hop.jpg": "https://evil.example/a.jpg",
    [picture("2026-12-25")]: picture("2026-12-25"),
  });
  const s = site(f);
  const img = await s.handle("/apod/img/2026-12-29.jpg");
  assert.equal(img.status, 200);
  assert.equal(img.headers["Content-Type"], "image/jpeg");
  assert.equal(String(img.body), "JPEGDATA");
  assert.equal((await s.handle("/apod/img/2026-12-28.jpg")).status, 404, "off-allowlist url never fetched");
  assert.equal((await s.handle("/apod/img/2026-12-27.jpg")).status, 200, "a redirect between NASA's hosts is followed");
  assert.equal((await s.handle("/apod/img/2026-12-26.jpg")).status, 502, "one that leaves them isn't, even on the second hop");
  assert.equal((await s.handle("/apod/img/2026-12-25.jpg")).status, 502, "a loop ends");
  assert.ok(!f.calls.some((c) => /169\.254|evil/.test(c)));
  assert.doesNotMatch(String((await s.handle("/apod/1")).body), /<img/, "and not shown");
});

test("apod: over HTTP: GET serves, other methods and paths don't", async () => {
  const f = fakeNasa(days(TODAY));
  const srv = new ApodServer(site(f), "127.0.0.1", 0);
  await srv.start();
  try {
    const base = `http://127.0.0.1:${srv.address()}`;
    const ok = await fetch(`${base}/apod`);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("content-type")!, /text\/html/);
    assert.match(await ok.text(), /Title 2026-12-29/);
    assert.equal((await fetch(`${base}/apod`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/status`)).status, 404);
    assert.equal((await fetch(`${base}/apod/9999`)).status, 404);
  } finally {
    srv.stop();
  }
});
