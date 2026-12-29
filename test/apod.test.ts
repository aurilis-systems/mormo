import { test } from "node:test";
import assert from "node:assert/strict";
import { ApodServer, ApodSite, ApodSource, addDays, apodToday, fromSite, parseDay, proxiable, renderApodPage, type ApodData } from "../src/apod.js";
import { STYLE_MARKER } from "../src/ui/index.js";

// Noon in New York on 2026-12-29: APOD's "today".
const NOON = Date.parse("2026-12-29T17:00:00Z");
const TODAY = "2026-12-29";

function apiBody(date: string, over: Partial<ApodData> = {}) {
  return { date, title: `Title ${date}`, explanation: `About ${date}.`, media_type: "image", url: `https://apod.nasa.gov/apod/image/2612/p${date}.jpg`, hdurl: `https://apod.nasa.gov/apod/image/2612/p${date}_big.jpg`, service_version: "v1", ...over };
}

interface Fake {
  calls: string[];
  fetch: (url: string) => Promise<Response>;
  down: boolean;
}

/** api.nasa.gov and apod.nasa.gov, answering from `days`; with `down`, both return 503. */
function fakeNasa(days: Record<string, Record<string, unknown>> = {}, sitePages: Record<string, string> = {}): Fake {
  const f: Fake = {
    calls: [],
    down: false,
    fetch: async (url: string) => {
      f.calls.push(url);
      if (f.down) return new Response("down", { status: 503 });
      const u = new URL(url);
      if (u.hostname === "api.nasa.gov") {
        const d = u.searchParams.get("date")!;
        const body = days[d];
        return body ? Response.json(body) : new Response('{"msg":"no data"}', { status: 400 });
      }
      if (u.pathname.startsWith("/apod/image/")) return new Response(Buffer.from("JPEGDATA"), { headers: { "content-type": "image/jpeg" } });
      const page = sitePages[u.pathname];
      return page ? new Response(page, { headers: { "content-type": "text/html" } }) : new Response("nope", { status: 404 });
    },
  };
  return f;
}

function site(f: Fake, now = () => NOON) {
  return new ApodSite(new ApodSource(() => "TESTKEY", f.fetch, now), renderApodPage, now);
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
    assert.match(html, /About 2026-12-29\./);
    assert.match(html, /href="\/apod\/1">← previous day/);
    assert.doesNotMatch(html, /next day/, "no tomorrow");
    assert.ok(html.includes(STYLE_MARKER), "the shared stylesheet");
    assert.match(r.headers["Content-Security-Policy"]!, /img-src 'self'/);
  }
  assert.equal(f.calls.length, 1, "cached after the first fetch");
  assert.match(f.calls[0]!, /api_key=TESTKEY&date=2026-12-29/);
});

test("apod: day n and a date give that day, with prev/next in the same form", async () => {
  const f = fakeNasa(days(addDays(TODAY, -5), "2020-03-01"));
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

test("apod: a video is linked, not embedded", async () => {
  const f = fakeNasa({ [TODAY]: apiBody(TODAY, { media_type: "video", url: "https://www.youtube.com/embed/abc123?rel=0", hdurl: undefined }) });
  const html = String((await site(f).handle("/apod")).body);
  assert.match(html, /<a href="https:\/\/www\.youtube\.com\/embed\/abc123\?rel=0" rel="noreferrer">Watch the video<\/a>/);
  assert.doesNotMatch(html, /<iframe|<img|<video/i);
});

test("apod: a javascript: video url isn't linked", () => {
  const html = renderApodPage({ data: { date: TODAY, title: "t", explanation: "", media_type: "video", url: "javascript:alert(1)" } });
  assert.doesNotMatch(html, /javascript:/i);
  assert.match(html, /Video \(no link given\)/);
});

test("apod: NASA's text is escaped", async () => {
  const evil = '<script>alert(1)</script><img src=x onerror=alert(2)>"\'&';
  const f = fakeNasa({ [TODAY]: apiBody(TODAY, { title: `T ${evil}`, explanation: `E ${evil}`, copyright: `C ${evil}`, hdurl: 'https://apod.nasa.gov/x.jpg" onmouseover="alert(3)' }) });
  const html = String((await site(f).handle("/apod")).body);
  // The words may appear as text; never as a tag or a new attribute.
  assert.doesNotMatch(html, /<script|<img src=x|" onmouseover/);
  assert.ok(html.includes("&#60;script&#62;alert(1)&#60;/script&#62;"));
  assert.match(html, /Credit: C &#60;script/);
  assert.match(html, /<title>T &#60;script/);
});

test("apod: copyright credit only when given", async () => {
  const f = fakeNasa({ [TODAY]: apiBody(TODAY, { copyright: "\nJane Example\n" }), "2026-12-28": apiBody("2026-12-28") });
  const s = site(f);
  assert.match(String((await s.handle("/apod")).body), /Credit: Jane Example/);
  assert.doesNotMatch(String((await s.handle("/apod/1")).body), /Credit:/);
});

test("apod: when NASA fails, a cached copy is served; with nothing cached, a plain 502", async () => {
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
  assert.match(String(miss.body), /unavailable/);
  assert.doesNotMatch(String(miss.body), /TESTKEY|api\.nasa\.gov/, "no key or upstream detail");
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

test("apod: falls back to apod.nasa.gov when the API is unavailable", async () => {
  const page = `<html><body><center><h1> Astronomy Picture of the Day </h1><p>2026 December 29<br>
<a href="image/2612/Moon_big.jpg"><IMG SRC="image/2612/Moon_1024.jpg" alt="moon"></a></center>
<center><b> A &amp; B <i>Moon</i> </b> <br><b> Image Credit &amp; Copyright: </b> <a href="x">Jane &lt;Example&gt;</a></center> <p>
<b> Explanation: </b> The <a href="y">Moon</a> rises &#8212; over <b>hills</b>.
<p> <center><b> Tomorrow's picture: </b>...</center></body></html>`;
  const f = fakeNasa({}, { "/apod/ap261229.html": page });
  const r = await site(f).handle("/apod");
  assert.equal(r.status, 200);
  const html = String(r.body);
  assert.match(html, /<h1>A &#38; B Moon<\/h1>/);
  assert.match(html, /The Moon rises — over hills\./);
  assert.match(html, /Credit: Jane &#60;Example&#62;/);
  assert.match(html, /<img src="\/apod\/img\/2026-12-29\.jpg"/);
  assert.match(html, /href="https:\/\/apod\.nasa\.gov\/apod\/image\/2612\/Moon_big\.jpg"/);
});

test("apod: the site parser spots a video", () => {
  const d = fromSite(`<center><iframe width="960" src="https://www.youtube.com/embed/xyz"></iframe></center><center><b>Spin</b></center><b> Explanation: </b> Turning.<p> <center>`, TODAY);
  assert.equal(d.media_type, "video");
  assert.equal(d.url, "https://www.youtube.com/embed/xyz");
  assert.equal(d.title, "Spin");
});

test("apod: the image proxy fetches apod.nasa.gov images only", async () => {
  assert.ok(proxiable("https://apod.nasa.gov/apod/image/a.jpg"));
  for (const u of ["http://apod.nasa.gov/a.jpg", "https://evil.example/a.jpg", "https://apod.nasa.gov.evil.example/a.jpg", "https://u:p@apod.nasa.gov/a.jpg", "https://apod.nasa.gov:8443/a.jpg", "file:///etc/passwd", "not a url"]) {
    assert.equal(proxiable(u), undefined, u);
  }
  const f = fakeNasa({ [TODAY]: apiBody(TODAY), "2026-12-28": apiBody("2026-12-28", { url: "https://169.254.169.254/latest.jpg" }) });
  const s = site(f);
  const img = await s.handle("/apod/img/2026-12-29.jpg");
  assert.equal(img.status, 200);
  assert.equal(img.headers["Content-Type"], "image/jpeg");
  assert.equal(String(img.body), "JPEGDATA");
  assert.equal((await s.handle("/apod/img/2026-12-28.jpg")).status, 404, "off-allowlist url never fetched");
  assert.ok(!f.calls.some((c) => c.includes("169.254")));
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
