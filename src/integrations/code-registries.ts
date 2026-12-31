// GitHub, npm and PyPI asked directly: public, keyless, and fresher than a search engine's copy.

export interface CodeHit {
  name: string;
  url: string;
  description?: string;
  version?: string;
  updated?: string;
  stars?: number;
  license?: string;
  homepage?: string;
  repository?: string;
}
export type Registry = "github" | "npm" | "pypi";

type Json = Record<string, any>;
const UA = "mormo-search/1.0 (personal assistant)";
const str = (v: unknown, max = 400) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);
const lean = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;

/** Which registry a query plainly asks for, unless it's after a discussion, which these don't answer. */
export function registryFor(query: string): Registry | undefined {
  if (/\b(issues?|errors?|bugs?|discussions?|pull requests?|outage|status|down|vs|versus|pricing|actions)\b/i.test(query)) return undefined;
  return /\bnpm\b/i.test(query) ? "npm" : /\bpypi\b|\bpip install\b/i.test(query) ? "pypi" : /\bgithub\b/i.test(query) ? "github" : undefined;
}

const subject = (q: string) => q.replace(/https?:\/\/(www\.)?|\b(github(\.com)?|npm(js)?(\.com)?|pypi(\.org)?|pip install|repo(sitory)?|package|library|latest|version|release|site:\S*)\b/gi, " ").replace(/[^\p{L}\p{N}@/._ -]+/gu, " ").split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w));

export async function searchCode(where: Registry, query: string, get: typeof fetch = fetch): Promise<CodeHit[]> {
  const ws = subject(query);
  if (!ws.length) return [];
  const json = async (url: string): Promise<Json | undefined> => {
    const res = await get(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
    if (res.status === 404) return undefined;
    if (!res.ok) throw new Error(`${new URL(url).hostname}: HTTP ${res.status}`);
    return (await res.json()) as Json;
  };
  if (where === "pypi") {
    // PyPI has no search of its own, only packages by name.
    const i = (await json(`https://pypi.org/pypi/${encodeURIComponent(ws[0]!)}/json`))?.info as Json | undefined;
    const links = (i?.project_urls ?? {}) as Record<string, string>;
    return i ? [lean({ name: String(i.name), url: `https://pypi.org/project/${i.name}/`, description: str(i.summary), version: str(i.version), license: str(i.license_expression ?? i.license, 60), homepage: str(i.home_page), repository: Object.values(links).find((u) => /github\.com|gitlab\.com/.test(u)) })] : [];
  }
  if (where === "npm") {
    const b = await json(`https://registry.npmjs.org/-/v1/search?${new URLSearchParams({ text: ws.join(" "), size: "5" })}`);
    return ((b?.objects ?? []) as Json[]).map(({ package: p }) => lean({ name: String(p.name), url: `https://www.npmjs.com/package/${p.name}`, description: str(p.description), version: str(p.version), updated: str(p.date)?.slice(0, 10), license: str(p.license, 60), homepage: str(p.links?.homepage), repository: str(p.links?.repository) }));
  }
  // GitHub wants every word to match, so words are dropped from the end until something does; the
  // name has to hold the first one then, or a loose match would pass for the thing asked about.
  for (let n = Math.min(ws.length, 6), tries = 0; n > 0 && tries < 3; n = n > 2 ? 2 : n - 1, tries++) {
    const items = ((await json(`https://api.github.com/search/repositories?${new URLSearchParams({ q: ws.slice(0, n).join(" "), per_page: "5" })}`))?.items ?? []) as Json[];
    const first = ws[0]!.toLowerCase().split("/").at(-1)!;
    const hits = n === ws.length ? items : items.filter((r) => String(r.full_name).toLowerCase().includes(first));
    if (!hits.length) continue;
    const out = hits.map((r): CodeHit => lean({ name: String(r.full_name), url: String(r.html_url), description: str(r.description), updated: str(r.pushed_at)?.slice(0, 10), stars: r.stargazers_count as number, license: str(r.license?.spdx_id, 60), homepage: str(r.homepage) }));
    const release = await json(`https://api.github.com/repos/${out[0]!.name}/releases/latest`).catch(() => undefined);
    if (release) out[0] = lean({ ...out[0]!, version: str(release.tag_name, 80) });
    return out;
  }
  return [];
}
