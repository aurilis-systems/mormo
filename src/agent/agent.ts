import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { ToolCtx, ToolDef } from "../tools/types.js";
import { Sessions } from "./session.js";
import { Actions } from "./actions.js";
import { formatLocal } from "../time.js";
import { log } from "../log.js";
import { audit } from "../db.js";

import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
type ContentParam = Beta.BetaContentBlockParam;
type MessageParam = Beta.BetaMessageParam;

const MAX_STEPS = 20;
const MAX_TOOL_RESULT = 60_000;
const BETAS: Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];

export interface TurnResult {
  reply: string;
  /** Messages Mormo's own code sends after the reply, such as approval requests. */
  notices: string[];
}

function toolSchema(t: ToolDef): Beta.BetaTool {
  const schema = z.toJSONSchema(t.input, { target: "draft-2020-12", io: "input" }) as Record<string, unknown>;
  delete schema.$schema;
  return { name: t.name, description: t.description, input_schema: schema as Beta.BetaTool.InputSchema };
}

export class Agent {
  private client = new Anthropic();
  private tools: Beta.BetaToolUnion[];
  private toolDefs: Map<string, ToolDef>;
  readonly sessions: Sessions;
  readonly actions: Actions;
  private system: Beta.BetaTextBlockParam[];

  constructor(
    private ctx: ToolCtx,
    systemText: string,
    defs: ToolDef[],
  ) {
    this.toolDefs = new Map(defs.map((d) => [d.name, d]));
    // Tool order is fixed so the cached prefix is stable.
    this.tools = [
      ...defs.map(toolSchema),
      { type: "web_search_20260209", name: "web_search", max_uses: 12 },
      { type: "web_fetch_20260209", name: "web_fetch", max_uses: 12 },
    ];
    this.system = [{ type: "text", text: systemText }];
    const prefixHash = createHash("sha256")
      .update(JSON.stringify({ model: ctx.cfg.model, system: systemText, tools: this.tools }))
      .digest("hex")
      .slice(0, 16);
    this.sessions = new Sessions(ctx.db, {
      idleMs: ctx.cfg.session.idle_hours * 3600_000,
      maxMessages: ctx.cfg.session.max_messages,
      prefixHash,
    });
    this.actions = new Actions(ctx.db);
  }

  private openingContext(): string {
    const notes = this.ctx.db.prepare("SELECT id, text FROM notes ORDER BY id").all() as { id: number; text: string }[];
    const recap = this.sessions.recap();
    const parts = ["[New conversation. Context carried over from before:]"];
    parts.push(notes.length ? `Saved notes:\n${notes.map((n) => `- (${n.id}) ${n.text}`).join("\n")}` : "Saved notes: none yet.");
    if (recap) parts.push(`End of the previous conversation:\n${recap}`);
    return parts.join("\n\n");
  }

  /** Text from the owner. */
  async ownerTurn(text: string, attachments: ContentParam[] = []): Promise<TurnResult> {
    const now = this.ctx.now();
    // Attachments first, then the owner's words about them.
    return this.turn([...attachments, { type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}]\n${text}` }]);
  }

  /** A system event Claude should react to (brief, alert). Its reply goes to the owner. */
  async eventTurn(description: string): Promise<TurnResult> {
    const now = this.ctx.now();
    return this.turn([
      { type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Event from Mormo's scheduler, not typed by the owner]\n${description}` },
    ]);
  }

  /** Record something that happened (a reminder went out) without asking Claude to respond. */
  recordEvent(description: string): void {
    const now = this.ctx.now();
    const sid = this.sessions.live(now);
    if (sid === undefined) return; // A new session will start with a recap instead.
    const history = this.sessions.load(sid);
    if (history.length === 0) return;
    this.sessions.append(sid, now, {
      role: "user",
      content: [{ type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Event, for context only; no reply needed]\n${description}` }],
    });
  }

  private async turn(content: ContentParam[]): Promise<TurnResult> {
    const now = this.ctx.now();
    let sid = this.sessions.live(now);
    let history: MessageParam[];
    if (sid === undefined) {
      sid = this.sessions.create(now);
      history = [];
      content = [{ type: "text", text: this.openingContext() }, ...content];
    } else {
      history = this.sessions.load(sid);
    }
    const userMsg: MessageParam = { role: "user", content };
    this.sessions.append(sid, now, userMsg);
    history.push(userMsg);
    const session = sid;
    return this.loop(history, (...msgs) => this.sessions.append(session, this.ctx.now(), ...msgs), () => this.sessions.reset());
  }

  /**
   * One self-contained run, outside the owner's conversation: used for standing
   * tasks so recurring jobs don't flood the chat history. Same system prompt and
   * tools (so it shares the prompt cache), nothing persisted.
   */
  async isolatedTurn(text: string): Promise<TurnResult> {
    const now = this.ctx.now();
    const history: MessageParam[] = [
      { role: "user", content: [{ type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Standing task run by Mormo's scheduler, not typed by the owner]\n${text}` }] },
    ];
    return this.loop(history, () => {}, () => {});
  }

  private async loop(history: MessageParam[], persist: (...m: MessageParam[]) => void, onRefusal: () => void): Promise<TurnResult> {
    const notices: string[] = [];
    let lastText = "";
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.client.beta.messages.create({
        model: this.ctx.cfg.model,
        max_tokens: 16000,
        system: this.system,
        tools: this.tools,
        messages: history,
        output_config: { effort: this.ctx.cfg.effort },
        cache_control: { type: "ephemeral" },
        betas: BETAS,
        fallbacks: "default",
      });
      log.info("agent: step", {
        step,
        stop: res.stop_reason,
        in: res.usage.input_tokens,
        cache_read: res.usage.cache_read_input_tokens,
        out: res.usage.output_tokens,
      });

      const text = res.content
        .filter((b): b is Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text) lastText = text;

      if (res.stop_reason === "refusal") {
        // Don't keep a declined exchange in context; start clean next time.
        onRefusal();
        return { reply: "I can't help with that one.", notices };
      }
      if (res.stop_reason === "max_tokens") {
        // A truncated turn could hold a half-written tool call; don't persist it.
        return { reply: (text ? text + "\n\n" : "") + "(I ran out of room on that one. Ask me to continue or narrow it down.)", notices };
      }

      const assistant: MessageParam = { role: "assistant", content: res.content as ContentParam[] };

      if (res.stop_reason === "pause_turn") {
        persist(assistant);
        history.push(assistant);
        continue;
      }

      const calls = res.content.filter((b): b is Beta.BetaToolUseBlock => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || calls.length === 0) {
        persist(assistant);
        return { reply: text || lastText || "(no reply)", notices };
      }

      const results = await Promise.all(calls.map((c) => this.runTool(c, notices)));
      const toolMsg: MessageParam = { role: "user", content: results };
      // Persist the call and its results together so history never holds an unanswered tool_use.
      persist(assistant, toolMsg);
      history.push(assistant, toolMsg);
    }
    return { reply: (lastText ? lastText + "\n\n" : "") + "(Stopped after too many steps.)", notices };
  }

  private async runTool(call: Beta.BetaToolUseBlock, notices: string[]): Promise<Beta.BetaToolResultBlockParam> {
    const err = (message: string): Beta.BetaToolResultBlockParam => ({
      type: "tool_result",
      tool_use_id: call.id,
      is_error: true,
      content: message,
    });
    const def = this.toolDefs.get(call.name);
    if (!def) return err(`unknown tool ${call.name}`);
    const parsed = def.input.safeParse(call.input);
    if (!parsed.success) return err(`invalid input: ${z.prettifyError(parsed.error)}`);

    if (def.confirm) {
      let summary: string;
      try {
        summary = def.confirm(parsed.data, this.ctx);
      } catch (e) {
        return err(String(e));
      }
      const code = this.actions.create(def.name, parsed.data, summary, this.ctx.now());
      notices.push(`Approve this?\n\n${summary}\n\nReply "yes ${code}" to go ahead or "no ${code}" to cancel. Expires in 30 minutes.`);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify({
          status: "awaiting_owner_approval",
          note: "Mormo has sent the owner the exact action and an approval code. Nothing has happened yet. Tell the owner in one line what is waiting for their approval.",
        }),
      };
    }

    try {
      const started = Date.now();
      const out = await def.run(parsed.data, this.ctx);
      log.info("tool: ok", { tool: call.name, ms: Date.now() - started });
      if (out && typeof out === "object" && "__blocks" in out) {
        return { type: "tool_result", tool_use_id: call.id, content: (out as { __blocks: Beta.BetaToolResultBlockParam["content"] }).__blocks };
      }
      let s = typeof out === "string" ? out : JSON.stringify(out);
      if (s.length > MAX_TOOL_RESULT) s = s.slice(0, MAX_TOOL_RESULT) + "\n[result truncated]";
      return { type: "tool_result", tool_use_id: call.id, content: s };
    } catch (e) {
      log.warn("tool: failed", { tool: call.name, error: String(e) });
      return err(e instanceof Error ? e.message : String(e));
    }
  }

  /** Run an approved action. Called only from the owner's authenticated reply. */
  async executeApproved(code: string): Promise<string> {
    const a = this.actions.pending(this.ctx.now()).find((p) => p.code === code);
    if (!a) return `No pending action ${code}.`;
    if (!this.actions.claim(code, "done")) return `Action ${code} was already handled.`;
    const def = this.toolDefs.get(a.tool);
    const parsed = def?.input.safeParse(a.input);
    if (!def || !parsed?.success) {
      this.actions.mark(code, "failed");
      return `Couldn't run ${code}: the stored action is invalid.`;
    }
    try {
      const out = await def.run(parsed.data, this.ctx);
      audit(this.ctx.db, "action.executed", { code, tool: a.tool });
      this.recordEvent(`The owner approved action ${code} (${a.tool}) and it completed: ${JSON.stringify(out).slice(0, 500)}`);
      return `Done (${code}).`;
    } catch (e) {
      this.actions.mark(code, "failed");
      this.recordEvent(`The owner approved action ${code} (${a.tool}) but it failed: ${String(e)}`);
      return `That failed (${code}): ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  decline(code: string): string {
    if (!this.actions.claim(code, "declined")) return `Action ${code} was already handled.`;
    this.recordEvent(`The owner declined action ${code}; it was not carried out.`);
    return `Cancelled (${code}).`;
  }
}
