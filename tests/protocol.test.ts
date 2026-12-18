import assert from "node:assert/strict";
import test from "node:test";
import { convertMessages, ensureClaudeCodeTools, getClaudeCodeHeaders } from "../src/claude-code.js";
import { iterateSseEvents } from "../src/sse.js";
import { isCodexModel } from "../src/utils.js";
import { isGeminiModel } from "../src/gemini.js";

test("normalizes a plain user message as Claude Code does", () => {
  assert.deepEqual(convertMessages([{ role: "user", content: "hello" }] as any), [{ role: "user", content: "hello" }]);
});

test("replays Gemini cc-format signed thinking, including an empty signed block before tool_use", () => {
  const messages = convertMessages([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "checking the request", thinkingSignature: "opaque-gemini-signature" },
        { type: "thinking", thinking: "", thinkingSignature: "opaque-empty-signature" },
        { type: "toolCall", id: "call_1", name: "probe", arguments: { ok: true } },
      ],
    },
  ] as any);

  assert.deepEqual(messages, [
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "checking the request", signature: "opaque-gemini-signature" },
        { type: "thinking", thinking: "", signature: "opaque-empty-signature" },
        { type: "tool_use", id: "call_1", name: "Probe", input: { ok: true } },
      ],
    },
  ]);
});

test("pads sparse tool declarations to the AnyRouter route minimum", () => {
  const tools = ensureClaudeCodeTools([] as any);
  assert.equal(tools.length, 4);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["Read", "Write", "Edit", "Bash"],
  );
});

test("preserves real tools while adding only the missing compatibility entries", () => {
  const tools = ensureClaudeCodeTools([
    {
      name: "grep",
      description: "Search files",
      parameters: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
    },
  ] as any);
  assert.equal(tools.length, 4);
  assert.equal(tools[0].name, "Grep");
  assert.deepEqual(
    tools.slice(1).map((tool) => tool.name),
    ["Read", "Write", "Edit"],
  );
});

test("emits the captured Claude Code authentication and version headers", () => {
  const headers = getClaudeCodeHeaders("secret", 0, "session");
  assert.equal(headers["x-api-key"], "secret");
  assert.equal(headers["user-agent"], "claude-cli/2.1.281 (external, sdk-cli)");
  assert.equal(headers["x-stainless-package-version"], "0.112.1");
  assert.match(headers["anthropic-beta"], /per-turn-control-2026-07-01/);
});

test("routes gpt-6-astra-cc-format through the Claude Code messages adapter", () => {
  assert.equal(isCodexModel("gpt-6-astra-cc-format"), false);
  assert.equal(isCodexModel("gpt-5.6-sol"), true);
  assert.equal(isCodexModel("gpt-6-astra-cc-format", "openai-codex-responses"), true);
  assert.equal(isCodexModel("gpt-5.6-sol", "anthropic-messages"), false);
});

test("routes gemini-*-cc-format through Claude Code before the Gemini prefix", () => {
  assert.equal(isGeminiModel("gemini-4-neon-cc-format"), false);
  assert.equal(isCodexModel("gemini-4-neon-cc-format"), false);
  assert.equal(isGeminiModel("gemini-4-neon"), true);
});

test("decodes fragmented UTF-8 SSE frames, multiline data, and an unterminated tail", async () => {
  const input = new TextEncoder().encode(
    ": heartbeat\r\n\r\nevent: content_block_delta\r\ndata: 你好🙂\r\ndata: second line\r\n\r\ndata: [DONE]\n\nevent: message_stop\ndata: {}",
  );
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < input.length; i++) controller.enqueue(input.subarray(i, i + 1));
      controller.close();
    },
  });
  const events = [];
  for await (const event of iterateSseEvents(body)) events.push(event);
  assert.deepEqual(events, [
    { event: "content_block_delta", data: "你好🙂\nsecond line" },
    { event: "message", data: "[DONE]" },
    { event: "message_stop", data: "{}" },
  ]);
  assert.equal(body.locked, false);
});
