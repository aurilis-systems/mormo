import Anthropic from "@anthropic-ai/sdk";
import { createHash } from "node:crypto";
import { z } from "zod";
import { defang, type ToolCtx, type ToolDef } from "../tools/types.js";
import { Sessions } from "./session.js";
import { Actions } from "./actions.js";
import { approvalText } from "./approval.js";
import { formatLocal } from "../time.js";
import { log } from "../log.js";
import { audit } from "../db.js";
import { recordUsage, type UsageLike } from "../usage.js";
import { getMode, setupFor, type Setup } from "./mode.js";
import { TurnTracker } from "../live.js";
import { approvalNote, blockNote, inScope, logLegal, mightBeIllegal, needsCheckedNote, withTimeout, type LegalOutcome, type LegalRequest } from "./legal.js";

import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
type ContentParam = Beta.BetaContentBlockParam;
type MessageParam = Beta.BetaMessageParam;

const MAX_STEPS = 20;
/** Tags text that carries private data into a conversation by a route other than a tool call. */
export const PRIVATE_MARK = "[contains private data]";
const MAX_TOOL_RESULT = 60_000;
const BETAS: Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01", "advisor-tool-2026-03-01"];

/** Reply and any approval requests as one message, so a code is never easy to miss. */
export function asMessage(res: TurnResult): string {
  return [res.reply, ...res.notices].filter((x) => x.trim()).join("\n\n— — —\n");
}

/** file_ids of everything code execution has output in this conversation, oldest first. */
export function outputFiles(history: MessageParam[]): string[] {
  const ids: string[] = [];
  for (const m of history) {
    if (typeof m.content === "string") continue;
    for (const b of (m.content ?? []) as { type: string; content?: { content?: { file_id?: string }[] } }[]) {
      if (!/code_execution_tool_result$/.test(b.type)) continue;
      for (const f of b.content?.content ?? []) if (f.file_id && !ids.includes(f.file_id)) ids.push(f.file_id);
    }
  }
  return ids;
}

/**
 * What started the current turn, for the legal check: the newest user text (the owner's
 * message, or the event or task), without a new conversation's carried-over context.
 */
export function turnRequest(history: MessageParam[]): string {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i]!;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    const texts = m.content
      .filter((b): b is Beta.BetaTextBlockParam => b.type === "text")
      .map((b) => b.text)
      .filter((t) => !t.startsWith("[New conversation."));
    if (texts.length) return texts.join("\n");
  }
  return "";
}

/** Past this much context, the next message starts a fresh conversation (with a transcript). */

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

/** A setup with its tool list and the hash that keys the conversation's cached prefix. */
interface Run extends Setup {
  tools: Beta.BetaToolUnion[];
  hash: string;
}

export class Agent {
  private client = new Anthropic();
  private tools: Beta.BetaToolUnion[];
  private systemText: string;
  private toolDefs: Map<string, ToolDef>;
  readonly sessions: Sessions;
  readonly actions: Actions;
  /** Turns and tool calls in flight, for the ops page: names and timings only. */
  readonly live = new TurnTracker();
  private system: Beta.BetaTextBlockParam[];

  constructor(
    private ctx: ToolCtx,
    systemText: string,
    defs: ToolDef[],
  ) {
    this.toolDefs = new Map(defs.map((d) => [d.name, d]));
    // Tool order is fixed so the cached prefix is stable. The advisor, when there is one, goes last.
    this.tools = [
      ...defs.map(toolSchema),
      { type: "web_search_20260209", name: "web_search", max_uses: 12 },
      { type: "web_fetch_20260209", name: "web_fetch", max_uses: 12 },
    ];
    this.systemText = systemText;
    this.system = [{ type: "text", text: systemText }];
    this.sessions = new Sessions(ctx.db, {
      idleMs: ctx.cfg.session.idle_hours * 3600_000,
      maxMessages: ctx.cfg.session.max_messages,
      prefixHash: this.run().hash,
    });
    this.actions = new Actions(ctx.db);
  }

  /**
   * The setup a turn runs with: the owner's chosen mode for the main conversation, always
   * standard for standing tasks. Chosen once per turn, so a mode change applies from the next one.
   */
  private run(isolated = false): Run {
    const setup = setupFor(this.ctx.cfg, isolated ? "standard" : getMode(this.ctx.db, this.ctx.now()).mode);
    const tools: Beta.BetaToolUnion[] = setup.advisor
      ? [...this.tools, { type: "advisor_20260301", name: "advisor", model: setup.advisor, max_uses: 3, caching: { type: "ephemeral", ttl: "5m" } }]
      : this.tools;
    const hash = createHash("sha256").update(JSON.stringify({ model: setup.model, system: this.systemText, tools })).digest("hex").slice(0, 16);
    return { ...setup, tools, hash };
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
  private session(now: number, run = this.run()): { sid: number; history: MessageParam[]; opening?: ContentParam } {
    // A different model or tool list (a mode change, a deploy) carries the conversation into a new session.
    this.sessions.setPrefix(run.hash);
    const r = this.sessions.resume(now);
    return r.isNew ? { sid: r.sid, history: r.history, opening: { type: "text", text: this.openingContext(r.sid) } } : r;
  }

  /** Text from the owner. */
  async ownerTurn(text: string, attachments: ContentParam[] = []): Promise<TurnResult> {
    const now = this.ctx.now();
    // Attachments first, then the owner's words about them. Files the owner sends
    // (IDs, statements, photos) count as private.
    const mark = attachments.length ? ` ${PRIVATE_MARK}` : "";
    // A message that clearly might ask for something illegal is checked once before the agent
    // sees it. The keyword screen keeps ordinary messages from paying for a model call.
    const pre = mightBeIllegal(text) ? await this.legal({ request: text, kind: "owner" }) : undefined;
    if (pre?.verdict === "block") {
      // The model never sees the request, so it can't start on it; the event lets it explain later.
      this.recordEvent(`Mormo's legal check refused the owner's last message before you saw it (${pre.reason}). Don't do it another way.`);
      return { reply: blockNote(pre), notices: [] };
    }
    const res = await this.turn([...attachments, { type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}]${mark}\n${text}` }], "owner");
    const note = pre?.verdict === "warn" ? approvalNote(pre) : undefined;
    return note ? { ...res, notices: [note, ...res.notices] } : res;
  }

  /**
   * The legal pre-filter (legal.ts): its own model call, never the conversation. Off, or not
   * set up, is allow. A failed or slow check is logged and comes back "unchecked"; the caller
   * decides whether that's silent or a note.
   */
  private async legal(r: LegalRequest): Promise<LegalOutcome> {
    const check = this.ctx.legalCheck;
    if (!check || this.ctx.cfg.legal_check?.enabled === false) return { verdict: "allow", reason: "" };
    const tool = r.tool ?? "owner_message";
    const record = (verdict: string, reason: string) => {
      try {
        logLegal(this.ctx.db, this.ctx.now(), tool, verdict, reason);
      } catch (e) {
        log.warn("legal: couldn't record a result", { tool, error: String(e) });
      }
    };
    try {
      const v = await withTimeout(check(r), this.ctx.cfg.legal_check?.timeout_ms ?? 15_000);
      if (v.verdict !== "allow") {
        log.info("legal: check flagged", { tool, status: v.verdict });
        record(v.verdict, v.reason);
      }
      return v;
    } catch (e) {
      log.warn("legal: check failed", { tool, error: String(e) });
      record("error", e instanceof Error ? e.message : String(e));
      return { verdict: "unchecked", reason: "" };
    }
  }

  /** A system event Claude should react to (brief, alert). Its reply goes to the owner. */
  async eventTurn(description: string, kind = "event"): Promise<TurnResult> {
    const now = this.ctx.now();
    return this.turn(
      [{ type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Event from Mormo's scheduler, not typed by the owner]\n${description}` }],
      kind,
    );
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

  private async turn(content: ContentParam[], kind: string): Promise<TurnResult> {
    const now = this.ctx.now();
    if (this.rolloverNext) {
      // The conversation got huge (big tool outputs): start fresh, carrying a transcript.
      this.rolloverNext = false;
      this.sessions.reset();
      log.info("agent: context over limit, starting a fresh conversation");
    }
    const run = this.run();
    const { sid, history, opening } = this.session(now, run);
    const userMsg: MessageParam = { role: "user", content: opening ? [opening, ...content] : content };
    this.sessions.append(sid, now, userMsg);
    history.push(userMsg);
    return this.loop(history, (...msgs) => this.sessions.append(sid, this.ctx.now(), ...msgs), () => this.sessions.reset(), false, kind, undefined, run);
  }

  /**
   * One self-contained run, outside the owner's conversation: used for standing
   * tasks so recurring jobs don't flood the chat history. Same system prompt and
   * tools (so it shares the prompt cache), nothing persisted.
   */
  async isolatedTurn(text: string, taskId?: number): Promise<TurnResult> {
    const now = this.ctx.now();
    const history: MessageParam[] = [
      { role: "user", content: [{ type: "text", text: `[${formatLocal(now, this.ctx.cfg.timezone)}] [Standing task run by Mormo's scheduler, not typed by the owner]\n${text}` }] },
    ];
    // Its instructions and memory were written by the model earlier, possibly under
    // the influence of untrusted content, so treat the run as holding private data.
    return this.loop(history, () => {}, () => {}, true, "task", taskId, this.run(true));
  }

  private async loop(
    history: MessageParam[],
    persist: (...m: MessageParam[]) => void,
    onRefusal: () => void,
    forcePrivate = false,
    kind = "owner",
    taskId?: number,
    run: Run = this.run(),
  ): Promise<TurnResult> {
    const turn = this.live.turnStart(kind);
    try {
      return await this.steps(history, persist, onRefusal, forcePrivate, kind, taskId, run);
    } finally {
      this.live.turnEnd(turn);
    }
  }

  private async steps(
    history: MessageParam[],
    persist: (...m: MessageParam[]) => void,
    onRefusal: () => void,
    forcePrivate: boolean,
    kind: string,
    taskId: number | undefined,
    run: Run,
  ): Promise<TurnResult> {
    const notices: string[] = [];
    let lastText = "";
    for (let step = 0; step < MAX_STEPS; step++) {
      let res: Beta.BetaMessage;
      try {
        res = await this.create(history, kind, run);
      } catch (e) {
        if (e instanceof Anthropic.BadRequestError && /too long|context|max.*tokens/i.test(e.message)) {
          // The history no longer fits: start fresh next time instead of failing every turn.
          onRefusal();
          return { reply: "That conversation got too long for me to continue. I've started a fresh one (with a summary carried over); please send that again.", notices };
        }
        throw e;
      }
      recordUsage(this.ctx.db, kind, res.model ?? run.model, res.usage as UsageLike, taskId ?? null);
      // Advisor consultations are their own sub-inferences, billed at the advisor model's rates.
      for (const it of res.usage.iterations ?? []) {
        if (it.type === "advisor_message") recordUsage(this.ctx.db, "advisor", it.model, it as UsageLike, taskId ?? null);
      }
      const contextTokens = (res.usage.input_tokens ?? 0) + (res.usage.cache_read_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
      if (contextTokens > this.ctx.cfg.session.rollover_tokens) this.rolloverNext = true;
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
      const files = outputFiles(history.concat([{ role: "assistant", content: res.content as ContentParam[] }]));
      const request = turnRequest(history);
      const results = await Promise.all(calls.map((c) => this.runTool(c, notices, privateInContext, files, kind, request)));
      const toolMsg: MessageParam = { role: "user", content: results };
      // Persist the call and its results together so history never holds an unanswered tool_use.
      persist(assistant, toolMsg);
      history.push(assistant, toolMsg);
    }
    return { reply: (lastText ? lastText + "\n\n" : "") + "(Stopped after too many steps.)", notices };
  }

  private fastUntil = 0;
  private rolloverNext = false;

  /** One model call. Fast mode when configured; if fast capacity is rate limited, standard for 10 minutes. */
  /** Fast mode only where the owner is waiting: their messages and what follows an approval. */
  private async create(history: MessageParam[], kind: string, run: Run): Promise<Beta.BetaMessage> {
    const params = {
      model: run.model,
      max_tokens: 16000,
      system: this.system,
      tools: run.tools,
      messages: history,
      output_config: { effort: this.ctx.cfg.effort },
      cache_control: { type: "ephemeral" as const },
      betas: BETAS,
      fallbacks: "default" as const,
    };
    // run.speed is only ever fast on an Opus model (setupFor); still only where the owner is waiting.
    const fast = run.speed === "fast" && (kind === "owner" || kind === "approval") && Date.now() >= this.fastUntil;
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

  private async runTool(call: Beta.BetaToolUseBlock, notices: string[], privateInContext: boolean, files: string[] = [], kind = "owner", request = ""): Promise<Beta.BetaToolResultBlockParam> {
    // A per-call view of the context: knows which files this conversation produced.
    const ctx: ToolCtx = { ...this.ctx, conversationFiles: files, turnKind: kind };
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
    if (def.ownerOnly && kind !== "owner") return err(`${def.name} can only be used when the owner asks for it directly, not from an event, task or follow-up`);

    let needsConfirm = !!def.confirm && !(def.autoApproveWhenNoPrivateData && !privateInContext);
    if (def.confirm && def.needsApproval) {
      try {
        needsConfirm = await def.needsApproval(parsed.data, ctx);
      } catch (e) {
        return err(e instanceof Error ? e.message : String(e));
      }
    }

    // The legal pre-filter, after needsApproval has pinned what will run and before anything
    // runs or asks. It can only refuse or add a note; approval itself is unchanged.
    let legalNote: string | undefined;
    if (inScope(this.ctx.cfg, def.name, parsed.data)) {
      const o = await this.legal({ tool: def.name, input: parsed.data, request, kind });
      if (o.verdict === "block") {
        notices.push(blockNote(o));
        return err(
          `Not done: Mormo's legal check refused this (${o.reason}). The owner has been told why in a separate line. Don't retry it, rephrase it, split it up or reach the same result with another tool; say in one line that you won't do it.`,
        );
      }
      // A check that couldn't answer stays silent, except for money and public actions.
      if (o.verdict === "warn" || (o.verdict === "unchecked" && needsCheckedNote(def.name, parsed.data))) legalNote = approvalNote(o);
      // The note reaches the owner in the approval, so an action that would have run unasked now asks.
      if (legalNote && def.confirm) needsConfirm = true;
    }

    if (def.confirm && needsConfirm) {
      let summary: string;
      try {
        summary = (parsed.data as { __summary?: string }).__summary || def.confirm(parsed.data, ctx);
      } catch (e) {
        return err(String(e));
      }
      // After confirm, which may pin details into the input: the hash covers what's stored and runs.
      summary = approvalText(def.name, parsed.data, summary);
      const code = this.actions.create(def.name, parsed.data, summary, this.ctx.now());
      notices.push(`🔐 Needs your OK (code ${code})\n${summary}${legalNote ? `\n\n${legalNote}` : ""}\n\nReply "yes ${code}" to go ahead or "no ${code}" to cancel. Expires in 30 minutes.`);
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify({
          status: "awaiting_owner_approval",
          note: "Nothing has happened yet. Mormo appends an approval request (with the exact action and a code) to your reply, in the same message. Mention in one line that it's waiting on their OK below; don't repeat the details or invent a code.",
        }),
      };
    }

    // Tools without an approval (a draft) still show the owner the note.
    if (legalNote) notices.push(legalNote);
    const live = this.live.toolStart(call.name);
    try {
      const started = Date.now();
      const out = await def.run(parsed.data, ctx);
      this.live.toolEnd(live, true);
      log.info("tool: ok", { tool: call.name, ms: Date.now() - started });
      if (out && typeof out === "object" && "__blocks" in out) {
        return { type: "tool_result", tool_use_id: call.id, content: (out as { __blocks: Beta.BetaToolResultBlockParam["content"] }).__blocks };
      }
      let s = typeof out === "string" ? out : JSON.stringify(out);
      if (s.length > MAX_TOOL_RESULT) s = s.slice(0, MAX_TOOL_RESULT) + "\n[result truncated]";
      return { type: "tool_result", tool_use_id: call.id, content: s };
    } catch (e) {
      this.live.toolEnd(live, false);
      log.warn("tool: failed", { tool: call.name, error: String(e) });
      return err(e instanceof Error ? e.message : String(e));
    }
  }

  /** Run an approved action. Called only from the owner's authenticated reply. */
  /**
   * Run an approved action, then give the model a turn to carry on: its plan often
   * continues after the approval ("once that's on, I'll cancel the old one"), and an event
   * recorded "for context only" left that next step waiting until the owner prodded.
   */
  async approveAndContinue(code: string): Promise<TurnResult> {
    const outcome = await this.executeApproved(code, false);
    if (!outcome.ran) return { reply: outcome.message, notices: [] };
    try {
      const r = await this.eventTurn(
        `${outcome.event}\nIf your earlier messages said you'd do something once this was approved, or it's the obvious next step of what the owner asked for (like retiring what this replaces), do it now. Otherwise reply with one short line saying what's now done.`,
        "approval",
      );
      return r.reply ? r : { reply: outcome.message, notices: r.notices };
    } catch (e) {
      log.error("agent: follow-up after approval failed", { code, error: String(e) });
      return { reply: outcome.message, notices: [] };
    }
  }

  async executeApproved(code: string): Promise<string>;
  async executeApproved(code: string, record: false): Promise<{ ran: boolean; message: string; event: string }>;
  async executeApproved(code: string, record = true): Promise<string | { ran: boolean; message: string; event: string }> {
    const done = (ran: boolean, message: string, event = "") => {
      if (record && event) this.recordEvent(event);
      return record ? message : { ran, message, event };
    };
    const a = this.actions.pending(this.ctx.now()).find((p) => p.code === code);
    if (!a) return done(false, `No pending action ${code}.`);
    if (!this.actions.claim(code, "done")) return done(false, `Action ${code} was already handled.`);
    if (!this.actions.intact(a)) {
      this.actions.mark(code, "failed", "the stored action doesn't match the one approved");
      return done(false, `Couldn't run ${code}: the stored action doesn't match the one you were shown.`);
    }
    const def = this.toolDefs.get(a.tool);
    const parsed = def?.input.safeParse(a.input);
    if (!def || !parsed?.success) {
      this.actions.mark(code, "failed", "the stored action is invalid");
      return done(false, `Couldn't run ${code}: the stored action is invalid.`);
    }
    try {
      const out = await def.run(parsed.data, this.ctx);
      audit(this.ctx.db, "action.executed", { code, tool: a.tool });
      this.actions.completed(code, out);
      return done(true, `Done (${code}).`, `The owner approved action ${code} (${a.tool}) and it completed: ${JSON.stringify(out).slice(0, 500)}`);
    } catch (e) {
      this.actions.mark(code, "failed", e instanceof Error ? e.message : String(e));
      return done(true, `That failed (${code}): ${e instanceof Error ? e.message : String(e)}`, `The owner approved action ${code} (${a.tool}) but it failed: ${String(e)}`);
    }
  }

  decline(code: string): string {
    if (!this.actions.claim(code, "declined")) return `Action ${code} was already handled.`;
    this.recordEvent(`The owner declined action ${code}; it was not carried out.`);
    return `Cancelled (${code}).`;
  }
}
