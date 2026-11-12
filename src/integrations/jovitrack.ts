import { type Config, readSecret } from "../config.js";
import { isTailnetIp } from "./chain.js";

// Client for Jovitrack's internal tool API (/api/internal/v1). Jovitrack owns
// the semantics: its SQL tool is a read-only connection limited to one SELECT,
// and its chain reads are read-only. Mormo just relays tool calls, so the schema
// guidance comes from Jovitrack itself and never drifts.

export interface JovitrackConfig {
  base_url: string;
  token_file: string;
}

export class Jovitrack {
  private token: string;
  private base: string;
  private contextCache: { at: number; text: string } | undefined;

  constructor(cfg: Config, c: JovitrackConfig) {
    this.token = readSecret(cfg, c.token_file);
    this.base = c.base_url.replace(/\/$/, "");
    const u = new URL(this.base);
    // The bearer token only ever goes over https to a tailnet address or the
    // tailnet-only skunk.pasiphae.io names (*.ts.net is excluded: Funnel makes those public).
    if (u.protocol !== "https:" && !isTailnetIp(u.hostname)) throw new Error("jovitrack.base_url must be https");
    if (!/\.skunk\.pasiphae\.io$/.test(u.hostname) && !isTailnetIp(u.hostname))
      throw new Error(`jovitrack.base_url ${u.hostname} isn't a tailnet host`);
  }

  private async call(path: string, init?: RequestInit): Promise<unknown> {
    const res = await fetch(this.base + path, {
      ...init,
      headers: { ...(init?.headers ?? {}), Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(40_000),
    });
    if (!res.ok) throw new Error(`jovitrack ${path}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }

  /** Uncached reachability check (for health monitoring). */
  async ping(): Promise<void> {
    await this.call("/api/internal/v1/tools");
  }

  /** Schema and usage guidance, cached for an hour. */
  async context(): Promise<string> {
    if (this.contextCache && Date.now() - this.contextCache.at < 3600_000) return this.contextCache.text;
    const r = (await this.call("/api/internal/v1/tools")) as { context: string; tools: { name: string; description: string }[] };
    const text = `${r.context}\n\nTool details:\n${r.tools.map((t) => `- ${t.name}: ${t.description}`).join("\n")}`;
    this.contextCache = { at: Date.now(), text };
    return text;
  }

  async run(tool: "query_db" | "get_current_price" | "get_chain_state", input: Record<string, unknown>): Promise<{ result: string; is_error: boolean }> {
    return (await this.call(`/api/internal/v1/tools/${tool}`, { method: "POST", body: JSON.stringify(input) })) as {
      result: string;
      is_error: boolean;
    };
  }
}
