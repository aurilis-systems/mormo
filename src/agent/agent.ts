import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { defang, type ToolCtx, type ToolDef } from "../tools/types.js";
import { Sessions } from "./session.js";
import { Actions } from "./actions.js";
import { formatLocal } from "../time.js";
import { log } from "../log.js";
import { audit } from "../db.js";

import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
type ContentParam = Beta.BetaContentBlockParam;
type MessageParam = Beta.BetaMessageParam;

const MAX_STEPS = 20;
/** Tags text that carries private data into a conversation by a route other than a tool call. */
export const PRIVATE_MARK = "[contains private data]";
const MAX_TOOL_RESULT = 60_000;
const BETAS: Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01"];

/** Reply and any approval requests as one message, so a code is never easy to miss. */
export function asMessage(res: TurnResult): string {
  return [res.reply, ...res.notices].filter((x) => x.trim()).join("\n\n— — —\n");
}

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

  private openingContext(sid: number): string {
    const notes = this.ctx.db.prepare("SELECT id, text FROM notes ORDER BY id").all() as { id: number; text: string }[];
    const transcript = this.sessions.transcript(sid);
    const parts = ["[New conversation. Context carried over from before:]"];
    parts.push(notes.length ? `Saved notes:\n${notes.map((n) => `- (${n.id}) ${n.text}`).join("\n")}` : "Saved notes: none yet.");
    if (transcript) {
      // Judge privacy on the whole previous conversation, not just the carried tail.
      const prev = this.sessions.previousId(sid);
      const priv = prev !== undefined && this.touchesPrivateData(this.sessions.load(prev));
      parts.push(`The previous conversation (most recent part), for continuity${priv ? ` ${PRIVATE_MARK}` : ""}:\n${transcript}`);
    }
    return parts.join("\n\n");
  }

  /** The conversation to use now; a brand-new one gets the opening context first. */
  private session(now: number): { sid: number; history: MessageParam[]; opening?: ContentParam } {
    const r = this.sessions.resume(now);
    return r.isNew ? { sid: r.sid, history: r.history, opening: { type: "text", text: this.openingContext(r.sid) } } : r;
  }

  /** Text from the owner. */
  async ownerTurn(text: string, attachments: ContentParam[] = []): Promise<TurnResult> {
    const now = this.ctx.now();
    // Attachments first, then the owner's words about them. Files the owner sends
    // (IDs, statements, photos) count as private.
    const mark = attachments.length ? ` ${PRIVATE_MARK}` : "";
    return this.turn([...attachments, { type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}]${mark}\n${text}` }]);
  }

  /** A system event Claude should react to (brief, alert). Its reply goes to the owner. */
  async eventTurn(description: string): Promise<TurnResult> {
    const now = this.ctx.now();
    return this.turn([
      { type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Event from Mormo's scheduler, not typed by the owner]\n${description}` },
    ]);
  }

  /**
   * Record something Mormo did on its own (a reminder or alert it texted) so the
   * conversation knows about it if the owner replies "what was that?".
   */
  recordEvent(description: string): void {
    const now = this.ctx.now();
    const { sid, opening } = this.session(now);
    // Events replay text Mormo or the model produced earlier (reminder text, task
    // results, alert summaries), so they count as private and their links are inert.
    const event: ContentParam = {
      type: "text",
      text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Event, for context only; no reply needed] ${PRIVATE_MARK}\n${defang(description)}`,
    };
    this.sessions.append(sid, now, { role: "user", content: opening ? [opening, event] : [event] });
  }

  private async turn(content: ContentParam[]): Promise<TurnResult> {
    const now = this.ctx.now();
    const { sid, history, opening } = this.session(now);
    const userMsg: MessageParam = { role: "user", content: opening ? [opening, ...content] : content };
    this.sessions.append(sid, now, userMsg);
    history.push(userMsg);
    return this.loop(history, (...msgs) => this.sessions.append(sid, this.ctx.now(), ...msgs), () => this.sessions.reset());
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
    // Its instructions and memory were written by the model earlier, possibly under
    // the influence of untrusted content, so treat the run as holding private data.
    return this.loop(history, () => {}, () => {}, true);
  }

  private async loop(history: MessageParam[], persist: (...m: MessageParam[]) => void, onRefusal: () => void, forcePrivate = false): Promise<TurnResult> {
    const notices: string[] = [];
    let lastText = "";
    for (let step = 0; step < MAX_STEPS; step++) {
      const res = await this.create(history);
      log.info("agent: step", {
        step,
        speed: res.usage.speed ?? "standard",
        stop: res.stop_reason,
        in: res.usage.input_tokens,
        cache_read: res.usage.cache_read_input_tokens,
        out: res.usage.output_tokens,
      });

      // Cited answers arrive as several text blocks that together form one passage
      // (each cited span is its own block), so they're joined as written, not by newlines.
      const text = res.content
        .filter((b): b is Beta.BetaTextBlock => b.type === "text")
        .map((b) => b.text)
        .join("")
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

      // Calls in this same step count too: a step that reads mail and publishes at once still asks.
      const privateInContext = forcePrivate || this.touchesPrivateData(history) || calls.some((c) => this.toolDefs.get(c.name)?.readsPrivateData);
      const results = await Promise.all(calls.map((c) => this.runTool(c, notices, privateInContext)));
      const toolMsg: MessageParam = { role: "user", content: results };
      // Persist the call and its results together so history never holds an unanswered tool_use.
      persist(assistant, toolMsg);
      history.push(assistant, toolMsg);
    }
    return { reply: (lastText ? lastText + "\n\n" : "") + "(Stopped after too many steps.)", notices };
  }

  private fastUntil = 0;

  /** One model call. Fast mode when configured; if fast capacity is rate limited, standard for 10 minutes. */
  private async create(history: MessageParam[]): Promise<Beta.BetaMessage> {
    const params = {
      model: this.ctx.cfg.model,
      max_tokens: 16000,
      system: this.system,
      tools: this.tools,
      messages: history,
      output_config: { effort: this.ctx.cfg.effort },
      cache_control: { type: "ephemeral" as const },
      betas: BETAS,
      fallbacks: "default" as const,
    };
    const fast = this.ctx.cfg.speed === "fast" && Date.now() >= this.fastUntil;
    if (!fast) return this.client.beta.messages.create(params);
    try {
      return await this.client.beta.messages.create({ ...params, speed: "fast" });
    } catch (e) {
      if (!(e instanceof Anthropic.RateLimitError)) throw e;
      log.warn("agent: fast mode rate limited; using standard speed for 10 minutes");
      this.fastUntil = Date.now() + 10 * 60_000;
      return this.client.beta.messages.create(params);
    }
  }

  /**
   * Is private data in this conversation? True if a private-data tool was called,
   * or text was marked private when it entered (mail alerts, task results, a
   * carried-over transcript that had any).
   */
  private touchesPrivateData(history: MessageParam[]): boolean {
    for (const m of history) {
      if (typeof m.content === "string") {
        if (m.content.includes(PRIVATE_MARK)) return true;
        continue;
      }
      for (const b of m.content ?? []) {
        if (b.type === "tool_use" && this.toolDefs.get(b.name)?.readsPrivateData) return true;
        if (b.type === "text" && b.text.includes(PRIVATE_MARK)) return true;
      }
    }
    return false;
  }

  private async runTool(call: Beta.BetaToolUseBlock, notices: string[], privateInContext: boolean): Promise<Beta.BetaToolResultBlockParam> {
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

    let needsConfirm = !!def.confirm && !(def.autoApproveWhenNoPrivateData && !privateInContext);
    if (def.confirm && def.needsApproval) {
      try {
        needsConfirm = await def.needsApproval(parsed.data, this.ctx);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }
    if (def.confirm && needsConfirm) {
      let summary: string;
      try {
        summary = def.confirm(parsed.data, this.ctx);
      } catch (e) {
        return err(String(e));
      }
      const code = this.actions.create(def.name, parsed.data, summary, this.ctx.now());
      notices.push(`🔐 Needs your OK (code ${code})\n${summary}\n\nReply "yes ${code}" to go ahead or "no ${code}" to cancel. Expires in 30 minutes.`);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify({
          status: "awaiting_owner_approval",
          note: "Nothing has happened yet. Mormo appends an approval request (with the exact action and a code) to your reply, in the same message. Mention in one line that it's waiting on their OK below; don't repeat the details or invent a code.",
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
