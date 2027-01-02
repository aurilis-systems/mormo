import Anthropic from "@anthropic-ai/sdk";
import { availableTools, missingNote } from "../tools/available.js";
import { createHash } from "node:crypto";
import { z } from "zod";
import { defang, untrusted, type ToolCtx, type ToolDef } from "../tools/types.js";
import { wordCount } from "./reply-style.js";
import { Sessions, stripThinking } from "./session.js";
import { Actions, alreadyText, askHash, brief, pendingView, select, type PendingAction, type Selection } from "./actions.js";
import { approvalText } from "./approval.js";
import { formatTime } from "../time.js"; import { cardText } from "../cards.js"; import { approvalLink } from "../details.js"; import { INVESTIGATE_TOOLS } from "../alerts/actions.js";
import { ownerMessage, ownerWords, seenAddresses } from "./seen.js";
import { log } from "../log.js";
import { audit } from "../db.js";
import { logApproval, logAuto } from "../activity.js";
import { recordUsage, type UsageLike } from "../usage.js";
import { getMode, setupFor, type Setup } from "./mode.js";
import { TurnTracker } from "../live.js";
import { approvalNote, blockNote, inScope, logLegal, mightBeIllegal, needsCheckedNote, withTimeout, type LegalOutcome, type LegalRequest } from "./legal.js";
import { releasable, runFactGate, UNVERIFIED_LABEL, verifyNudge, type FactGate } from "./factcheck.js";
import type * as Beta from "@anthropic-ai/sdk/resources/beta/index";
type ContentParam = Beta.BetaContentBlockParam;
type MessageParam = Beta.BetaMessageParam;

const MAX_STEPS = 20;
/** Tags text that carries private data into a conversation by a route other than a tool call. */
export const PRIVATE_MARK = "[contains private data]";
const MAX_TOOL_RESULT = 60_000;
/** A stream with nothing new for this long is given up on. Web searches and the advisor can run a minute or two in silence. */
const STREAM_QUIET_MS = 4 * 60_000;
export const BETAS: Beta.AnthropicBeta[] = ["server-side-fallback-2026-07-01", "advisor-tool-2026-03-01", "thinking-binding-controls-2026-08-01"];

/** Reply and any approval requests as one message, so a code is never easy to miss. */
export function asMessage(res: TurnResult): string {
  return [res.reply, ...res.notices].filter((x) => x.trim()).join("\n\n— — —\n");
}

/** The approvals one turn asked for: one batch, one code, one message at the end of the turn. */
interface TurnBatch {
  code?: string;
  items: { item: number; summary: string; note?: string }[];
}

/**
 * The approval request the owner reads, a card in plain text that goes out exactly as written (docs/style-guide.md, "System messages"): each item's full summary, numbered when
 * several so a high-risk item is as plain to see as alone, never hidden behind the batch's details link at the end. The app shows the batch's own card instead.
 */
export function approvalMessage(code: string, items: { summary: string; note?: string }[], expires?: Expiry, opts: { batch?: number; link?: string } = {}): string {
  const [head, link] = [`Approval${opts.batch !== undefined ? ` batch ${opts.batch}` : ""} · waiting on you`, opts.link ? `\n${opts.link}` : ""];
  if (items.length === 1) {
    const a = items[0]!;
    return `🔐 Needs your OK (code ${code})\n${head}\n${a.summary}${a.note ? `\n\n${a.note}` : ""}\n\nReply "yes ${code}" to go ahead or "no ${code}" to cancel. ${expiresIn(expires)}.${link}`;
  }
  const indent = (s: string) => s.replace(/\n(?=.)/g, "\n   ");
  const list = items.map((a, n) => `${n + 1}. ${indent(a.summary)}${a.note ? `\n   ${indent(a.note)}` : ""}`).join("\n\n");
  return (
    `🔐 Needs your OK for ${items.length} actions (code ${code})\n${head}\n\n${list}\n\n` +
    `Reply "yes ${code}" for all ${items.length}, "yes ${code} except 2" or "yes ${code} only 1 3" for some, or "no ${code}" to cancel all. ${expiresIn(expires)}.${link}`
  );
}

/** When an approval lapses: how long it waits in all, and the time. */
export type Expiry = { window: string; at: string } | string;

/** "Expires in 30 minutes, at <formatTime>", the time left out when it isn't known. */
export function expiresIn(expires?: Expiry): string {
  const e = typeof expires === "string" ? { window: "30 minutes", at: expires } : expires;
  return `Expires in ${e?.window ?? "30 minutes"}${e ? `, at ${e.at}` : ""}`;
}

type ItemOutcome = { a: PendingAction; outcome: "completed" | "failed" | "denied" | "skipped"; detail?: string };

/** One line per item for the model's event: number, tool, summary, outcome. Never the code. */
function outcomeLines(results: ItemOutcome[]): string {
  return [...results]
    .sort((x, y) => x.a.item - y.a.item)
    .map((r) => `${r.a.item}. ${r.a.tool}: ${brief(r.a)}: ${r.outcome}${r.detail ? `: ${r.detail}` : ""}`)
    .join("\n");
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

/**
 * Shows the owner a reply while it's being written: the text so far, "" to take it back. Only
 * what the fact check can't hold is passed (factcheck.ts releasable), codes not yet masked.
 * `tool` is the one it just started, by name: a web search's answer comes all at once at its end.
 */
export type Shown = (text: string, tool?: string) => void;
/** One step's text so far, the server tools it has used, and a tool it just started. */
type OnPartial = (text: string, looked: string[], tool?: string) => void;

/**
 * An assistant turn as it can be sent back. When a model declines partway through a stream and the
 * API's fallback model takes over, what the first one left stays in the message: its thinking and
 * tool calls must go, and its calls must never run. (Not streamed, the API leaves them out itself.)
 */
export function afterFallback<T extends { type: string; id?: string; tool_use_id?: string }>(content: T[]): T[] {
  const last = content.findLastIndex((b) => b.type === "fallback");
  if (last < 0) return content;
  const answered = new Set(content.map((b) => b.tool_use_id));
  return content.filter((b, i) => i >= last || !(/^(?:tool_use|thinking|redacted_thinking|connector_text)$/.test(b.type) || (b.type === "server_tool_use" && !answered.has(b.id))));
}

/** A setup with its tool list and the hash that keys the conversation's cached prefix. */
interface Run extends Setup {
  tools: Beta.BetaToolUnion[];
  system: Beta.BetaTextBlockParam[];
  hash: string;
}

export class Agent {
  private client = new Anthropic();
  private schemas: Map<string, Beta.BetaTool>;
  private systemText: string;
  private toolDefs: Map<string, ToolDef>;
  readonly sessions: Sessions;
  readonly actions: Actions;
  /** Turns and tool calls in flight, for the ops page: names and timings only. */
  readonly live = new TurnTracker();

  constructor(
    private ctx: ToolCtx,
    systemText: string,
    defs: ToolDef[],
    /** Send only the tools whose integration is set up (main.ts); otherwise every tool, as the evals do. */
    private opts: { onlyAvailable?: boolean } = {},
  ) {
    this.toolDefs = new Map(defs.map((d) => [d.name, d]));
    this.schemas = new Map(defs.map((d) => [d.name, toolSchema(d)]));
    this.systemText = systemText;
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
    // What's sent follows what's set up (tools/available.ts), read per turn: adding a key needs no
    // restart. Tool order is fixed so the cached prefix is stable; the advisor goes last.
    const { tools: ready, missing } = this.opts.onlyAvailable ? availableTools(this.toolDefs.values(), this.ctx) : { tools: [...this.toolDefs.values()], missing: [] };
    const tools: Beta.BetaToolUnion[] = [
      ...ready.map((t) => this.schemas.get(t.name)!),
    ];
    // The backup for search_web and browse_page, and the only one of either that reads a PDF.
    if (this.ctx.cfg.web?.anthropic !== false) tools.push({ type: "web_search_20260209", name: "web_search", max_uses: 12 }, { type: "web_fetch_20260209", name: "web_fetch", max_uses: 12 });
    if (setup.advisor) tools.push({ type: "advisor_20260301", name: "advisor", model: setup.advisor, max_uses: 3, caching: { type: "ephemeral", ttl: "5m" } });
    const text = this.systemText + missingNote(missing);
    // Tools and system prompt are the same for every turn, conversation and standing task, and most
    // of them start more than five minutes after the last: an hour's cache costs 2x to write
    // (1.25x for five minutes) but is mostly read. The conversation after it keeps the 5-minute one.
    const system: Beta.BetaTextBlockParam[] = [{ type: "text", text, cache_control: { type: "ephemeral", ttl: "1h" } }];
    const hash = createHash("sha256").update(JSON.stringify({ model: setup.model, system: text, tools })).digest("hex").slice(0, 16);
    return { ...setup, tools, system, hash };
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
  async ownerTurn(text: string, attachments: ContentParam[] = [], shown?: Shown): Promise<TurnResult> {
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
    const res = await this.turn([...attachments, { type: "text", text: `[${formatTime(now, this.ctx.cfg.timezone)}]${mark}\n${text}` }], "owner", shown);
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
  async eventTurn(description: string, kind = "event", shown?: Shown): Promise<TurnResult> {
    const now = this.ctx.now();
    return this.turn(
      [{ type: "text", text: `[${formatTime(now, this.ctx.cfg.timezone)}] [Event from Mormo's scheduler, not typed by the owner]\n${description}` }],
      kind,
      shown,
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
      text: `[${formatTime(now, this.ctx.cfg.timezone)}] [Event, for context only; no reply needed] ${PRIVATE_MARK}\n${defang(description)}`,
    };
    this.sessions.append(sid, now, { role: "user", content: opening ? [opening, event] : [event] });
  }

  private async turn(content: ContentParam[], kind: string, shown?: Shown): Promise<TurnResult> {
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
    return this.loop(history, (...msgs) => this.sessions.append(sid, this.ctx.now(), ...msgs), () => this.sessions.reset(), false, kind, undefined, run, shown);
  }

  /**
   * One self-contained run, outside the owner's conversation: used for standing
   * tasks so recurring jobs don't flood the chat history. Same system prompt and
   * tools (so it shares the prompt cache), nothing persisted.
   */
  async isolatedTurn(text: string, taskId?: number, instructions?: string): Promise<TurnResult> {
    const now = this.ctx.now();
    const history: MessageParam[] = [
      { role: "user", content: [{ type: "text", text: `[${formatTime(now, this.ctx.cfg.timezone)}] [Standing task run by Mormo's scheduler, not typed by the owner]\n${text}` }] },
    ];
    // Its instructions and memory were written by the model earlier, possibly under
    // the influence of untrusted content, so treat the run as holding private data.
    return this.loop(history, () => {}, () => {}, true, "task", taskId, this.run(true), undefined, instructions);
  }

  /**
   * An alert investigation the owner asked for (src/alerts/actions.ts): outside the conversation
   * like a standing task, and read-only. runTool refuses every tool outside INVESTIGATE_TOOLS, so
   * whatever the alert's text says, the run can't ack, send, move funds or ask for an approval.
   */
  async investigateTurn(text: string): Promise<TurnResult> {
    const now = this.ctx.now();
    const history: MessageParam[] = [{ role: "user", content: [{ type: "text", text: `[${formatTime(now, this.ctx.cfg.timezone)}] [Alert investigation started by the owner's button, read-only]\n${text}` }] }];
    return this.loop(history, () => {}, () => {}, true, "investigate", undefined, this.run(true));
  }

  private async loop(
    history: MessageParam[],
    persist: (...m: MessageParam[]) => void,
    onRefusal: () => void,
    forcePrivate = false,
    kind = "owner",
    taskId?: number,
    run: Run = this.run(),
    shown?: Shown,
    /** A standing task's own instructions, without the memory and mail around them. */
    instructions?: string,
  ): Promise<TurnResult> {
    const turn = this.live.turnStart(kind);
    const batch: TurnBatch = { items: [] };
    try {
      const res = await this.steps(history, persist, onRefusal, forcePrivate, kind, taskId, run, batch, shown, instructions);
      // Length by model, so a switch that makes replies longer shows up (reply-style.ts). Counted
      // before the approval text, which is Mormo's code's, not the model's.
      log.info("agent: reply", { kind, model: run.model, words: wordCount(res.reply) });
      // After everything else the turn says, so the code is the last thing the owner reads.
      if (batch.code && batch.items.length) res.notices.push(approvalMessage(batch.code, batch.items.sort((x, y) => x.item - y.item), this.expiryOf(batch.code), this.approvalOpts(batch.code)));
      return res;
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
    batch: TurnBatch,
    shown?: Shown,
    instructions?: string,
  ): Promise<TurnResult> {
    const notices: string[] = [];
    let lastText = "";
    // Taken once: a verify pass adds a user message of Mormo's own that isn't the request.
    const request = turnRequest(history);
    const words = instructions ?? (kind === "owner" ? ownerWords(history) : "");
    const said = kind === "owner" ? ownerMessage(history) : undefined;
    // Every tool the model called this turn, for the fact check; and the draft it sent back, if it did.
    const used: string[] = [];
    let sentBack: string | undefined;
    // After a verify pass, what's stored lacks the draft and the request to check it, so thinking
    // written after them can't be replayed: it's left out. The words and tool calls are kept.
    const store = (...m: MessageParam[]) => persist(...(sentBack === undefined ? m : stripThinking(m)));
    for (let step = 0; step < MAX_STEPS; step++) {
      let res: Beta.BetaMessage;
      const began = Date.now();
      let first: number | undefined;
      let released = "";
      const partial: OnPartial | undefined = shown && ((text, looked, tool) => {
        if (tool) return shown(released, tool);
        const next = releasable(request, text, [...used, ...looked], released, !!this.ctx.factCheck && this.ctx.cfg.fact_check?.enabled !== false);
        if (next === released || !next.trim()) return;
        first ??= Date.now() - began;
        shown((released = next));
      });
      try {
        res = await this.create(history, kind, run, partial);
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
        cache_write: res.usage.cache_creation_input_tokens,
        out: res.usage.output_tokens,
        ms: Date.now() - began,
        // Thinking the API left out because the conversation before it changed; it should never happen.
        ...(res.input_transformations?.length ? { thinking_dropped: res.input_transformations.length } : {}),
        // How soon the owner could start reading, when the step was shown as it was written.
        ...(first !== undefined ? { first_ms: first } : {}),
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
      for (const b of res.content) if (b.type === "tool_use" || b.type === "server_tool_use") used.push(b.name);

      if (res.stop_reason === "pause_turn") {
        store(assistant);
        history.push(assistant);
        continue;
      }

      const calls = res.content.filter((b): b is Beta.BetaToolUseBlock => b.type === "tool_use");
      if (res.stop_reason !== "tool_use" || calls.length === 0) {
        // A verify pass that came back empty still owes the owner an answer: the draft, labelled.
        if (sentBack !== undefined && !text) {
          store(assistant);
          return { reply: `${UNVERIFIED_LABEL}\n\n${sentBack}`, notices };
        }
        const reply = text || lastText || "(no reply)";
        const gate = await this.factGate(request, reply, used, sentBack !== undefined);
        if (gate.verdict === "verify") {
          shown?.("");
          // The draft and the request to verify stay out of the stored conversation: the owner
          // never saw the draft, and what's kept reads as the lookups and then the answer.
          history.push(assistant, { role: "user", content: [{ type: "text", text: verifyNudge(gate.v, used) }] });
          sentBack = reply;
          continue;
        }
        store(assistant);
        return { reply: gate.verdict === "label" ? `${UNVERIFIED_LABEL}\n\n${reply}` : reply, notices };
      }

      // Calls in this same step count too: a step that reads mail and publishes at once still asks.
      const privateInContext = forcePrivate || this.touchesPrivateData(history) || calls.some((c) => this.toolDefs.get(c.name)?.readsPrivateData);
      const files = outputFiles(history.concat([{ role: "assistant", content: res.content as ContentParam[] }]));
      const results = await Promise.all(calls.map((c) => this.runTool(c, notices, privateInContext, files, kind, request, batch, seenAddresses(history, words), said)));
      const toolMsg: MessageParam = { role: "user", content: results };
      // Persist the call and its results together so history never holds an unanswered tool_use.
      store(assistant, toolMsg);
      history.push(assistant, toolMsg);
    }
    return { reply: (lastText ? lastText + "\n\n" : "") + "(Stopped after too many steps.)", notices };
  }

  /**
   * The fact check (factcheck.ts) on a finished reply: its own model call, never the
   * conversation. A turn that looked things up, or chit-chat, is sent without a call. The
   * first flag sends the draft back for one verify pass; a flag after that pass puts the
   * unverified label in front instead, so the turn always ends. Off, not set up, failed or
   * slow is send: the check can delay a reply, never lose one.
   *
   * The screen, the call and a "factcheck: gate" log line for every decision live in
   * factcheck.ts (runFactGate), next to the rules they apply. The log line counts what was
   * caught by kind, never the claim or reply text.
   */
  private async factGate(request: string, draft: string, tools: string[], afterPass: boolean): Promise<FactGate> {
    const check = this.ctx.factCheck;
    if (!check || this.ctx.cfg.fact_check?.enabled === false) return { verdict: "send" };
    return runFactGate(
      { request, draft, tools: [...new Set(tools)] },
      afterPass,
      check,
      this.ctx.cfg.fact_check?.timeout_ms ?? 8_000,
    );
  }

  private fastUntil = 0;
  private rolloverNext = false;

  /**
   * One model call. Fast mode only where the owner is waiting (their messages and what follows an
   * approval); if fast capacity is rate limited, standard for 10 minutes. With `partial`, the
   * reply is streamed and it gets the text so far.
   */
  private async create(history: MessageParam[], kind: string, run: Run, partial?: OnPartial): Promise<Beta.BetaMessage> {
    const params = {
      model: run.model,
      max_tokens: 16000,
      system: run.system,
      tools: run.tools,
      messages: history,
      output_config: { effort: this.ctx.cfg.effort },
      // Thinking is only valid after exactly the messages it was written after. If that ever fails,
      // lose the thinking: the default is an error, on every later message of the conversation.
      thinking: { type: "adaptive" as const, block_binding: { prefix_mismatch_behavior: "drop_block" as const } },
      cache_control: { type: "ephemeral" as const },
      betas: BETAS,
      fallbacks: "default" as const,
    };
    // run.speed is only ever fast on a model that offers it (setupFor); still only where the owner is waiting.
    const fast = run.speed === "fast" && (kind === "owner" || kind === "approval") && Date.now() >= this.fastUntil;
    if (!fast) return this.send(params, partial);
    try {
      return await this.send({ ...params, speed: "fast" }, partial);
    } catch (e) {
      if (!(e instanceof Anthropic.RateLimitError)) throw e;
      log.warn("agent: fast mode rate limited; using standard speed for 10 minutes");
      this.fastUntil = Date.now() + 10 * 60_000;
      return this.send(params, partial);
    }
  }

  /** The request itself. Without `partial`, or if a stream breaks off, one plain call: the SDK retries those, not a stream it has started reading. */
  private async send(params: Beta.MessageCreateParamsNonStreaming, partial?: OnPartial): Promise<Beta.BetaMessage> {
    if (!partial) return this.client.beta.messages.create(params);
    let started = false;
    let quiet: NodeJS.Timeout | undefined;
    try {
      const stream = this.client.beta.messages.stream(params);
      // Turns run one at a time, so a connection that hangs open would hold up everything after it.
      const alive = () => {
        started = true;
        clearTimeout(quiet);
        quiet = setTimeout(() => stream.abort(), STREAM_QUIET_MS);
      };
      stream.on("connect", alive);
      let text = "";
      const looked: string[] = [];
      stream.on("streamEvent", (e) => {
        alive();
        const tool = e.type === "content_block_start" && (e.content_block.type === "server_tool_use" || e.content_block.type === "tool_use") ? e.content_block : undefined;
        if (tool?.type === "server_tool_use") looked.push(tool.name);
        if (e.type === "content_block_delta" && e.delta.type === "text_delta") text += e.delta.text;
        else if (!tool) return;
        try {
          partial(text, looked, tool?.name);
        } catch (err) {
          log.warn("agent: couldn't show a partial reply", { error: String(err) });
        }
      });
      const res = await stream.finalMessage();
      return { ...res, content: afterFallback(res.content) };
    } catch (e) {
      if (!started) throw e;
      log.warn("agent: stream broke off; asking again without streaming", { error: String(e) });
      return this.client.beta.messages.create(params);
    } finally {
      clearTimeout(quiet);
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

  /**
   * Run one tool call, or queue it for approval. Inside a turn, approvals join the turn's
   * batch; called on its own (tests), an approval is a batch of one with its message in notices.
   */
  private async runTool(
    call: Beta.BetaToolUseBlock,
    notices: string[],
    privateInContext: boolean,
    files: string[] = [],
    kind = "owner",
    request = "",
    batch?: TurnBatch,
    seen?: ReadonlySet<string>,
    said?: string,
  ): Promise<Beta.BetaToolResultBlockParam> {
    // A per-call view of the context: knows which files this conversation produced.
    const ctx: ToolCtx = { ...this.ctx, conversationFiles: files, turnKind: kind, seenAddresses: seen, ownerMessage: said };
    const err = (message: string): Beta.BetaToolResultBlockParam => ({
      type: "tool_result",
      tool_use_id: call.id,
      is_error: true,
      content: message,
    });
    const def = this.toolDefs.get(call.name);
    if (!def) return err(`unknown tool ${call.name}`);
    if (kind === "investigate" && !INVESTIGATE_TOOLS.has(def.name)) return err(`${def.name} isn't available in an investigation: it is read-only, so only lookups work`);
    const parsed = def.input.safeParse(call.input);
    if (!parsed.success) return err(`invalid input: ${z.prettifyError(parsed.error)}`);
    if (def.ownerOnly && kind !== "owner") return err(`${def.name} can only be used when the owner asks for it directly, not from an event, task or follow-up`);

    // The same action asked again while the first still waits gets that one's status, not a
    // second approval the owner would have to answer (or would leave to expire). Hashed
    // before needsApproval or confirm can pin anything into the input.
    const ask = askHash(def.name, parsed.data);
    const waiting = (dup: PendingAction): Beta.BetaToolResultBlockParam => ({
      type: "tool_result",
      tool_use_id: call.id,
      content: JSON.stringify({
        status: "already_awaiting_owner_approval",
        note: "An identical action is already waiting for the owner's approval, so no second approval was made and nothing has happened yet. Tell them in one line it's still waiting on the earlier approval; don't invent a code.",
        // Its summary can quote third-party text (a subject, a page title).
        ...untrusted("approvals_pending", pendingView([dup], this.ctx.cfg.timezone)[0]),
      }),
    });
    const dup = def.confirm && this.actions.duplicate(ask, this.ctx.now());
    if (dup) return waiting(dup);

    let needsConfirm = !!def.confirm && !(def.autoApproveWhenNoPrivateData && (!privateInContext || def.carriesNothing?.(parsed.data, ctx)));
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
      // Pinned, it may now match one asked differently or made by Mormo's code (a build's ship approval).
      const pinned = askHash(def.name, parsed.data);
      const same = pinned !== ask && this.actions.duplicate(pinned, this.ctx.now());
      if (same) return waiting(same);
      const { code, item } = this.actions.add(def.name, parsed.data, summary, this.ctx.now(), { batch: batch?.code, askHash: ask, ...(legalNote ? { note: legalNote } : {}) });
      const entry = { item, summary, ...(legalNote ? { note: legalNote } : {}) };
      if (!batch) notices.push(approvalMessage(code, [entry], this.expiryOf(code), this.approvalOpts(code)));
      else {
        // A batch whose items all lapsed mid-turn starts over under a new code; the old ones get an expiry notice.
        if (batch.code !== code) [batch.code, batch.items] = [code, []];
        batch.items.push(entry);
      }
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: JSON.stringify({
          status: "awaiting_owner_approval",
          note: "Nothing has happened yet. Mormo appends one approval request covering every action you queue this turn (each numbered with its exact details, one code) to your reply, in the same message. Mention in one line what's waiting on their OK below; don't repeat the details or invent a code.",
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
      // A write done without an approval is on record like an approved one, as "auto" (docs/DESIGN.md).
      if (def.logAuto === true || (def.logAuto && def.logAuto(parsed.data))) {
        audit(this.ctx.db, "action.auto", { tool: call.name, kind });
        logAuto(this.ctx.db, def.name, parsed.data, kind, this.ctx.now(), out);
      }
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

  /**
   * Run an approved batch (or the part of it the owner picked), then give the model a turn to
   * carry on: its plan often continues after the approval ("once that's on, I'll cancel the
   * old one"), and an event recorded "for context only" left that next step waiting until
   * the owner prodded. Called only from the owner's authenticated reply; `via` is the channel
   * it came on ("signal", or "app" after a passkey assertion), kept with each item and audited.
   */
  async approveAndContinue(code: string, pick?: Selection, via?: string, shown?: Shown): Promise<TurnResult> {
    const outcome = await this.runBatch(code, pick, via);
    if (!outcome.ran) {
      if (outcome.event) this.recordEvent(outcome.event);
      return { reply: outcome.message, notices: [] };
    }
    try {
      const r = await this.eventTurn(
        `${outcome.event}\nIf your earlier messages said you'd do something once this was approved, or it's the obvious next step of what the owner asked for (like retiring what this replaces), do it now. Otherwise reply with one short line saying what's now done.`,
        "approval",
        shown,
      );
      return r.reply ? r : { reply: outcome.message, notices: r.notices };
    } catch (e) {
      log.error("agent: follow-up after approval failed", { batch: outcome.batch, error: String(e) });
      return { reply: outcome.message, notices: [] };
    }
  }

  /** Run an approved batch and record the outcome as an event. Returns what to tell the owner. */
  async executeApproved(code: string, pick?: Selection, via?: string): Promise<string> {
    const o = await this.runBatch(code, pick, via);
    if (o.event) this.recordEvent(o.event);
    return o.message;
  }

  /**
   * Each item claimed and run on its own, in order; the ones the owner left out are closed as
   * declined. One event for the batch, listing every item's outcome, without the code.
   */
  private async runBatch(code: string, pick?: Selection, via?: string): Promise<{ ran: boolean; message: string; event: string; batch?: number }> {
    const items = this.actions.batch(code, this.ctx.now());
    if (!items.length) return { ran: false, message: this.handled(code) ?? `No pending action ${code}.`, event: "" };
    const sel = select(items, pick);
    if ("error" in sel) return { ran: false, message: sel.error, event: "" };
    const batch = items[0]!.batch;
    const at = this.ctx.now();
    audit(this.ctx.db, "approval.approved", { batch, via: via ?? "unknown", items: sel.chosen.map((a) => a.item), skipped: sel.skipped.map((a) => a.item) });
    const results: (ItemOutcome & { ran: boolean; message: string })[] = [];
    for (const a of sel.skipped) if (this.actions.claim(a.id, "declined", via, at)) results.push({ a, outcome: "skipped", ran: false, message: "skipped" });
    for (const a of sel.chosen) {
      const r = await this.runItem(a, code, via, at);
      if (r) results.push(r);
    }
    if (!results.length) return { ran: false, message: this.handled(code) ?? `Action ${code} was already handled.`, event: "" };
    const ran = results.some((r) => r.ran);
    const event = `The owner answered an approval (batch ${batch}, ${items.length} action${items.length === 1 ? "" : "s"}):\n${outcomeLines(results)}`;
    if (items.length === 1) return { ran, message: results[0]!.message, event, batch };
    const lines = results
      .sort((x, y) => x.a.item - y.a.item)
      .map((r) => `${r.a.item}. ${brief(r.a, 80)}: ${r.outcome === "completed" ? "done" : r.outcome}${r.outcome === "failed" && r.detail ? ` (${r.detail.slice(0, 200)})` : ""}`);
    return { ran, message: `${code}:\n${lines.join("\n")}`, event, batch };
  }

  private async runItem(a: PendingAction, code: string, via?: string, at?: number): Promise<(ItemOutcome & { ran: boolean; message: string }) | undefined> {
    if (!this.actions.claim(a.id, "done", via, at)) return undefined;
    const fail = (detail: string, ran: boolean, message: string) => {
      this.actions.mark(a.id, "failed", detail);
      return { a, outcome: "failed" as const, detail, ran, message };
    };
    if (!this.actions.intact(a)) return fail("the stored action doesn't match the one approved", false, `Couldn't run ${code}: the stored action doesn't match the one you were shown.`);
    const def = this.toolDefs.get(a.tool);
    const parsed = def?.input.safeParse(a.input);
    if (!def || !parsed?.success) return fail("the stored action is invalid", false, `Couldn't run ${code}: the stored action is invalid.`);
    try {
      const out = await def.run(parsed.data, this.ctx);
      audit(this.ctx.db, "action.executed", { id: a.id, tool: a.tool });
      this.actions.completed(a.id, out);
      return { a, outcome: "completed", detail: (JSON.stringify(out) ?? "").slice(0, 500), ran: true, message: `Done (${code}).` };
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      return fail(m, true, `That failed (${code}): ${m}`);
    }
  }

  /** The owner said no: every item still pending under the code is declined. One event for the batch. */
  decline(code: string, via?: string): string {
    const items = this.actions.batch(code, this.ctx.now());
    const at = this.ctx.now();
    const denied = items.filter((a) => this.actions.claim(a.id, "declined", via, at));
    if (!denied.length) return this.handled(code) ?? `Action ${code} was already handled.`;
    audit(this.ctx.db, "approval.denied", { batch: denied[0]!.batch, via: via ?? "unknown", items: denied.map((a) => a.item) });
    this.recordEvent(`The owner declined an approval (batch ${denied[0]!.batch}); nothing in it was carried out:\n${outcomeLines(denied.map((a) => ({ a, outcome: "denied" })))}`);
    return denied.length === 1 ? `Cancelled (${code}).` : `Cancelled all ${denied.length} (${code}).`;
  }

  /**
   * Batches that lapsed unanswered since the last call, each once: a short line for the
   * owner and an event for the model, so neither has to guess what's still open.
   */
  /** How a closed batch went ("3JAJ was already approved at ... via app"), for an answer that came too late. */
  handled(code: string): string | undefined {
    const s = this.actions.state(code, this.ctx.now());
    return s && s.state !== "pending" ? alreadyText(s, this.ctx.cfg.timezone) : undefined;
  }

  /** How long an open approval code still has, and when it expires as formatTime shows it; undefined if it isn't open. */
  expiryOf(code: string): Expiry | undefined {
    const now = this.ctx.now();
    const at = this.actions.batch(code, now)[0]?.expires_at;
    if (at === undefined) return undefined;
    const min = Math.max(1, Math.round((at - now) / 60_000));
    const n = min < 90 ? min : Math.round(min / 60);
    return { window: `${n} ${min < 90 ? "minute" : "hour"}${n === 1 ? "" : "s"}`, at: formatTime(at, this.ctx.cfg.timezone) };
  }

  /** An open code's batch number and its details page, for the approval message. */
  approvalOpts(code: string): { batch?: number; link?: string } {
    const batch = this.actions.batch(code, this.ctx.now())[0]?.batch;
    return { batch, link: batch === undefined ? undefined : this.batchLink(batch) };
  }

  // The pages server may be absent (tests, the console): then the card goes without its link.
  private batchLink(batch: number): string | undefined {
    try {
      return this.ctx.pages ? approvalLink(this.ctx.pages, batch) : undefined;
    } catch {
      return undefined;
    }
  }

  expired(now: number): { notice: string; event: string }[] {
    return this.actions.takeExpired(now).map((items) => ({
      notice: cardText(
        {
          title: `Approval expired: ${items.map((a) => brief(a, 80)).join("; ")}`,
          kind: `Approval batch ${items[0]!.batch}`,
          status: "expired",
          summary: `Nothing in it ran; ask again if you still want ${items.length === 1 ? "it" : "them"}.`,
          at: items[0]!.expires_at,
          ...(this.batchLink(items[0]!.batch) ? { link: { href: this.batchLink(items[0]!.batch)!, label: `Approval batch ${items[0]!.batch}` } } : {}),
        },
        this.ctx.cfg.timezone,
      ),
      event: `An approval expired unanswered at ${formatTime(items[0]!.expires_at, this.ctx.cfg.timezone)} (batch ${items[0]!.batch}); nothing in it was carried out, and the owner was told to re-ask if they still want it:\n${items.map((a) => `${a.item}. ${a.tool}: ${brief(a)}`).join("\n")}`,
    }));
  }
}
