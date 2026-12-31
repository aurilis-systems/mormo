import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { kvGet, kvSet, type DB } from "./db.js";
import { log } from "./log.js";
import type { UpdateRow } from "./updates.js";
import { knownRates, setRates, type Rates } from "./usage.js";

// New Claude models (docs/models.md): noticed, put through the behaviour suite beside the one in use, and
// offered to the owner with what they scored and cost. Nothing switches without the owner's approval.

const ID = /^claude-(opus|sonnet|haiku)-(\d{1,2})-(\d{1,2})$/;
export type Family = "opus" | "sonnet" | "haiku";

export const familyOf = (id: string): Family | undefined => ID.exec(id)?.[1] as Family | undefined;
export function newerModel(a: string, b: string): boolean {
  const [x, y] = [ID.exec(a), ID.exec(b)];
  return !!x && !!y && x[1] === y[1] && (Number(x[2]) - Number(y[2]) || Number(x[3]) - Number(y[3])) > 0;
}
/** "Claude Sonnet 5.6" */
export function modelName(id: string): string {
  const m = ID.exec(id);
  return m ? `Claude ${m[1]![0]!.toUpperCase()}${m[1]!.slice(1)} ${m[2]}.${m[3]}` : id;
}

/** Every setting that names a model, but fast mode's: only some models have fast output (agent/mode.ts). */
const ROLES: { get: (c: Config) => string; set: (c: Config, id: string) => void }[] = [
  { get: (c) => c.model, set: (c, id) => (c.model = id) },
  { get: (c) => c.advisor_model, set: (c, id) => (c.advisor_model = id) },
  { get: (c) => c.smart_model, set: (c, id) => (c.smart_model = id) },
  { get: (c) => c.triage_model, set: (c, id) => (c.triage_model = id) },
  { get: (c) => c.legal_check.model, set: (c, id) => (c.legal_check.model = id) },
  { get: (c) => c.fact_check.model, set: (c, id) => (c.fact_check.model = id) },
];

/** A model's prices from Anthropic's public page, if the page still reads the way it does for a model whose prices we know. */
export function pricesFrom(page: string, id: string, known: [string, Rates][]): Rates | undefined {
  const read = (m: string): Rates | undefined => {
    // The first row that is this version and no other: "5.6", then a space.
    const row = page.split("\n").find((l) => l.startsWith(`| ${modelName(m)} `));
    const n = row?.split("|").slice(2, 7).map((c) => /^\s*\$(\d+(?:\.\d+)?) \/ MTok/.exec(c)?.[1]);
    if (n?.length !== 5 || n.some((x) => x === undefined)) return undefined;
    const [input, cacheWrite, cacheWrite1h, cacheRead, output] = n.map(Number) as [number, number, number, number, number];
    return { input, output, cacheWrite, cacheWrite1h, cacheRead };
  };
  const same = (a: Rates | undefined, b: Rates) => !!a && (Object.keys(b) as (keyof Rates)[]).every((k) => a[k] === b[k]);
  return known.length && known.every(([m, r]) => same(read(m), r)) ? read(id) : undefined;
}

export interface Suite {
  passed: number;
  ran: number;
  failed: string[];
  usd: number;
}
export interface Trial {
  family: Family;
  from: string;
  to: string;
  before?: Suite;
  after?: Suite;
  priced: boolean;
  problem?: string;
}
/** At least as good as the one in use, on the same day. */
export const goodEnough = (t: Trial): boolean => !!t.after && !!t.before && t.after.ran === t.before.ran && t.after.passed >= t.before.passed;

/** The behaviour suite in a process of its own, with the API key and nothing else of Mormo's. */
export function runSuite(env: Record<string, string>): Promise<Suite> {
  const home = mkdtempSync(join(tmpdir(), "mormo-suite-"));
  return new Promise<Suite>((resolve, reject) => {
    const args = [fileURLToPath(new URL("./eval/run.js", import.meta.url)), "--json"];
    execFile(process.execPath, args, { env: { PATH: process.env.PATH ?? "", HOME: home, TMPDIR: home, NODE_NO_WARNINGS: "1", ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY ?? "", ...env }, timeout: 60 * 60_000, maxBuffer: 64 * 1024 ** 2 }, (e, out) => {
      // It exits 1 when a scenario fails; that's a result.
      const line = out.trimEnd().split("\n").findLast((l) => l.startsWith('{"suite":'));
      if (line) resolve((JSON.parse(line) as { suite: Suite }).suite);
      else reject(new Error(`the behaviour suite didn't finish: ${String(e?.message ?? "no result").split("\n")[0]!.slice(0, 200)}`));
    });
  }).finally(() => rmSync(home, { recursive: true, force: true }));
}

type Switches = Partial<Record<Family, { to: string; over: string[] }>>;
interface Queued {
  to: string;
  tries: number;
}

export class Models {
  /** What the config file says, before any switch. */
  private configured: string[];
  private running = false;
  constructor(
    private d: { cfg: Config; db: DB; list: () => Promise<string[]>; suite?: typeof runSuite; tell: (t: Trial) => Promise<void>; get?: typeof fetch; now?: () => number; /** Whether the owner is likely up: an approval lapses in half an hour. */ awake?: () => boolean },
  ) {
    this.configured = ROLES.map((r) => r.get(d.cfg));
    for (const [id, r] of Object.entries(this.kv<Record<string, Rates>>("models.rates") ?? {})) setRates(id, r);
    this.apply();
  }

  private kv<T>(key: string): T | undefined {
    return (JSON.parse(kvGet(this.d.db, key) ?? "null") as T | null) ?? undefined;
  }

  /** Put the owner's switches over the config. One made over a setting that has since been edited no longer counts. */
  private apply(): void {
    const sw = this.kv<Switches>("models.switched") ?? {};
    for (const [i, role] of ROLES.entries()) {
      const s = sw[familyOf(this.configured[i]!) ?? ("" as Family)];
      role.set(this.d.cfg, s?.over.includes(this.configured[i]!) ? s.to : this.configured[i]!);
    }
  }

  /** The newest of a family now in use, if any setting uses it. */
  current(f: Family): string | undefined {
    return ROLES.map((r) => r.get(this.d.cfg)).filter((id) => familyOf(id) === f).reduce<string | undefined>((a, b) => (!a || newerModel(b, a) ? b : a), undefined);
  }

  /** Why this model can't be switched to, or nothing. */
  refuse(id: string): string | undefined {
    const f = familyOf(id);
    if (!f || !this.current(f)) return `${id} isn't an Opus, Sonnet or Haiku model Mormo could use in place of one it has`;
    if (this.current(f) === id) return `${modelName(id)} is already in use`;
    if (!(this.kv<string[]>("models.seen") ?? []).includes(id) && !this.configured.includes(id)) return `the Claude API doesn't list ${id}`;
    return undefined;
  }

  switchTo(id: string): { from: string; to: string } {
    const no = this.refuse(id);
    if (no) throw new Error(no);
    const f = familyOf(id)!;
    const from = this.current(f)!;
    kvSet(this.d.db, "models.switched", JSON.stringify({ ...this.kv<Switches>("models.switched"), [f]: { to: id, over: this.configured.filter((c) => familyOf(c) === f) } } satisfies Switches));
    this.apply();
    log.info("models: switched", { from, to: id });
    return { from, to: id };
  }

  /** Once a day: is there a newer one? Then its trial, on its own. */
  async tick(): Promise<void> {
    const { db } = this.d;
    const now = (this.d.now ?? Date.now)();
    if (this.running) return;
    const queued = this.kv<Queued>("models.trial");
    if (queued) {
      if (this.d.awake && !this.d.awake()) return;
      this.running = true;
      // Not awaited: it takes several minutes, and the other updates go on meanwhile.
      void this.trial(queued)
        .catch((e) => log.warn("models: a trial failed", { model: queued.to, error: String(e).slice(0, 300) }))
        .finally(() => (this.running = false));
      return;
    }
    if (now - Number(kvGet(db, "models.checked_at") ?? 0) < 24 * 3600_000) return;
    const ids = (await this.d.list()).filter((id) => ID.test(id));
    kvSet(db, "models.checked_at", String(now));
    kvSet(db, "models.seen", JSON.stringify(ids));
    const tried = this.kv<string[]>("models.tried") ?? [];
    const next = (["sonnet", "opus", "haiku"] as const).flatMap((f) => {
      const cur = this.current(f);
      const best = cur && ids.filter((id) => newerModel(id, cur)).reduce<string | undefined>((a, b) => (!a || newerModel(b, a) ? b : a), undefined);
      return best && !tried.includes(best) ? [best] : [];
    })[0];
    if (!next) return;
    kvSet(db, "models.trial", JSON.stringify({ to: next, tries: 0 } satisfies Queued));
    // The others, if there are more, right after this one.
    kvSet(db, "models.checked_at", "0");
  }

  private async trial(q: Queued): Promise<void> {
    const { db, cfg } = this.d;
    const family = familyOf(q.to)!;
    const from = this.current(family)!;
    const done = () => {
      kvSet(db, "models.trial", "null");
      kvSet(db, "models.tried", JSON.stringify([...(this.kv<string[]>("models.tried") ?? []), q.to]));
    };
    // Counted before it runs: a restart kills it, and it mustn't start over for ever.
    if (q.tries >= 3) return done();
    kvSet(db, "models.trial", JSON.stringify({ ...q, tries: q.tries + 1 } satisfies Queued));
    const rates = await this.price(q.to, from);
    const env = (id: string): Record<string, string> => ({
      ...(family === "haiku" ? { MORMO_EVAL_MODEL: cfg.model, MORMO_EVAL_CHECK_MODEL: id } : { MORMO_EVAL_MODEL: id }),
      MORMO_EVAL_EFFORT: cfg.effort,
      ...(cfg.chain ? { MORMO_EVAL_RPC: cfg.chain.rpc_url } : {}),
      ...(rates ? { MORMO_EVAL_RATES: JSON.stringify({ [q.to]: rates }) } : {}),
    });
    const suite = this.d.suite ?? runSuite;
    const t: Trial = { family, from, to: q.to, priced: !!rates };
    try {
      // On the same day and code, so a bad hour at the API or a flaky scenario isn't held against the new one.
      [t.before, t.after] = await Promise.all([suite(env(from)), suite(env(q.to))]);
    } catch (e) {
      if (q.tries < 2) throw e;
      t.problem = String(e instanceof Error ? e.message : e).slice(0, 300);
    }
    done();
    kvSet(db, "models.last", JSON.stringify(t));
    log.info("models: tried a new one", { to: t.to, passed: t.after?.passed, ran: t.after?.ran, before: t.before?.passed, usd: t.after?.usd, usd_before: t.before?.usd });
    await this.d.tell(t);
  }

  private async price(id: string, from: string): Promise<Rates | undefined> {
    const known = knownRates(id);
    if (known) return known;
    try {
      const res = await (this.d.get ?? fetch)("https://platform.claude.com/docs/en/about-claude/pricing.md", { headers: { "User-Agent": "mormo-updates/1.0" }, signal: AbortSignal.timeout(20_000) });
      const mine = knownRates(from);
      const r = res.ok && mine ? pricesFrom(await res.text(), id, [[from, mine]]) : undefined;
      if (!r) return undefined;
      setRates(id, r);
      kvSet(this.d.db, "models.rates", JSON.stringify({ ...this.kv<Record<string, Rates>>("models.rates"), [id]: r }));
      return r;
    } catch {
      return undefined;
    }
  }

  status(): UpdateRow[] {
    const q = this.kv<Queued>("models.trial");
    const last = this.kv<Trial>("models.last");
    return (["sonnet", "opus", "haiku"] as const).flatMap((f): UpdateRow[] => {
      const cur = this.current(f);
      if (!cur) return [];
      const trying = q && familyOf(q.to) === f;
      const waiting = last?.family === f && newerModel(last.to, cur);
      return [{ what: modelName(cur).replace(/ [\d.]+$/, ""), current: ID.exec(cur)!.slice(2).join("."), state: trying ? "updating" : waiting ? "behind" : "current", detail: trying ? `${modelName(q.to)} is being tried` : waiting ? `${modelName(last.to)} is out: ${summary(last)}` : undefined }];
    });
  }
}

/** What a trial found, in a sentence or two. */
export function summary(t: Trial): string {
  if (!t.after || !t.before) return `its trial couldn't be run (${t.problem ?? "no result"}).`;
  const usd = (n: number) => `$${n.toFixed(2)}`;
  const only = t.after.failed.filter((x) => !t.before!.failed.includes(x));
  return `it passed ${t.after.passed} of ${t.after.ran} behaviour tests, and ${modelName(t.from)} passed ${t.before.passed}. ${t.priced ? `The same tests cost ${usd(t.after.usd)}, against ${usd(t.before.usd)}.` : "Its price couldn't be read, so check that first."}${only.length ? ` New failures: ${only.join(", ")}.` : ""}`;
}
