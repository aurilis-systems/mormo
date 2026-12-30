import type { ToolCtx, ToolDef } from "./types.js";

// Integrations are optional: which ones an install has is its own config and key files. A tool
// whose integration isn't set up is left out of what the model is sent (its definition would cost
// tokens on every call and invite calls that can only fail), and the model is told which
// integrations are missing, so it can say so when asked. The tool still exists for everything
// else: an approval already waiting on it runs, and calling it gives its own error.

export interface Integration {
  /** As the owner would call it: "hotel booking". */
  name: string;
  ready: (ctx: ToolCtx) => boolean;
}

const needs = new WeakMap<ToolDef, Integration>();

/** Mark tools as needing an integration; returns them for the list. */
export function withIntegration(name: string, ready: Integration["ready"], tools: ToolDef[]): ToolDef[] {
  const i: Integration = { name, ready };
  for (const t of tools) needs.set(t, i);
  return tools;
}

/** The tools this install can run now, in list order, and the integrations the others are missing. */
export function availableTools(defs: Iterable<ToolDef>, ctx: ToolCtx): { tools: ToolDef[]; missing: string[] } {
  const ready = new Map<Integration, boolean>();
  const missing = new Set<string>();
  const tools: ToolDef[] = [];
  for (const t of defs) {
    const i = needs.get(t);
    if (i && !ready.has(i)) ready.set(i, i.ready(ctx));
    if (!i || ready.get(i)) tools.push(t);
    else missing.add(i.name);
  }
  return { tools, missing: [...missing] };
}

/** The system prompt's line about them, or nothing when every integration is set up. */
export function missingNote(missing: string[]): string {
  return missing.length
    ? `\n\n## Not set up on this install\nThese integrations exist in Mormo but aren't configured here, so you don't have their tools, whatever is said about them above: ${missing.join(", ")}. If the owner asks for one, say it isn't set up (docs/setup.md and config.example.toml cover how); don't offer them otherwise.`
    : "";
}
