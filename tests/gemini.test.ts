import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";

const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-gemini-"));
const configPath = join(directory, "anyrouter.json");
const env = {
  PI_ANYROUTER_CC_CONFIG: configPath,
  PI_ANYROUTER_CC_BASE_URL: undefined,
  PI_ANYROUTER_CC_API_KEY: undefined,
  PI_ANYROUTER_CC_MAX_RETRIES: undefined,
  PI_ANYROUTER_CC_STREAM_MODE: "off", // Claude-only; explicit Gemini mode is tested independently.
  NO_PROXY: "*",
};
const oldEnv = Object.entries(env).map(([key, value]) => {
  const previous = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  return [key, previous] as const;
});
after(() => {
  for (const [key, value] of oldEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(directory, { recursive: true, force: true });
});

const { default: extension } = await import("../src/index.js");
const { isGeminiModel } = await import("../src/gemini.js");
const fixtureConfig = {
  geminiMode: "sse",
  baseUrl: "https://anyrouter.invalid/router/v1beta/",
  defaultAccount: "main",
  accounts: { main: { apiKey: "main-key" }, lab: { apiKey: "lab-key", baseUrl: "https://lab.invalid/v1" } },
  models: [{ id: "gemini-4-neon" }, { id: "gemini-4-carbon" }, { id: "gemini-fixture-next" }, { id: "custom-google-alias", api: "google-generative-ai" }],
  retry: { maxRetries: 1, initialDelayMs: 0, maxDelayMs: 0, jitter: false },
};
function configure(overrides: Record<string, unknown> = {}) {
  writeFileSync(configPath, JSON.stringify({ ...fixtureConfig, ...overrides }));
}
beforeEach(() => configure());

const user = { role: "user" as const, content: "Reply with OK", timestamp: 1 };
const tools = [{ name: "probe", description: "Return a test value", parameters: { type: "object", properties: {} } }];
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\r\n\r\n`;
const candidate = (parts: object[] = [], finishReason?: string) => ({ candidates: [{ content: { parts }, finishReason }] });
const sse = (...values: unknown[]) => new Response(values.map(frame).join(""), { headers: { "content-type": "text/event-stream", "x-oneapi-request-id": "fixture-request" } });

async function run(id = "gemini-4-neon", context: Context = { messages: [user] }, options?: SimpleStreamOptions, provider = "anyrouter") {
  const registrations = new Map<string, any>();
  extension({ registerProvider: (name: string, config: unknown) => registrations.set(name, config) } as any);
  const config = registrations.get(provider);
  assert.ok(config);
  const model: Model<any> = { ...config.models.find((item: { id: string }) => item.id === id), provider, baseUrl: config.baseUrl };
  const stream = config.streamSimple(model, context, options);
  const events: string[] = [];
  for await (const event of stream) events.push(event.type);
  return { events, output: await stream.result() };
}

test("Gemini routing uses the case-insensitive prefix only when API is not configured", () => {
  assert.equal(isGeminiModel("gemini-4-neon"), true);
  assert.equal(isGeminiModel("gemini-4-carbon"), true);
  assert.equal(isGeminiModel("Gemini-fixture-next"), true);
  assert.equal(isGeminiModel("custom-google-alias", "google-generative-ai"), true);
  assert.equal(isGeminiModel("gemini-4-carbon", "anthropic-messages"), false);
  assert.equal(isGeminiModel("gemini-4-neon", "openai-codex-responses"), false);
  assert.equal(isGeminiModel("gpt-6-astra-cc-format"), false);
  assert.equal(isGeminiModel("gemini-4-neon-cc-format"), false);
  assert.equal(isGeminiModel("gemini-4-neon-cc-format", "google-generative-ai"), true, "explicit API override wins");
  assert.equal(isGeminiModel("gemini-4-neon-cc-format", "anthropic-messages"), false);
  assert.equal(isGeminiModel("not-gemini-fixture-next"), false);
});

test("a previously unknown Gemini prefix uses native v1beta without an API override", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://anyrouter.invalid/router/v1beta/models/gemini-fixture-next:streamGenerateContent?alt=sse");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), "main-key");
    return sse(candidate([{ text: "OK" }], "STOP"));
  });
  const { output } = await run("gemini-fixture-next");
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(output.stopReason, "stop");
  assert.deepEqual(output.content, [{ type: "text", text: "OK" }]);
});

test("native request honors account, payload/header hooks, thinking and usage", async (t) => {
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://lab.invalid/v1beta/models/gemini-4-carbon:streamGenerateContent?alt=sse");
    assert.equal(init.redirect, "error");
    assert.deepEqual(init.headers, { accept: "text/event-stream", "content-type": "application/json", "x-goog-api-key": "lab-key" });
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(payload.contents, [{ role: "user", parts: [{ text: user.content }] }]);
    assert.deepEqual(payload.systemInstruction, { parts: [{ text: "Test system" }] });
    assert.deepEqual(payload.generationConfig, { maxOutputTokens: 128, temperature: 0, thinkingConfig: { includeThoughts: true, thinkingLevel: "LOW" } });
    assert.ok(!("model" in payload) && !("messages" in payload) && !("stream" in payload));
    seen.push("fetch");
    return sse(candidate([{ thought: true, text: "checking" }]), candidate([{ text: "O" }]), candidate([{ text: "K" }], "STOP"), {
      responseId: "test-response", usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 2, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 17 },
    });
  });
  const { output, events } = await run("gemini-4-carbon", { messages: [user] }, {
    maxTokens: 128, temperature: 0, reasoning: "low",
    onPayload(payload) { seen.push("payload"); return { ...(payload as object), systemInstruction: { parts: [{ text: "Test system" }] } }; },
    onResponse(response) { seen.push("response"); assert.equal(response.headers["x-oneapi-request-id"], "fixture-request"); },
  }, "anyrouter-lab");
  assert.deepEqual(seen, ["payload", "fetch", "response"]);
  assert.deepEqual(events, ["start", "thinking_start", "thinking_delta", "thinking_end", "text_start", "text_delta", "text_delta", "text_end", "done"]);
  assert.deepEqual(output.content, [{ type: "thinking", thinking: "checking" }, { type: "text", text: "OK" }]);
  assert.equal(output.stopReason, "stop");
  assert.equal(output.responseId, "test-response");
  assert.deepEqual([output.usage.input, output.usage.cacheRead, output.usage.output, output.usage.reasoning, output.usage.totalTokens], [10, 2, 5, 3, 17]);
});

test("Pi 1.x transcript keeps system sections and resolves tool updates", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(payload.systemInstruction, { parts: [{ text: "initial\n\nupdate\n\nrevised" }] });
    assert.deepEqual(payload.tools[0].functionDeclarations.map((tool: { name: string }) => tool.name), ["replacement"]);
    assert.deepEqual(payload.contents, [{ role: "user", parts: [{ text: user.content }] }]);
    return sse(candidate([{ text: "OK" }], "STOP"));
  });
  const context = { messages: [
    { role: "system", content: "initial", sections: { focus: "old", obsolete: "discarded" }, toolsAdded: tools, timestamp: 0 },
    user,
    { role: "system", content: [{ type: "text", text: "update" }], sections: { focus: "revised", obsolete: null }, toolsRemoved: [{ name: "probe" }], toolsAdded: [{ ...tools[0], name: "replacement" }], timestamp: 2 },
  ] } as unknown as Context;
  const { output } = await run("gemini-4-neon", context);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(output.stopReason, "stop");
});

test("tool roundtrip preserves signed part boundaries and matches native call/result IDs", async (t) => {
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://anyrouter.invalid/router/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse");
    const payload = JSON.parse(String(init.body));
    assert.equal(payload.tools[0].functionDeclarations[0].name, "probe");
    if (++attempts === 1) {
      assert.equal(payload.toolConfig.functionCallingConfig.mode, "ANY");
      return sse(candidate([{ text: "before" }, { text: "", thoughtSignature: "YQ==" }, { functionCall: { name: "probe", id: "call_1", args: {} }, thoughtSignature: "Yg==" }], "STOP"));
    }
    assert.deepEqual(payload.contents[1], { role: "model", parts: [{ text: "before" }, { text: "", thoughtSignature: "YQ==" }, { functionCall: { name: "probe", id: "call_1", args: {} }, thoughtSignature: "Yg==" }] });
    assert.deepEqual(payload.contents[2], { role: "user", parts: [{ functionResponse: { name: "probe", id: "call_1", response: { output: "OK" } } }] });
    return sse(candidate([{ text: "OK" }], "STOP"));
  });
  const first = await run("gemini-4-neon", { messages: [user], tools } as Context, { toolChoice: "any" });
  assert.equal(first.output.stopReason, "toolUse");
  assert.ok(first.events.includes("toolcall_end"));
  const second = await run("gemini-4-neon", { messages: [user, first.output, { role: "toolResult", toolCallId: "call_1", toolName: "probe", content: [{ type: "text", text: "OK" }], isError: false, timestamp: 2 }], tools } as Context);
  assert.equal(second.output.content[0].text, "OK");
  assert.equal(attempts, 2);
});

test("empty stream retries once with stable request and then reports an error", async (t) => {
  const payloads: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => { payloads.push(init.body); return sse(); });
  const { events, output } = await run("gemini-4-carbon");
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0], payloads[1]);
  assert.deepEqual(events, ["start", "error"]);
  assert.match(output.errorMessage, /without a finish reason.*fixture-request.*exhausted after 2 attempts/);
});

for (const [label, body, expected] of [
  ["partial output", frame(candidate([{ text: "part" }])), /without a finish reason/],
  ["malformed event", "data: {bad\n\n", /JSON|property name/],
  ["blocked prompt", frame({ promptFeedback: { blockReason: "SAFETY" } }), /blocked the prompt: SAFETY/],
] as const) {
  test(`${label}: no replay`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    const { events, output } = await run();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(events.at(-1), "error");
    assert.match(output.errorMessage, expected);
  });
}

test("HTTP auth errors are permanent and redact the key", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("Invalid token main-key", { status: 401 }));
  const { output } = await run();
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(output.errorMessage, /HTTP 401: Invalid token \*\*\*/);
  assert.doesNotMatch(output.errorMessage, /main-key/);
});

test("Gemini defaults to JSON and preserves thinking, usage, hooks and signed tool roundtrip", async (t) => {
  configure({ geminiMode: undefined });
  let attempts = 0;
  const seen: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://anyrouter.invalid/router/v1beta/models/gemini-4-neon:generateContent");
    assert.equal(new Headers(init.headers).get("accept"), "application/json");
    assert.equal(new Headers(init.headers).get("x-goog-api-key"), "main-key");
    assert.equal(init.redirect, "error");
    const payload = JSON.parse(String(init.body));
    if (++attempts === 1) {
      assert.equal(payload.generationConfig.temperature, 0);
      assert.equal(payload.toolConfig.functionCallingConfig.mode, "ANY");
      return Response.json({ ...candidate([
        { thought: true, text: "checking", thoughtSignature: "Yw==" },
        { text: "before" }, { text: "", thoughtSignature: "YQ==" },
        { functionCall: { name: "probe", id: "json_call", args: { value: 1 } }, thoughtSignature: "Yg==" },
      ], "STOP"), responseId: "json-response", usageMetadata: { promptTokenCount: 12, cachedContentTokenCount: 2, candidatesTokenCount: 2, thoughtsTokenCount: 3, totalTokenCount: 17 } });
    }
    assert.deepEqual(payload.contents[1].parts, [
      { thought: true, text: "checking", thoughtSignature: "Yw==" },
      { text: "before" }, { text: "", thoughtSignature: "YQ==" },
      { functionCall: { name: "probe", id: "json_call", args: { value: 1 } }, thoughtSignature: "Yg==" },
    ]);
    assert.deepEqual(payload.contents[2], { role: "user", parts: [{ functionResponse: { name: "probe", id: "json_call", response: { output: "OK" } } }] });
    return Response.json(candidate([{ text: "OK" }], "STOP"));
  });
  const first = await run("gemini-4-neon", { messages: [user], tools } as Context, {
    temperature: 0, reasoning: "low", toolChoice: "any",
    onPayload(body) { seen.push("payload"); return body; },
    onResponse(response) { seen.push("response"); assert.equal(response.status, 200); },
  });
  assert.deepEqual(seen, ["payload", "response"]);
  assert.equal(first.output.stopReason, "toolUse");
  assert.equal(first.output.responseId, "json-response");
  assert.deepEqual([first.output.usage.input, first.output.usage.cacheRead, first.output.usage.output, first.output.usage.reasoning, first.output.usage.totalTokens], [10, 2, 5, 3, 17]);
  assert.equal(first.events.filter(x => x === "start").length, 1);
  assert.equal(first.events.filter(x => x === "done").length, 1);
  const second = await run("gemini-4-neon", { messages: [user, first.output, { role: "toolResult", toolCallId: "json_call", toolName: "probe", content: [{ type: "text", text: "OK" }], isError: false, timestamp: 2 }], tools } as Context);
  assert.equal(second.output.content[0].text, "OK");
  assert.equal(attempts, 2);
});

for (const [rootMode, modelMode] of [["json", "sse"], ["sse", "json"]] as const) {
  test(`model ${modelMode} overrides root ${rootMode}; config updates apply to the next request`, async (t) => {
    configure({ geminiMode: rootMode, models: [{ id: "gemini-4-neon", geminiMode: modelMode }] });
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (url: string) => {
      calls++;
      assert.equal(url.endsWith(modelMode === "sse" ? ":streamGenerateContent?alt=sse" : ":generateContent"), true);
      return modelMode === "sse" ? sse(candidate([{ text: "OK" }], "STOP")) : Response.json(candidate([{ text: "OK" }], "STOP"));
    });
    assert.equal((await run()).output.stopReason, "stop");
    assert.equal(calls, 1);
  });
}

for (const [label, response, expectedError] of [
  ["malformed JSON", () => new Response("{bad", { headers: { "content-type": "application/json" } }), /JSON|property name/],
  ["blocked JSON", () => Response.json({ promptFeedback: { blockReason: "SAFETY" } }), /blocked the prompt/],
  ["non-object JSON", () => Response.json([]), /Invalid Gemini JSON/],
  ["JSON mode receives SSE", () => sse(candidate([{ text: "unexpected" }], "STOP")), /unexpected content-type/],
  ["unfinished JSON with content", () => Response.json(candidate([{ text: "partial" }])), /without a finish reason/],
] as const) {
  test(`${label}: does not replay or change transport`, async (t) => {
    configure({ geminiMode: "json" });
    const fetch = t.mock.method(globalThis, "fetch", async () => response());
    const { output } = await run();
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(output.stopReason, "error");
    assert.match(output.errorMessage, expectedError);
  });
}

test("JSON retries transient HTTP failures with the same body and one terminal event", async (t) => {
  configure({ geminiMode: "json" });
  const bodies: unknown[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    bodies.push(init.body);
    return bodies.length === 1 ? new Response("busy", { status: 503 }) : Response.json(candidate([{ text: "OK" }], "MAX_TOKENS"));
  });
  const { output, events } = await run();
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(output.stopReason, "length");
  assert.deepEqual(events.filter(x => x === "done" || x === "error"), ["done"]);
});

test("JSON provider hook cancellation does not emit answer content", async (t) => {
  configure({ geminiMode: "json" });
  const controller = new AbortController();
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json(candidate([{ text: "unwanted" }], "STOP")));
  const { output } = await run("gemini-4-neon", { messages: [user] }, {
    signal: controller.signal,
    onResponse() { controller.abort(); },
  });
  assert.equal(output.stopReason, "aborted");
  assert.equal(output.content.length, 0);
  assert.equal(fetch.mock.callCount(), 1);
});

test("cancellation does not start a request or retry", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => sse());
  const { output, events } = await run("custom-google-alias", { messages: [user] }, { signal: AbortSignal.abort() });
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(output.stopReason, "aborted");
  assert.equal(events.at(-1), "error");
});
