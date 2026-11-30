import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test, { after } from "node:test";

// Load the provider against an isolated config, never the user's credentials.
const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-retry-"));
const configPath = join(directory, "anyrouter.json");
const envNames = ["PI_ANYROUTER_CC_CONFIG", "PI_ANYROUTER_CC_MAX_RETRIES", "PI_ANYROUTER_CC_BASE_URL", "PI_ANYROUTER_CC_API_KEY", "PI_ANYROUTER_CC_STREAM_MODE", "NO_PROXY"];
const previous = envNames.map((name) => process.env[name]);
process.env.PI_ANYROUTER_CC_CONFIG = configPath;
delete process.env.PI_ANYROUTER_CC_MAX_RETRIES;
delete process.env.PI_ANYROUTER_CC_BASE_URL;
delete process.env.PI_ANYROUTER_CC_API_KEY;
process.env.NO_PROXY = "*";
after(() => {
  envNames.forEach((name, index) => {
    if (previous[index] === undefined) delete process.env[name];
    else process.env[name] = previous[index];
  });
  rmSync(directory, { recursive: true, force: true });
});

const { default: extension } = await import("../src/index.js");
const { loadSourceProvider } = await import("../src/config.js");
const { DEFAULT_RETRY_CONFIG, HttpRequestError, resolveRetryConfig, withRequestRetries } = await import("../src/retry.js");
const retry = { maxRetries: 2, initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, jitter: false };
const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function configure(mode = "force", overrides = {}) {
  process.env.PI_ANYROUTER_CC_STREAM_MODE = mode;
  writeFileSync(configPath, JSON.stringify({
    baseUrl: "https://anyrouter.invalid", apiKey: "fixture-secret", retry: { ...retry, ...overrides },
    models: [{ id: "claude-test" }, { id: "gpt-test" }],
  }));
}
function model(id: string): any {
  return { id, provider: "anyrouter", api: "anyrouter-messages", baseUrl: "https://anyrouter.invalid", name: id, reasoning: false, input: ["text"], cost, contextWindow: 200000, maxTokens: 1000 };
}
function provider(): any {
  let registration: any;
  extension({ registerProvider: (_name: string, config: any) => { registration = config; } } as any);
  assert.ok(registration);
  return registration;
}
async function run(id = "claude-test", options: any = {}, registration = provider()) {
  const stream = registration.streamSimple(model(id), { messages: [{ role: "user", content: "test" }] }, options);
  const events: any[] = [];
  for await (const event of stream) events.push(event);
  return { events, output: await stream.result() };
}
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const claudeStart = frame({ type: "message_start", message: { id: "response-ok", usage: { input_tokens: 2 } } });
const claudeContent = frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } });
const claudeEnd = frame({ type: "content_block_stop", index: 0 }) + frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) + frame({ type: "message_stop" });
const codexContent = frame({ type: "response.output_item.added", output_index: 0, item: { type: "message" } }) + frame({ type: "response.output_text.delta", output_index: 0, delta: "OK" });
function success(id: string, mode = "force") {
  if (mode === "off") return Response.json({ id: "json-ok", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } });
  const body = id.startsWith("gpt") ? codexContent + frame({ type: "response.completed", response: { id: "response-ok", usage: { input_tokens: 2, output_tokens: 1 } } }) : claudeStart + claudeContent + claudeEnd;
  return new Response(body, { headers: { "content-type": "text/event-stream" } });
}
function terminalTypes(events: any[]) { return events.filter((event) => event.type === "done" || event.type === "error").map((event) => event.type); }

for (const [id, mode] of [["claude-test", "force"], ["claude-test", "off"], ["gpt-test", "force"]]) {
  test(`${id}/${mode}: recovers from two 502s with stable payload and one terminal result`, async (t) => {
    configure(mode);
    const bodies: string[] = [], counts: string[] = [], keys: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
      bodies.push(init.body); counts.push(init.headers["x-stainless-retry-count"]); keys.push(init.headers.authorization || init.headers["x-api-key"]);
      return bodies.length < 3 ? new Response("upstream busy", { status: 502 }) : success(id, mode);
    });
    const { events, output } = await run(id);
    assert.equal(bodies.length, 3);
    assert.equal(new Set(bodies).size, 1);
    assert.equal(new Set(keys).size, 1);
    if (!id.startsWith("gpt")) assert.deepEqual(counts, ["0", "1", "2"]);
    assert.deepEqual(terminalTypes(events), ["done"]);
    assert.equal(events.filter((event) => event.type === "start").length, 1);
    assert.equal(output.content[0].text, "OK");
    assert.equal(output.stopReason, "stop");
  });
  test(`${id}/${mode}: exhausted retries produce an error, without a JSON fallback`, async (t) => {
    configure(mode === "force" && !id.startsWith("gpt") ? "auto" : mode);
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => { attempts++; return new Response("", { status: 502 }); });
    const { events, output } = await run(id);
    assert.equal(attempts, 3);
    assert.deepEqual(terminalTypes(events), ["error"]);
    assert.equal(output.stopReason, "error");
    assert.match(output.errorMessage, /HTTP 502.*exhausted after 3 attempts/);
    assert.deepEqual(output.content, []);
  });
  test(`${id}/${mode}: maxRetries zero disables retries`, async (t) => {
    configure(mode, { maxRetries: 0 });
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => { attempts++; return new Response("busy", { status: 503 }); });
    assert.equal((await run(id)).output.stopReason, "error");
    assert.equal(attempts, 1);
  });
}

for (const status of [400, 401, 403, 404, 422]) test(`HTTP ${status} is not retried or sent to JSON fallback`, async (t) => {
  configure("auto");
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return new Response("invalid request", { status }); });
  const { output } = await run();
  assert.equal(attempts, 1);
  assert.match(output.errorMessage, new RegExp(`HTTP ${status}`));
});

for (const id of ["claude-test", "gpt-test"]) {
  test(`${id}: transient SSE error before content retries and clears stale metadata/usage`, async (t) => {
    configure();
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => {
      attempts++;
      if (attempts > 1) return success(id);
      const start = id.startsWith("gpt") ? frame({ type: "response.created", response: { id: "stale-id" } }) : frame({ type: "message_start", message: { id: "stale-id", usage: { cache_read_input_tokens: 999 } } });
      return new Response(start + frame({ type: "error", error: { type: "overloaded_error", message: "busy" } }), { headers: { "content-type": "text/event-stream" } });
    });
    const { output } = await run(id);
    assert.equal(attempts, 2);
    assert.equal(output.stopReason, "stop");
    assert.equal(output.responseId, "response-ok");
    assert.equal(output.usage.cacheRead, 0);
  });
  for (const kind of ["text", "tool", "thinking"]) test(`${id}: no replay after ${kind} block is exposed`, async (t) => {
    configure("auto");
    let attempts = 0;
    t.mock.method(globalThis, "fetch", async () => {
      attempts++;
      let content = id.startsWith("gpt") ? codexContent : claudeContent;
      if (kind !== "text") content = id.startsWith("gpt")
        ? frame({ type: "response.output_item.added", output_index: 0, item: kind === "tool" ? { type: "function_call", id: "fc1", call_id: "call1", name: "bash", arguments: "" } : { type: "reasoning" } })
        : frame({ type: "content_block_start", index: 0, content_block: kind === "tool" ? { type: "tool_use", id: "call1", name: "Bash", input: {} } : { type: "thinking", thinking: "" } });
      return new Response(content + frame({ type: "error", error: { type: "overloaded_error", message: "busy" } }), { headers: { "content-type": "text/event-stream" } });
    });
    const { events, output } = await run(id);
    assert.equal(attempts, 1);
    assert.deepEqual(terminalTypes(events), ["error"]);
    assert.equal(output.content.length, 1);
    assert.equal(output.content[0].type, kind === "tool" ? "toolCall" : kind);
  });
  test(`${id}: empty truncated SSE retries, partial truncated SSE fails`, async (t) => {
    configure();
    let attempts = 0;
    const mockedFetch = t.mock.method(globalThis, "fetch", async () => {
      attempts++;
      return attempts === 1 ? new Response("", { headers: { "content-type": "text/event-stream" } }) : success(id);
    });
    assert.equal((await run(id)).output.stopReason, "stop");
    assert.equal(attempts, 2);
    attempts = 0;
    mockedFetch.mock.mockImplementation( async () => { attempts++; return new Response(id.startsWith("gpt") ? codexContent : claudeContent, { headers: { "content-type": "text/event-stream" } }); });
    assert.equal((await run(id)).output.stopReason, "error");
    assert.equal(attempts, 1);
  });
}

test("fetch transport failure retries but hook errors do not; unread body is cancelled", async (t) => {
  configure();
  let attempts = 0;
  const mockedFetch = t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts === 1) throw new TypeError("fetch failed");
    return success("claude-test");
  });
  assert.equal((await run()).output.stopReason, "stop");
  assert.equal(attempts, 2);
  let cancelled = false;
  attempts = 0;
  mockedFetch.mock.mockImplementation( async () => {
    attempts++;
    return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": "text/event-stream" } });
  });
  const { output } = await run("claude-test", { onResponse() { throw new Error("hook failed"); } });
  assert.equal(attempts, 1);
  assert.match(output.errorMessage, /hook failed/);
  assert.equal(cancelled, true);
});

test("abort during backoff yields aborted without fallback or another fetch", async (t) => {
  configure("auto", { initialDelayMs: 10000, maxDelayMs: 10000 });
  const controller = new AbortController();
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return new Response("busy", { status: 502 }); });
  t.mock.method(console, "warn", () => { setImmediate(() => controller.abort()); });
  const { events, output } = await run("claude-test", { signal: controller.signal });
  assert.equal(attempts, 1);
  assert.equal(output.stopReason, "aborted");
  assert.deepEqual(terminalTypes(events), ["error"]);
});

test("aborted retries surface the structured cancellation reason instead of the transport AbortError text", async () => {
  const controller = new AbortController();
  const budgetError = Object.assign(new Error("Total wait budget exhausted after 200ms (limit 200ms, before first model output)."), { name: "WaitBudgetExceededError" });
  const result = withRequestRetries({ ...retry, maxRetries: 5, initialDelayMs: 50, maxDelayMs: 50 }, async () => {
    controller.abort(budgetError);
    throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  }, { modelId: "gemini-test", signal: controller.signal });
  await assert.rejects(result, error => error === budgetError);
});

test("a cancellation during backoff keeps the structured reason instead of the timer AbortError", async () => {
  const controller = new AbortController();
  const budgetError = Object.assign(new Error("Total wait budget exhausted after 30ms (limit 30ms, before first model output)."), { name: "WaitBudgetExceededError" });
  const result = withRequestRetries({ ...retry, maxRetries: 3, initialDelayMs: 40, maxDelayMs: 40 }, async () => {
    setTimeout(() => controller.abort(budgetError), 5);
    throw new HttpRequestError(503, "busy", new Headers());
  }, { modelId: "gemini-test", signal: controller.signal });
  await assert.rejects(result, error => error === budgetError);
});
test("a foreign AbortError without an aborted signal is not retried", async () => {
  let attempts = 0;
  await assert.rejects(withRequestRetries({ ...retry, maxRetries: 3 }, async () => { attempts++; throw Object.assign(new Error("cancelled elsewhere"), { name: "AbortError" }); }, { modelId: "gemini-test" }), /cancelled elsewhere/);
  assert.equal(attempts, 1);
});
test("already aborted request never fetches", async (t) => {
  configure("auto");
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return success("claude-test"); });
  const { output } = await run("claude-test", { signal: AbortSignal.abort() });
  assert.equal(output.stopReason, "aborted");
  assert.equal(attempts, 0);
});

test("retry settings are reloaded for each request", async (t) => {
  configure("force", { maxRetries: 0 });
  const registration = provider();
  configure("force", { maxRetries: 1 });
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return attempts === 1 ? new Response("", { status: 502 }) : success("claude-test"); });
  assert.equal((await run("claude-test", {}, registration)).output.stopReason, "stop");
  assert.equal(attempts, 2);
});

test("backoff doubles and caps; Retry-After is a floor and excessive waits do not retry", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waits: number[] = [];
  t.mock.method(console, "warn", (message: string) => { waits.push(Number(/in (\d+)ms/.exec(message)?.[1])); });
  let attempts = 0;
  const promise = withRequestRetries({ ...retry, maxRetries: 3, initialDelayMs: 10, maxDelayMs: 25, backoffMultiplier: 2 }, async () => {
    attempts++;
    if (attempts <= 3) throw new HttpRequestError(429, "busy", new Headers(attempts === 1 ? { "retry-after-ms": "15" } : {}));
    return "OK";
  }, { modelId: "test" });
  for (const tick of [15, 20, 25]) { await new Promise<void>((resolve) => setImmediate(resolve)); t.mock.timers.tick(tick); }
  assert.equal(await promise, "OK");
  assert.deepEqual(waits, [15, 20, 25]);
  attempts = 0;
  await assert.rejects(withRequestRetries(retry, async () => { attempts++; throw new HttpRequestError(429, "busy", new Headers({ "retry-after": "60" })); }, { modelId: "test" }), /HTTP 429/);
  assert.equal(attempts, 1);
  assert.ok(new HttpRequestError(503, "", new Headers({ "retry-after": new Date(Date.now() + 60000).toUTCString() })).retryAfterMs! > 58000);
});

test("retry config defaults, validation, env precedence and loader wiring", () => {
  assert.deepEqual(resolveRetryConfig(), DEFAULT_RETRY_CONFIG);
  for (const value of [null, [], "2", { maxRetries: -1 }, { maxRetries: 1.2 }, { maxRetries: 1001 }, { maxRetries: "3" }, { initialDelayMs: -1 }, { maxDelayMs: 300001 }, { backoffMultiplier: 0 }, { backoffMultiplier: Infinity }, { jitter: "false" }, { maxRetires: 5 }, { initialDelayMs: 20, maxDelayMs: 10 }]) {
    assert.throws(() => resolveRetryConfig(value));
  }
  configure();
  assert.deepEqual(loadSourceProvider(configPath).retry, retry);
  try {
    process.env.PI_ANYROUTER_CC_MAX_RETRIES = "4";
    assert.equal(loadSourceProvider(configPath).retry.maxRetries, 4);
    process.env.PI_ANYROUTER_CC_MAX_RETRIES = "0";
    assert.equal(loadSourceProvider(configPath).retry.maxRetries, 0);
    for (const invalid of ["", "1.5", "abc", "1001", "-1"]) {
      process.env.PI_ANYROUTER_CC_MAX_RETRIES = invalid;
      assert.throws(() => resolveRetryConfig());
    }
  } finally { delete process.env.PI_ANYROUTER_CC_MAX_RETRIES; }
});

test("auto mode only falls back for a non-SSE response and cancels its body", async (t) => {
  configure("auto");
  let attempts = 0, cancelled = false;
  const mockedFetch = t.mock.method(globalThis, "fetch", async (_url: any, init: any) => {
    attempts++;
    if (attempts === 1) {
      assert.equal(JSON.parse(init.body).stream, true);
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": "application/json" } });
    }
    assert.equal(JSON.parse(init.body).stream, false);
    return success("claude-test", "off");
  });
  assert.equal((await run()).output.stopReason, "stop");
  assert.equal(attempts, 2);
  assert.equal(cancelled, true);
  attempts = 0;
  mockedFetch.mock.mockImplementation( async () => { attempts++; return success("claude-test"); });
  assert.match((await run("claude-test", { onResponse() { throw new Error("callback failure"); } })).output.errorMessage, /callback failure/);
  assert.equal(attempts, 1);
});

for (const [id, mode] of [["claude-test", "force"], ["claude-test", "off"], ["gpt-test", "force"]]) test(`${id}/${mode}: cancellation after headers cannot produce done`, async (t) => {
  configure(mode);
  const controller = new AbortController();
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => { attempts++; return success(id, mode); });
  const { events, output } = await run(id, { signal: controller.signal, onResponse() { controller.abort(); } });
  assert.equal(attempts, 1);
  assert.equal(output.stopReason, "aborted");
  assert.deepEqual(terminalTypes(events), ["error"]);
});

for (const id of ["claude-test", "gpt-test"]) test(`${id}: reader transport errors retry and release the stream`, async (t) => {
  configure();
  let attempts = 0;
  let body: ReadableStream<Uint8Array> | undefined;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    if (attempts > 1) return success(id);
    body = new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  assert.equal((await run(id)).output.stopReason, "stop");
  assert.equal(attempts, 2);
  assert.equal(body?.locked, false);
});

for (const id of ["claude-test", "gpt-test"]) test(`${id}: malformed SSE cancels and unlocks without retrying`, async (t) => {
  configure("auto");
  let attempts = 0;
  let cancellations = 0;
  const body = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode("data: {invalid}\n\n")); },
    cancel() { cancellations++; throw new Error("fixture cancel failed"); },
  });
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  });
  const { events, output } = await run(id);
  assert.equal(attempts, 1);
  assert.deepEqual(terminalTypes(events), ["error"]);
  assert.match(output.errorMessage, id.startsWith("gpt") ? /invalid Codex SSE payload/ : /invalid SSE payload/);
  assert.equal(cancellations, 1);
  assert.equal(body.locked, false);
});

test("JSON response body interrupted before output retries", async (t) => {
  configure("off");
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async () => {
    attempts++;
    return attempts > 1 ? success("claude-test", "off") : new Response(new ReadableStream({ start(controller) { controller.error(new TypeError("terminated")); } }));
  });
  assert.equal((await run()).output.stopReason, "stop");
  assert.equal(attempts, 2);
});

test("jitter lower bound matches the documented delay range", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const waits: number[] = [];
  t.mock.method(console, "warn", (message: string) => { waits.push(Number(/in (\d+)ms/.exec(message)?.[1])); });
  t.mock.method(Math, "random", () => 0);
  let attempts = 0;
  const promise = withRequestRetries({ ...retry, maxRetries: 1, initialDelayMs: 100, maxDelayMs: 100, jitter: true }, async () => {
    if (++attempts === 1) throw new HttpRequestError(503, "", new Headers());
    return true;
  }, { modelId: "test" });
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(50);
  assert.equal(await promise, true);
  assert.deepEqual(waits, [50]);
});

for (const id of ["claude-test", "gpt-test"]) test(`${id}: real local HTTP roundtrip: 502 then SSE succeeds with stable request body`, async () => {
  configure();
  const requests: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    requests.push(Buffer.concat(chunks).toString());
    if (requests.length === 1) { response.writeHead(502); response.end("capacity busy"); }
    else {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const sse = id.startsWith("gpt")
        ? codexContent.replace('"OK"', '"你🙂"') + "data: [DONE]\n\n" + frame({ type: "response.completed", response: { id: "response-ok" } }).trimEnd()
        : claudeStart + claudeContent.replace('"OK"', '"你🙂"') + "data: [DONE]\n\n" + claudeEnd.trimEnd();
      response.end(sse.replaceAll("\n", "\r\n"));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const config = JSON.parse(await import("node:fs").then(({ readFileSync }) => readFileSync(configPath, "utf8")));
    config.baseUrl = `http://127.0.0.1:${address.port}`;
    writeFileSync(configPath, JSON.stringify(config));
    const { events, output } = await run(id);
    assert.equal(output.stopReason, "stop", output.errorMessage);
    assert.equal(requests.length, 2);
    assert.equal(requests[0], requests[1]);
    assert.equal(output.content[0].text, "你🙂");
    assert.deepEqual(terminalTypes(events), ["done"]);
  } finally {
    await new Promise<void>((resolve, reject) => { server.close((error) => error ? reject(error) : resolve()); server.closeAllConnections(); });
  }
});
