import { test } from "node:test";
import assert from "node:assert/strict";
import type { Config } from "../src/config.js";
import { systemPrompt } from "../src/agent/prompt.js";
import { REPLY_RULES, wordCount } from "../src/agent/reply-style.js";

test("the reply rules close the system prompt, once", () => {
  const p = systemPrompt({ timezone: "America/New_York", owner_context: "Likes trains." } as unknown as Config, [], []);
  assert.ok(p.endsWith(REPLY_RULES), "last, after the owner's context, so a long prompt doesn't bury them");
  assert.equal(p.split("## Reply length").length, 2);
});

test("the reply rules name no model or vendor, so they move to another one unchanged", () => {
  assert.doesNotMatch(REPLY_RULES, /claude|anthropic|opus|sonnet|haiku|gpt|openai|gemini|google|llama|qwen|effort|token/i);
});

test("the example replies keep to the sizes the rules give", () => {
  const replies = [...REPLY_RULES.matchAll(/^Mormo: (.*)$/gm)].map((m) => m[1]!);
  assert.ok(replies.length >= 4);
  for (const r of replies) assert.ok(wordCount(r) <= 25, r);
});

test("wordCount counts what a reader reads", () => {
  assert.equal(wordCount("**Done.** See [the page](https://example.com/a?b=c)"), 4);
  assert.equal(wordCount("- one\n- two — three"), 3);
  assert.equal(wordCount("https://example.com/x"), 1);
  assert.equal(wordCount(""), 0);
});
