import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { DATASETS, type DatasetName, type Manifest, readManifest } from "./manifest.js";
import { addState, openForBuild, STATE_NAMES } from "./places.js";
import { article, openReference, type Row } from "./reference.js";

// The data worker (docs/own-search.md): keeps Mormo's own search data current. A timer runs it daily
// as its own user, with no access to anything of Mormo's; it rebuilds what's due, checks the result,
// and swaps it in whole. If a rebuild fails, the data in use stays, and it tries again the next day.
// It installs nothing: the readers are our own code, and bzip2 is part of Debian.

const UA = "mormo-data/1.0 (personal assistant)";
const GEOFABRIK = "https://download.geofabrik.de/north-america";
const WIKIMEDIA = "https://dumps.wikimedia.org/other/cirrus_search_index";
/** Wikimedia asks for no more than three connections at once. */
const SHARDS_AT_ONCE = 3;

async function get(url: string): Promise<Response> {
  const res = await fetch(url, { headers: { "User-Agent": UA }, signal: AbortSignal.timeout(3 * 3600_000) });
  if (!res.ok) throw new Error(`${new URL(url).hostname} answered ${res.status}`);
  return res;
}

/** A dropped connection costs one file again, not the hour of work before it. */
async function retry<T>(f: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await f();
    } catch (e) {
      if (i >= tries) throw e;
      console.error(`trying again: ${String((e as Error).message ?? e).slice(0, 200)}`);
      await new Promise((ok) => setTimeout(ok, 30_000 * i));
    }
  }
}

/** Download to a file and check it against the site's own md5, which catches a cut or half-published file. */
async function download(url: string, dest: string): Promise<void> {
  const want = (await (await get(`${url}.md5`)).text()).trim().split(/\s+/)[0];
  const h = createHash("md5");
  const body = Readable.fromWeb((await get(url)).body as import("node:stream/web").ReadableStream);
  body.on("data", (d: Buffer) => h.update(d));
  await pipeline(body, createWriteStream(dest));
  if (h.digest("hex") !== want) throw new Error(`${url} doesn't match its md5`);
}

async function buildPlaces(file: string, work: string): Promise<number> {
  const db = openForBuild(file);
  let n = 0;
  try {
    for (const state of STATE_NAMES) {
      const pbf = join(work, "state.osm.pbf");
      await retry(() => download(`${GEOFABRIK}/us/${state}/${state}-latest.osm.pbf`, pbf));
      const got = addState(db, pbf, state);
      rmSync(pbf);
      n += got;
      console.log(`places: ${state} ${got}`);
    }
    db.exec("INSERT INTO find(find) VALUES('optimize')");
  } finally {
    db.close();
  }
  return n;
}

/** One dump file's articles, read in a process of its own so three run side by side. All of them or an error, so a retry adds none twice. */
async function shard(url: string): Promise<Row[]> {
  const rows: Row[] = [];
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--shard", url], { stdio: ["ignore", "pipe", "inherit"] });
  const done = new Promise<void>((ok, fail) => child.on("close", (c) => (c === 0 ? ok() : fail(new Error(`${url} failed (exit ${c})`)))));
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    const r = JSON.parse(line) as Omit<Row, "body"> & { body: string };
    rows.push({ ...r, body: Buffer.from(r.body, "base64") });
  }
  await done;
  return rows;
}

async function readShard(url: string): Promise<void> {
  const bz = spawn("bzip2", ["-dc"], { stdio: ["pipe", "pipe", "inherit"] });
  const exit = new Promise<number | null>((ok) => bz.on("close", ok));
  const fed = pipeline(Readable.fromWeb((await get(url)).body as import("node:stream/web").ReadableStream), bz.stdin);
  for await (const line of createInterface({ input: bz.stdout, crlfDelay: Infinity })) {
    const r = article(line);
    if (r && !process.stdout.write(`${JSON.stringify({ ...r, body: Buffer.from(r.body).toString("base64") })}\n`)) await new Promise<void>((ok) => process.stdout.once("drain", ok));
  }
  await fed;
  if ((await exit) !== 0) throw new Error(`${url}: not a whole bzip2 file`);
}

const hrefs = async (url: string, re: RegExp) => [...(await (await get(url)).text()).matchAll(re)].map((m) => m[1]!);

async function buildReference(file: string): Promise<number> {
  const days = (await retry(() => hrefs(`${WIKIMEDIA}/`, /href="(\d{8})\/"/g))).sort().reverse();
  // The newest dump that's finished: a listing without its _SUCCESS file is still being written.
  let base = "", files: string[] = [];
  for (const day of days.slice(0, 3)) {
    base = `${WIKIMEDIA}/${day}/index_name=enwiki_content`;
    const all: string[] = await retry(() => hrefs(`${base}/`, /href="([^"/]+)"/g), 2).catch(() => []);
    files = all.filter((f) => /^enwiki_content-[\w-]+\.json\.bz2$/.test(f));
    if (files.length && all.includes("_SUCCESS")) break;
    files = [];
  }
  if (!files.length) throw new Error("no finished Wikipedia dump found");
  const out = openReference(file);
  const left = [...files];
  await Promise.all(
    Array.from({ length: SHARDS_AT_ONCE }, async () => {
      for (let f = left.shift(); f; f = left.shift()) {
        for (const r of await retry(() => shard(`${base}/${f}`))) out.add(r);
        console.log(`reference: ${files.length - left.length} of ${files.length}`);
      }
    }),
  );
  return out.finish();
}

const BUILD: Record<DatasetName, (file: string, work: string) => Promise<number>> = { places: buildPlaces, reference: buildReference };

/** Rebuild what's due. A result much smaller than the last one means the source changed or was cut, so it isn't used. */
export async function refresh(dir: string, build = BUILD, only?: DatasetName, now: () => number = Date.now): Promise<boolean> {
  const work = join(dir, "work");
  let ok = true;
  for (const name of Object.keys(DATASETS) as DatasetName[]) {
    const { every_days, file } = DATASETS[name];
    const was = readManifest(dir)[name];
    if (only ? only !== name : was?.at && existsSync(join(dir, file)) && now() - was.at < (every_days - 0.5) * 86400_000) continue;
    const save = (m: NonNullable<Manifest[DatasetName]>) => {
      writeFileSync(join(dir, ".manifest"), JSON.stringify({ ...readManifest(dir), [name]: m }, null, 1), { mode: 0o644 });
      renameSync(join(dir, ".manifest"), join(dir, "manifest.json"));
    };
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const started = now();
    try {
      const made = join(work, file);
      const rows = await build[name](made, work);
      if (!rows || rows < (was?.rows ?? 0) * 0.7) throw new Error(`only ${rows} rows, against ${was?.rows ?? 0} last time, so it wasn't used`);
      renameSync(made, join(dir, file));
      save({ at: started, rows, bytes: statSync(join(dir, file)).size, tried_at: now(), took_s: Math.round((now() - started) / 1000) });
      console.log(`${name}: ${rows} rows`);
    } catch (e) {
      ok = false;
      const error = String((e as Error).message ?? e).slice(0, 500);
      save({ ...was, tried_at: now(), error });
      console.error(`${name}: ${error}`);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }
  return ok;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [flag, value] = process.argv.slice(2);
  if (flag === "--shard") await readShard(value!);
  else {
    const dir = process.env.MORMO_DATA_DIR ?? "/srv/mormo-data";
    process.umask(0o022);
    process.exitCode = (await refresh(dir, BUILD, flag && flag in DATASETS ? (flag as DatasetName) : undefined)) ? 0 : 1;
  }
}
