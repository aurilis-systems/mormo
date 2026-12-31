import { test } from "node:test";
import assert from "node:assert/strict";
import { figures, filingsOf, findCompanies, searchText } from "../src/integrations/sec.js";

// Companies' filings from the SEC (src/integrations/sec.ts): the right company, the right period.

const reply = (body: unknown) => (async () => new Response(JSON.stringify(body))) as unknown as typeof fetch;

test("sec: a company is the one with that ticker or name, never a fund that borrows it", async () => {
  const hits = (...l: [string, string, string?][]) => reply({ hits: { hits: l.map(([_id, entity, tickers]) => ({ _id, _source: { entity, tickers: tickers ?? null } })) } });
  const list = hits(["9", "Lumen Fund I, LLC"], ["1", "LUMEN GAS CO (LMG)", "LMG"], ["2", "Lumen & Sons, Inc. (LUM, LUM-PA)", "LUM, LUM-PA"], ["3", "Lumen, Inc."]);
  assert.deepEqual((await findCompanies("lum", list)).best, { cik: "2", name: "Lumen & Sons, Inc.", tickers: ["LUM", "LUM-PA"] });
  assert.equal((await findCompanies("Lumen", list)).best?.cik, "3", "its whole name, though it isn't listed");
  assert.equal((await findCompanies("Lumen Gas", list)).best?.cik, "1");
  const none = await findCompanies("Lumen", hits(["9", "Lumen Fund I, LLC"], ["8", "MCF Lumen LP"]));
  assert.deepEqual([none.best, none.others.length], [undefined, 2]);
});

test("sec: figures are the latest year and quarter, as last corrected, against the same period before", () => {
  const f = (start: string | undefined, end: string, val: number, form = "10-Q", filed = end) => ({ ...(start ? { start } : {}), end, val, form, filed });
  const out = figures({
    // Dropped by the company years ago, for the name after it.
    Revenues: { units: { USD: [f("2018-01-01", "2018-12-31", 1, "10-K")] } },
    RevenueFromContractWithCustomerExcludingAssessedTax: {
      units: {
        USD: [
          f("2025-01-01", "2025-12-31", 400, "10-K", "2026-02-01"),
          f("2024-01-01", "2024-12-31", 300, "10-K", "2025-02-01"),
          f("2024-01-01", "2024-12-31", 290, "10-K", "2026-02-01"),
          f("2025-07-01", "2025-09-30", 100),
          f("2026-07-01", "2026-09-30", 150),
          f("2026-01-01", "2026-09-30", 420),
          f("2026-10-01", "2026-12-31", 999, "8-K"),
        ],
      },
    },
    Assets: { units: { USD: [f(undefined, "2025-09-30", 10), f(undefined, "2026-09-30", 12)] } },
  });
  assert.deepEqual(out.map((x) => [x.what, x.period, x.value, x.year_before]), [
    ["Revenue", "year to 2025-12-31", 400, 290],
    ["Revenue", "quarter to 2026-09-30", 150, 100],
    ["Total assets", "at 2026-09-30", 12, 10],
  ]);
});

test("sec: filings and text hits link the document itself; insiders' trades and note sales only when asked", async () => {
  const col = (...x: string[]) => x;
  const recent = {
    form: col("424B2", "4", "8-K", "10-K/A"), filingDate: col("2026-12-30", "2026-12-20", "2026-11-02", "2026-02-20"), reportDate: col("", "2026-12-18", "2026-11-02", "2025-12-31"), items: col("", "", "2.02,9.01", ""),
    primaryDocument: col("n.htm", "f.xml", "r.htm", "k.htm"), primaryDocDescription: col("", "FORM 4", "8-K", "10-K/A"), accessionNumber: col("0000000001-26-000004", "0000000001-26-000003", "0000000001-26-000002", "0000000001-26-000001"),
  };
  const get = reply({ name: "Lumen", fiscalYearEnd: "1231", filings: { recent } });
  const c = { cik: "42", name: "Lumen", tickers: [] };
  const now = Date.UTC(2026, 11, 31);
  const r = await filingsOf(c, [], 10, now, get);
  assert.deepEqual([r.filings.map((x) => x.form), r.insider_filings_90_days], [["8-K", "10-K/A"], 1]);
  assert.deepEqual(r.filings[0], { form: "8-K", filed: "2026-11-02", period: "2026-11-02", about: "results", url: "https://www.sec.gov/Archives/edgar/data/42/000000000126000002/r.htm" });
  assert.deepEqual((await filingsOf(c, ["10-K"], 10, now, get)).filings.map((x) => x.form), ["10-K/A"], "an amended one counts");

  const text = await searchText({ words: "x", forms: [], until: "2026-12-31", limit: 5 }, reply({ hits: { total: { value: 1 }, hits: [{ _id: "0000000001-26-000002:ex99.htm", _source: { ciks: ["0000000042"], display_names: ["Lumen  (LUM)  (CIK 0000000042)"], form: "8-K", file_date: "2026-11-02", file_type: "EX-99.1", file_description: "PRESS RELEASE" } }] } }));
  assert.deepEqual(text, { total: 1, hits: [{ company: "Lumen (LUM)", form: "8-K", filed: "2026-11-02", about: "EX-99.1: PRESS RELEASE", url: "https://www.sec.gov/Archives/edgar/data/42/000000000126000002/ex99.htm" }] });
});
