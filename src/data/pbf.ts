import { closeSync, openSync, readSync, fstatSync } from "node:fs";
import { inflateSync } from "node:zlib";

// Reads OpenStreetMap's .osm.pbf files (https://wiki.openstreetmap.org/wiki/PBF_Format), only as far
// as finding places needs: tagged nodes, ways and relations, and where a given node is. Our own code
// instead of a package, because it's small and the file is a stranger's data.

export interface Element {
  type: "node" | "way" | "relation";
  id: number;
  tags: Record<string, string>;
  lat?: number;
  lon?: number;
  /** A way's first node, or a relation's first way: where to look for its position. */
  first?: number;
}

const BLOB_MAX = 64 * 1024 ** 2;

class Reader {
  p = 0;
  constructor(readonly b: Uint8Array, start = 0, readonly end = b.length) {
    this.p = start;
  }
  /** Numbers are exact to 2^53, far past any OSM id. */
  varint(): number {
    let r = 0, m = 1;
    for (let i = 0; i < 10; i++) {
      if (this.p >= this.end) throw new Error("pbf: cut off");
      const c = this.b[this.p++]!;
      r += (c & 127) * m;
      if (c < 128) return r;
      m *= 128;
    }
    throw new Error("pbf: bad number");
  }
  sint(): number {
    const v = this.varint();
    return v % 2 ? -(v + 1) / 2 : v / 2;
  }
  sub(): Reader {
    const n = this.varint();
    if (this.p + n > this.end) throw new Error("pbf: cut off");
    const r = new Reader(this.b, this.p, this.p + n);
    this.p += n;
    return r;
  }
  /** Calls f with each field; f reads the value or leaves it, and it's skipped. */
  fields(f: (field: number) => boolean | void): void {
    while (this.p < this.end) {
      const key = this.varint();
      if (f(key >>> 3)) continue;
      const wire = key & 7;
      if (wire === 0) this.varint();
      else if (wire === 1) this.p += 8;
      else if (wire === 2) this.sub();
      else if (wire === 5) this.p += 4;
      else throw new Error("pbf: bad field");
    }
  }
  bytes(): Uint8Array {
    return this.b.subarray(this.p, this.end);
  }
}

type Kind = "nodes" | "ways" | "relations";
interface Blob {
  at: number;
  size: number;
  kinds?: Set<Kind>;
}

export class Pbf {
  private fd: number;
  private blobs: Blob[] = [];
  constructor(path: string) {
    this.fd = openSync(path, "r");
    const size = fstatSync(this.fd).size;
    for (let at = 0; at < size; ) {
      const n = this.read(at, 4).readUInt32BE(0);
      if (n > 64 * 1024) throw new Error("pbf: not an OSM file");
      let type = "", data = 0;
      const h = new Reader(this.read(at + 4, n));
      h.fields((f) => {
        if (f === 1) return (type = Buffer.from(h.sub().bytes()).toString()), true;
        if (f === 3) return (data = h.varint()), true;
      });
      if (data > BLOB_MAX) throw new Error("pbf: block too large");
      if (type === "OSMData") this.blobs.push({ at: at + 4 + n, size: data });
      at += 4 + n + data;
      if (at > size) throw new Error("pbf: cut off");
    }
  }

  close(): void {
    closeSync(this.fd);
  }

  private read(at: number, n: number): Buffer {
    const b = Buffer.allocUnsafe(n);
    if (readSync(this.fd, b, 0, n, at) !== n) throw new Error("pbf: cut off");
    return b;
  }

  private *blocks(want: Kind[]): Generator<{ blob: Blob; strings: Uint8Array[]; groups: Reader[]; pos: (v: number, lon: boolean) => number }> {
    for (const blob of this.blobs) {
      if (blob.kinds && !want.some((k) => blob.kinds!.has(k))) continue;
      const outer = new Reader(this.read(blob.at, blob.size));
      let raw: Uint8Array | undefined;
      outer.fields((f) => {
        if (f === 1) return (raw = outer.sub().bytes()), true;
        if (f === 3) return (raw = inflateSync(outer.sub().bytes(), { maxOutputLength: BLOB_MAX })), true;
      });
      if (!raw) throw new Error("pbf: compression not supported");
      const strings: Uint8Array[] = [];
      const groups: Reader[] = [];
      let gran = 100, latOff = 0, lonOff = 0;
      const b = new Reader(raw);
      b.fields((f) => {
        if (f === 1) {
          const t = b.sub();
          t.fields((g) => (g === 1 ? (strings.push(t.sub().bytes()), true) : undefined));
          return true;
        }
        if (f === 2) return groups.push(b.sub()), true;
        if (f === 17) return (gran = b.varint()), true;
        if (f === 19) return (latOff = b.varint()), true;
        if (f === 20) return (lonOff = b.varint()), true;
      });
      yield { blob, strings, groups, pos: (v, lon) => Math.round(((lon ? lonOff : latOff) + gran * v) / 100) / 1e7 };
    }
  }

  /** Every element `keep` says yes to, by its tag names first, so most of the file is never turned into text. */
  elements(keep: (tags: Record<string, string>) => boolean, keys: ReadonlySet<string>, each: (e: Element) => void): void {
    for (const { blob, strings, groups, pos } of this.blocks(["nodes", "ways", "relations"])) {
      const kinds = (blob.kinds = new Set<Kind>());
      const text: (string | undefined)[] = [];
      const str = (i: number) => (text[i] ??= Buffer.from(strings[i] ?? []).toString("utf8"));
      const wanted = strings.map((_, i) => strings[i]!.length < 24 && keys.has(str(i)));
      const tagged = (ks: number[], vs: number[]) => {
        if (!ks.some((k) => wanted[k])) return undefined;
        const t: Record<string, string> = Object.create(null) as Record<string, string>;
        ks.forEach((k, i) => (t[str(k)] = str(vs[i]!)));
        return keep(t) ? t : undefined;
      };
      for (const g of groups)
        g.fields((f) => {
          if (f === 2) {
            kinds.add("nodes");
            const d = g.sub();
            let ids: Reader | undefined, lats: Reader | undefined, lons: Reader | undefined, kv: Reader | undefined;
            d.fields((x) => {
              if (x === 1) return (ids = d.sub()), true;
              if (x === 8) return (lats = d.sub()), true;
              if (x === 9) return (lons = d.sub()), true;
              if (x === 10) return (kv = d.sub()), true;
            });
            if (!ids || !lats || !lons || !kv) return true;
            let id = 0, lat = 0, lon = 0;
            while (ids.p < ids.end) {
              id += ids.sint();
              lat += lats.sint();
              lon += lons.sint();
              const ks: number[] = [], vs: number[] = [];
              while (kv.p < kv.end) {
                const k = kv.varint();
                if (!k) break;
                ks.push(k);
                vs.push(kv.varint());
              }
              const tags = ks.length ? tagged(ks, vs) : undefined;
              if (tags) each({ type: "node", id, tags, lat: pos(lat, false), lon: pos(lon, true) });
            }
            return true;
          }
          if (f !== 3 && f !== 4) return;
          const way = f === 3;
          kinds.add(way ? "ways" : "relations");
          const { id, ks, vs, first } = thing(g.sub(), way);
          const tags = ks.length ? tagged(ks, vs) : undefined;
          if (tags) each({ type: way ? "way" : "relation", id, tags, first });
          return true;
        });
    }
  }

  /** The first node of each of these ways. Only after elements(), which notes where the ways are. */
  waysFirstNode(ids: ReadonlySet<number>): Map<number, number> {
    const out = new Map<number, number>();
    if (ids.size)
      for (const { groups } of this.blocks(["ways"]))
        for (const g of groups)
          g.fields((f) => {
            if (f !== 3) return;
            const w = thing(g.sub(), true);
            if (ids.has(w.id) && w.first !== undefined) out.set(w.id, w.first);
            return true;
          });
    return out;
  }

  /** Where these nodes are. */
  positions(ids: ReadonlySet<number>): Map<number, [number, number]> {
    const out = new Map<number, [number, number]>();
    if (ids.size)
      for (const { groups, pos } of this.blocks(["nodes"]))
        for (const g of groups)
          g.fields((f) => {
            if (f !== 2) return;
            const d = g.sub();
            const found: [number, number][] = [];
            let lats: Reader | undefined, lons: Reader | undefined;
            d.fields((x) => {
              if (x === 1) {
                const r = d.sub();
                for (let id = 0, i = 0; r.p < r.end; i++) if (ids.has((id += r.sint()))) found.push([i, id]);
                return true;
              }
              if (x === 8) return (lats = d.sub()), true;
              if (x === 9) return (lons = d.sub()), true;
            });
            if (!found.length || !lats || !lons) return true;
            let lat = 0, lon = 0, i = 0;
            for (const [at, id] of found) {
              for (; i <= at; i++) (lat += lats.sint()), (lon += lons.sint());
              out.set(id, [pos(lat, false), pos(lon, true)]);
            }
            return true;
          });
    return out;
  }
}

function thing(r: Reader, way: boolean): { id: number; ks: number[]; vs: number[]; first?: number } {
  let id = 0, first: number | undefined, member: number | undefined;
  const ks: number[] = [], vs: number[] = [];
  const list = (into: number[]) => {
    const s = r.sub();
    while (s.p < s.end) into.push(s.varint());
  };
  r.fields((f) => {
    if (f === 1) return (id = r.varint()), true;
    if (f === 2) return list(ks), true;
    if (f === 3) return list(vs), true;
    if (way && f === 8) return (first = r.sub().sint()), true;
    if (!way && f === 9) return (member = r.sub().sint()), true;
    // A relation's member types: 1 is a way.
    if (!way && f === 10) {
      if (r.sub().varint() === 1) first = member;
      return true;
    }
  });
  return { id, ks, vs, first };
}
