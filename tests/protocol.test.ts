import assert from "node:assert/strict";
import test from "node:test";

import { convertMessages, ensureClaudeCodeTools, getClaudeCodeHeaders, tryStreamAnyRouterCc } from "../src/claude-code.js";
import { buildCodexRequestBody } from "../src/codex.js";
import { isGeminiModel } from "../src/gemini.js";
import { iterateSseEvents } from "../src/sse.js";
import { collapseTranscriptContext, fromClaudeCodeName, isCodexModel } from "../src/utils.js";

test("normalizes a plain user message as Claude Code does", () => {
  assert.deepEqual(convertMessages([{ role: "user", content: "hello" }] as any), [{ role: "user", content: "hello" }]);
});

test("replays only the final Gemini cc-format thought signature before a tool_use", () => {
  const messages = convertMessages([
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "checking the request", thinkingSignature: "opaque-gemini-signature" },
        { type: "thinking", thinking: "", thinkingSignature: "opaque-empty-signature" },
        { type: "toolCall", id: "call_1", name: "probe", arguments: { ok: true } },
      ],
    },
    { role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "ok" }], isError: false },
  ] as any, "gemini-4-neon-cc-format");

  assert.deepEqual(messages, [
    {
      role: "assistant",
      content: [
        { type: "text", text: "checking the request" },
        { type: "thinking", thinking: "", signature: "opaque-empty-signature" },
        { type: "tool_use", id: "call_1", name: "Probe", input: { ok: true } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "ok", is_error: false, cache_control: { type: "ephemeral" } }] },
  ]);
});

test("converts signed Gemini text-only thoughts to ordinary assistant history", () => {
  const messages = convertMessages([{
    role: "assistant",
    content: [
      { type: "thinking", thinking: "private reasoning", thinkingSignature: "signed-text-turn" },
      { type: "text", text: "The answer stays byte-for-byte intact." },
    ],
  }] as any, "gemini-4-neon-cc-format");

  assert.deepEqual(messages, [{
    role: "assistant",
    content: [
      { type: "text", text: "private reasoning" },
      { type: "text", text: "The answer stays byte-for-byte intact." },
    ],
  }]);
});

test("roundtrips a failed tool result then sends the following signed text turn without its stale signature", () => {
  const messages = convertMessages([
    { role: "user", content: "Find information about a researcher." },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "trying the available shell", thinkingSignature: "tool-turn-signature" },
        { type: "toolCall", id: "call_missing_shell", name: "bash", arguments: { command: "search" } },
      ],
    },
    {
      role: "toolResult",
      toolCallId: "call_missing_shell",
      content: [{ type: "text", text: "Tool bash not found" }],
      isError: true,
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "I cannot search in this environment", thinkingSignature: "text-turn-signature" },
        { type: "text", text: "I cannot verify that information without search." },
      ],
    },
    { role: "user", content: "What papers did they publish recently?" },
  ] as any, "gemini-4-neon-cc-format");

  assert.deepEqual(messages, [
    { role: "user", content: "Find information about a researcher." },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "trying the available shell", signature: "tool-turn-signature" },
        { type: "tool_use", id: "call_missing_shell", name: "Bash", input: { command: "search" } },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_missing_shell", content: "Tool bash not found", is_error: true }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "I cannot search in this environment" },
        { type: "text", text: "I cannot verify that information without search." },
      ],
    },
    { role: "user", content: "What papers did they publish recently?" },
  ]);
});

test("drops foreign-model signed thinking before replaying Gemini cc-format history", () => {
  const foreignAssistant = {
    role: "assistant",
    provider: "cfatg",
    api: "openai-responses",
    model: "gpt-6.3-astra",
    content: [
      {
        type: "thinking",
        thinking: "foreign visible reasoning",
        thinkingSignature: JSON.stringify({ type: "reasoning", summary: [{ text: "foreign visible reasoning" }] }),
      },
      { type: "toolCall", id: "call_foreign_1", name: "read", arguments: { path: "package.json" } },
    ],
  };
  const messages = convertMessages([
    { role: "user", content: "Read package.json" },
    foreignAssistant,
    { role: "toolResult", toolCallId: "call_foreign_1", toolName: "read", content: [{ type: "text", text: "{}" }], isError: false },
    { role: "assistant", provider: "anyrouter", api: "anyrouter-messages", model: "gemini-4-neon-cc-format", content: [
      { type: "thinking", thinking: "gemini tool reasoning", thinkingSignature: "gemini-sig" },
      { type: "toolCall", id: "call_gemini_1", name: "read", arguments: { path: "README.md" } },
    ] },
  ] as any, "gemini-4-neon-cc-format", { provider: "anyrouter", api: "anyrouter-messages" });

  assert.deepEqual(messages[1], {
    role: "assistant",
    content: [{ type: "tool_use", id: "call_foreign_1", name: "Read", input: { path: "package.json" } }],
  });
  assert.deepEqual(messages[3], {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "gemini tool reasoning", signature: "gemini-sig" },
      { type: "tool_use", id: "call_gemini_1", name: "Read", input: { path: "README.md" } },
    ],
  });
});

test("keeps same-model thinking for non-Gemini Claude Code routes", () => {
  const messages = convertMessages([{
    role: "assistant",
    provider: "anyrouter",
    api: "anyrouter-messages",
    model: "claude-sonnet-test",
    content: [{ type: "thinking", thinking: "still valid", thinkingSignature: "signed" }],
  }] as any, "claude-sonnet-test", { provider: "anyrouter", api: "anyrouter-messages" });
  assert.deepEqual(messages, [{ role: "assistant", content: [{ type: "thinking", thinking: "still valid", signature: "signed" }] }]);
});

test("normalizes foreign tool call ids and matches their tool results", () => {
  const longId = `call_0aca659bee554bb29410c76925ea89fc|fc_091c5772630f075a016b24fe9a171c87d080bbc901f6fcd5ba`;
  const expected = longId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  const messages = convertMessages([
    {
      role: "assistant",
      provider: "cfatg",
      api: "openai-responses",
      model: "gpt-6.3-astra",
      content: [{ type: "toolCall", id: longId, name: "read", arguments: {} }],
    },
    { role: "toolResult", toolCallId: longId, toolName: "read", content: [{ type: "text", text: "ok" }], isError: false },
  ] as any, "gemini-4-neon-cc-format", { provider: "anyrouter", api: "anyrouter-messages" });
  assert.equal((messages[0].content as any)[0].id, expected);
  assert.equal((messages[1].content as any)[0].tool_use_id, expected);
  assert.equal(expected.includes("|"), false);
  assert.ok(expected.length <= 64);
});

test("inserts synthetic tool results for orphaned tool calls", () => {
  const messages = convertMessages([
    { role: "user", content: "Run a command" },
    {
      role: "assistant",
      provider: "cfatg",
      api: "openai-responses",
      model: "gpt-6.3-astra",
      content: [{ type: "toolCall", id: "call_orphan", name: "bash", arguments: { command: "dir" } }],
    },
    { role: "user", content: "Never mind. Reply SWITCHED" },
  ] as any, "gemini-4-neon-cc-format", { provider: "anyrouter", api: "anyrouter-messages" });

  assert.deepEqual(messages[1], {
    role: "assistant",
    content: [{ type: "tool_use", id: "call_orphan", name: "Bash", input: { command: "dir" } }],
  });
  assert.deepEqual(messages[2], {
    role: "user",
    content: [{ type: "tool_result", tool_use_id: "call_orphan", content: "No result provided", is_error: true }],
  });
  assert.deepEqual(messages[3], { role: "user", content: "Never mind. Reply SWITCHED" });
});

test("skips errored assistant messages and orphan tool results without a matching call", () => {
  const messages = convertMessages([
    { role: "user", content: "hello" },
    {
      role: "assistant",
      provider: "anyrouter",
      api: "anyrouter-messages",
      model: "gemini-4-neon-cc-format",
      stopReason: "error",
      content: [
        { type: "thinking", thinking: "partial", thinkingSignature: "sig" },
        { type: "toolCall", id: "call_partial", name: "read", arguments: {} },
      ],
    },
    { role: "toolResult", toolCallId: "call_partial", toolName: "read", content: [{ type: "text", text: "never" }], isError: true },
    { role: "user", content: "try again" },
  ] as any, "gemini-4-neon-cc-format", { provider: "anyrouter", api: "anyrouter-messages" });

  assert.deepEqual(messages, [{ role: "user", content: "hello\n\ntry again" }]);
});

test("Gemini cc-format never invents tools absent from the Pi runtime", () => {
  assert.deepEqual(ensureClaudeCodeTools([] as any, "gemini-4-neon-cc-format"), []);
  const tools = ensureClaudeCodeTools([
    { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
    { name: "write", description: "Write", parameters: { type: "object", properties: {} } },
    { name: "edit", description: "Edit", parameters: { type: "object", properties: {} } },
  ] as any, "gemini-4-neon-cc-format");
  assert.deepEqual(tools.map((tool) => tool.name), ["Read", "Write", "Edit"]);
});

test("keeps the established four-tool floor for non-Gemini Claude Code routes", () => {
  assert.deepEqual(ensureClaudeCodeTools([] as any).map((tool) => tool.name), ["Read", "Write", "Edit", "Bash"]);
});


test("emits the captured Claude Code authentication and version headers", () => {
  const headers = getClaudeCodeHeaders("secret", 0, "session");
  assert.equal(headers["x-api-key"], "secret");
  assert.equal(headers.accept, "application/json", "non-streaming callers retain the JSON default");
  assert.equal(getClaudeCodeHeaders("secret", 0, "session", "text/event-stream").accept, "text/event-stream");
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

test("accepts the compatible [DONE] terminal without leaving an open content block", async (t) => {
  const frames = [
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stable" } },
    { type: "content_block_stop", index: 0 },
  ].map((payload) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`).join("");
  t.mock.method(globalThis, "fetch", async () => new Response(`${frames}data: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }));

  const output: any = { role: "assistant", content: [], usage: {}, stopReason: "stop" };
  const events: any[] = [];
  await tryStreamAnyRouterCc(
    "https://anyrouter.invalid/v1/messages",
    { model: "gemini-4-neon-cc-format", max_tokens: 32 },
    "test-key",
    { id: "gemini-4-neon-cc-format", maxTokens: 32, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as any,
    output,
    { push: (event: any) => events.push(event) } as any,
    "session-1",
    undefined,
    { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, jitter: false },
  );

  assert.equal(output.content[0].text, "stable");
  assert.ok(events.some((event) => event.type === "text_end"));
});

test("merges adjacent plain user turns so custom messages do not fuse onto user text", () => {
  const messages = convertMessages([
    { role: "user", content: "hi" },
    { role: "user", content: [{ type: "text", text: "Proxy contract: these names are captured tools." }] },
  ] as any, "gemini-4-neon-cc-format");

  assert.deepEqual(messages, [
    { role: "user", content: "hi\n\nProxy contract: these names are captured tools." },
  ]);
});

test("preserves strict JSON schema constraints and resolves extension tool names case-insensitively", () => {
  const tools = [
    {
      name: "fabric_exec",
      description: "Execute TypeScript",
      parameters: {
        type: "object",
        properties: { code: { type: "string" } },
        required: ["code"],
        additionalProperties: false,
        $defs: { Payload: { type: "string" } },
      },
    },
    {
      name: "MyCustomTool",
      description: "Mixed-case custom tool",
      parameters: { type: "object", properties: {} },
    },
  ] as any;
  const converted = ensureClaudeCodeTools(tools, "gemini-4-neon-cc-format");
  assert.equal(converted[0].name, "Fabric_exec");
  assert.equal(converted[0].input_schema.additionalProperties, false);
  assert.deepEqual(converted[0].input_schema.$defs, { Payload: { type: "string" } });
  assert.equal(fromClaudeCodeName("Fabric_exec", tools), "fabric_exec");
  assert.equal(fromClaudeCodeName("MyCustomTool", tools), "MyCustomTool");
});

test("collapses Pi 1.x transcript system messages and tool deltas for both Claude Code and Codex", () => {
  const transcriptContext: any = {
    messages: [
      {
        role: "system",
        content: "Base prompt",
        sections: { env: "Windows", extra: "drop me" },
        toolsAdded: [
          { name: "read", description: "Read", parameters: { type: "object", properties: {} } },
          { name: "fabric_exec", description: "Fabric", parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"], additionalProperties: false } },
        ],
      },
      {
        role: "system",
        content: "",
        sections: { extra: null, skills: "Skills loaded" },
        toolsRemoved: [{ name: "read" }],
      },
      { role: "user", content: "hi" },
    ],
  };

  const collapsed = collapseTranscriptContext(transcriptContext);
  assert.equal(collapsed.systemPrompt, "Base prompt\n\nWindows\n\nSkills loaded");
  assert.deepEqual(collapsed.tools?.map((t) => t.name), ["fabric_exec"]);
  assert.deepEqual(collapsed.messages, [{ role: "user", content: "hi" }]);

  const codexBody = buildCodexRequestBody(
    { id: "gpt-5.6-sol", maxTokens: 1024 } as any,
    transcriptContext,
    undefined,
    "session-codex",
    { clientMetadata: {} } as any,
  );
  assert.equal(codexBody.input[0].role, "developer");
  assert.match(codexBody.input[0].content[0].text, /Skills loaded/);
  assert.deepEqual(codexBody.tools.map((t: any) => t.name), ["fabric_exec"]);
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
