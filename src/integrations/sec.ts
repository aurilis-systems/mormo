// Companies' own filings, straight from the SEC's EDGAR: what was filed, the figures reported in it, and
// a search of the filings' text. Keyless. Private companies are in it too, by their fundraising notices
// (Form D). www.sec.gov wants a contact address from programs, so nothing here asks it for anything.

const UA = "mormo-filings/1.0 (personal assistant)";
const SEARCH = "https://efts.sec.gov/LATEST/search-index";
const DATA = "https://data.sec.gov";

export interface Company {
  cik: string;
  name: string;
  tickers: string[];
}
export interface Filing {
  form: string;
  filed: string;
  period?: string;
  about?: string;
  url: string;
}
export interface Figure {
  what: string;
  period: string;
  value: number;
  unit: string;
  year_before?: number;
  from: string;
}

/** Asked twice: its search drops the odd request. */
async function json<T>(url: string, get: typeof fetch): Promise<T | undefined> {
  const ask = () => get(url, { headers: { "User-Agent": UA, Accept: "application/json" }, signal: AbortSignal.timeout(20_000) });
  let res = await ask().catch(() => undefined);
  if (!res || res.status >= 500) res = await ask();
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`${new URL(url).hostname}: HTTP ${res.status}`);
  return (await res.json()) as T;
}

const plain = (s: string) => s.toLowerCase().replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").replace(/\b(inc|incorporated|corp|corporation|co|company|ltd|limited|plc|llc|lp|holdings?|group|the)\b/g, " ").replace(/\s+/g, " ").trim();

/** Best match first: that ticker, then that name, then names that start with it. The rest are only like it. */
export async function findCompanies(query: string, get: typeof fetch = fetch): Promise<{ best?: Company; others: Company[] }> {
  const b = await json<{ hits?: { hits?: { _id: string; _source: { entity: string; tickers?: string | null } }[] } }>(`${SEARCH}?${new URLSearchParams({ keysTyped: query.trim() })}`, get);
  const all = (b?.hits?.hits ?? []).map((h): Company => ({ cik: h._id, name: h._source.entity.replace(/ \([A-Z0-9., -]+\)$/, ""), tickers: (h._source.tickers ?? "").split(",").map((t) => t.trim()).filter(Boolean) }));
  const want = plain(query);
  const fit = (c: Company) => (c.tickers.includes(query.trim().toUpperCase()) ? 3 : plain(c.name) === want ? 2 : want && plain(c.name).startsWith(`${want} `) && c.tickers.length ? 1 : 0);
  const ranked = all.map((c) => ({ c, fit: fit(c) })).sort((a, b) => b.fit - a.fit);
  const best = ranked[0]?.fit ? ranked[0].c : undefined;
  return { ...(best ? { best } : {}), others: ranked.map((r) => r.c).filter((c) => c !== best).slice(0, 5) };
}

/** What an 8-K's item numbers mean, for the ones worth knowing. */
const ITEMS: Record<string, string> = {
  "1.01": "material agreement", "1.02": "agreement ended", "1.03": "bankruptcy", "1.05": "cybersecurity incident", "2.01": "acquisition or sale completed", "2.02": "results", "2.03": "new debt", "2.05": "layoffs or closures", "2.06": "impairment",
  "3.01": "delisting notice", "3.02": "unregistered share sale", "4.01": "auditor change", "4.02": "past financials can't be relied on", "5.01": "change of control", "5.02": "directors or officers", "5.03": "bylaws", "5.07": "shareholder vote", "7.01": "investor disclosure", "8.01": "other event",
};
/** Insiders' trades: dozens a month at a big company, so only when asked for. */
const INSIDER = /^(3|4|5|144)(\/A)?$/;
/** A bank's terms for each note it sells, several a day. */
const ROUTINE = /^(424B\d|FWP)$/;

const docUrl = (cik: string, accession: string, doc = "") => `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll("-", "")}/${doc}`;
const same = (form: string, wanted: string[]) => wanted.some((w) => form === w || form === `${w}/A`);

interface Submissions {
  name: string;
  tickers?: string[];
  exchanges?: string[];
  sicDescription?: string;
  fiscalYearEnd?: string;
  filings: { recent: Record<"form" | "filingDate" | "reportDate" | "items" | "primaryDocument" | "primaryDocDescription" | "accessionNumber", string[]> };
}

export interface CompanyFilings {
  company: { name: string; cik: string; tickers?: string[]; exchange?: string; business?: string; fiscal_year_ends?: string };
  filings: Filing[];
  insider_filings_90_days?: number;
}

export async function filingsOf(c: Company, forms: string[], limit: number, now: number, get: typeof fetch = fetch): Promise<CompanyFilings> {
  const s = await json<Submissions>(`${DATA}/submissions/CIK${c.cik.padStart(10, "0")}.json`, get);
  if (!s) throw new Error(`the SEC has no filings for ${c.name}`);
  const r = s.filings.recent;
  const rows = r.form.map((form, i) => {
    const about = (r.items[i] ?? "").split(",").flatMap((x) => ITEMS[x.trim()] ?? []).join(", ") || (r.primaryDocDescription[i] !== form ? r.primaryDocDescription[i] : "");
    return { form, filed: r.filingDate[i]!, ...(r.reportDate[i] ? { period: r.reportDate[i] } : {}), ...(about ? { about } : {}), url: docUrl(c.cik, r.accessionNumber[i]!, r.primaryDocument[i]) };
  });
  const since = new Date(now - 90 * 86400_000).toISOString().slice(0, 10);
  const insiders = rows.filter((f) => INSIDER.test(f.form) && f.filed >= since).length;
  const end = /^(\d\d)(\d\d)$/.exec(s.fiscalYearEnd ?? "");
  return {
    company: { name: s.name, cik: c.cik, ...(s.tickers?.length ? { tickers: s.tickers } : {}), ...(s.exchanges?.[0] ? { exchange: s.exchanges[0] } : {}), ...(s.sicDescription ? { business: s.sicDescription } : {}), ...(end ? { fiscal_year_ends: `${end[1]}-${end[2]}` } : {}) },
    filings: rows.filter((f) => (forms.length ? same(f.form, forms) : !INSIDER.test(f.form) && !ROUTINE.test(f.form))).slice(0, limit),
    ...(!forms.length && insiders ? { insider_filings_90_days: insiders } : {}),
  };
}

interface Fact {
  start?: string;
  end: string;
  val: number;
  form: string;
  filed: string;
}
/** A figure and the names companies report it under. The one with the newest number wins. */
const FIGURES: [string, string[]][] = [
  ["Revenue", ["RevenueFromContractWithCustomerExcludingAssessedTax", "Revenues", "RevenueFromContractWithCustomerIncludingAssessedTax", "SalesRevenueNet", "RevenuesNetOfInterestExpense"]],
  ["Operating income", ["OperatingIncomeLoss"]],
  ["Net income", ["NetIncomeLoss", "ProfitLoss"]],
  ["Diluted earnings per share", ["EarningsPerShareDiluted"]],
  ["Cash", ["CashAndCashEquivalentsAtCarryingValue", "CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents"]],
  ["Total assets", ["Assets"]],
  ["Shareholders' equity", ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"]],
];
const days = (f: Fact) => (f.start ? (Date.parse(f.end) - Date.parse(f.start)) / 86400_000 : 0);

/** The latest year and quarter a company reported, each with the same period a year before. */
export function figures(facts: Record<string, { units: Record<string, Fact[]> }>): Figure[] {
  return FIGURES.flatMap(([what, tags]): Figure[] => {
    const series = tags.flatMap((t) => Object.entries(facts[t]?.units ?? {}).slice(0, 1).map(([unit, all]) => ({ unit, all: all.filter((f) => /^(10-[KQ]|20-F|40-F)/.test(f.form)) }))).filter((s) => s.all.length);
    const last = (s: { all: Fact[] }) => s.all.reduce((m, f) => (f.end > m ? f.end : m), "");
    const s = series.sort((a, b) => last(b).localeCompare(last(a)))[0];
    if (!s) return [];
    const pick = (ok: (f: Fact) => boolean, label: (f: Fact) => string): Figure[] => {
      // The same period is repeated, sometimes corrected, in later reports: the last filed counts.
      const fits = s.all.filter(ok).sort((a, b) => a.end.localeCompare(b.end) || a.filed.localeCompare(b.filed));
      const f = fits.at(-1);
      if (!f) return [];
      const before = fits.filter((x) => Math.abs((Date.parse(f.end) - Date.parse(x.end)) / 86400_000 - 365) < 20).at(-1);
      return [{ what, period: label(f), value: f.val, unit: s.unit, ...(before ? { year_before: before.val } : {}), from: `${f.form} filed ${f.filed}` }];
    };
    if (s.all.every((f) => !f.start)) return pick(() => true, (f) => `at ${f.end}`);
    return [...pick((f) => days(f) > 340 && days(f) < 380, (f) => `year to ${f.end}`), ...pick((f) => days(f) > 75 && days(f) < 105, (f) => `quarter to ${f.end}`)];
  });
}

export async function figuresOf(c: Company, get: typeof fetch = fetch): Promise<Figure[]> {
  const b = await json<{ facts?: Record<string, Record<string, { units: Record<string, Fact[]> }>> }>(`${DATA}/api/xbrl/companyfacts/CIK${c.cik.padStart(10, "0")}.json`, get);
  return b?.facts?.["us-gaap"] ? figures(b.facts["us-gaap"]) : [];
}

export interface TextHit extends Filing {
  company: string;
}
/** Filings, exhibits included, that have these words. Quoted words must be together. It goes back to 2001. */
export async function searchText(q: { words: string; cik?: string; forms: string[]; since?: string; until: string; limit: number }, get: typeof fetch = fetch): Promise<{ total: number; hits: TextHit[] }> {
  const p = new URLSearchParams({ q: q.words, dateRange: "custom", startdt: q.since ?? "2001-01-01", enddt: q.until });
  if (q.forms.length) p.set("forms", q.forms.join(","));
  if (q.cik) p.set("ciks", q.cik.padStart(10, "0"));
  const b = await json<{ hits?: { total?: { value: number }; hits?: { _id: string; _source: { ciks: string[]; display_names: string[]; form: string; file_date: string; period_ending?: string | null; file_type?: string; file_description?: string | null } }[] } }>(`${SEARCH}?${p}`, get);
  const hits = (b?.hits?.hits ?? []).map(({ _id, _source: s }): TextHit => {
    const [accession, doc] = [_id.slice(0, _id.indexOf(":")), _id.slice(_id.indexOf(":") + 1)];
    const part = [s.file_type !== s.form ? s.file_type : "", s.file_description !== s.file_type ? s.file_description : ""].filter(Boolean).join(": ");
    return { company: s.display_names.map((n) => n.replace(/\s+\(CIK \d+\)$/, "").replace(/\s+/g, " ")).join("; "), form: s.form, filed: s.file_date, ...(s.period_ending ? { period: s.period_ending } : {}), ...(part ? { about: part } : {}), url: docUrl(s.ciks[0]!, accession, doc) };
  });
  return { total: b?.hits?.total?.value ?? 0, hits: hits.slice(0, q.limit) };
}
