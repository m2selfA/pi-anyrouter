import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-progress-integration-"));
const configPath = join(directory, "anyrouter.json");
const names = ["PI_ANYROUTER_CC_CONFIG", "PI_ANYROUTER_CC_API_KEY", "PI_ANYROUTER_CC_BASE_URL", "PI_ANYROUTER_CC_MAX_RETRIES", "PI_ANYROUTER_CC_STREAM_MODE", "NO_PROXY"];
const old = names.map(name => process.env[name]);
process.env.PI_ANYROUTER_CC_CONFIG = configPath;
for (const name of names.slice(1, 4)) delete process.env[name];
process.env.NO_PROXY = "*";
process.env.PI_ANYROUTER_CC_STREAM_MODE = "off";
after(() => {
  names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; });
  rmSync(directory, { recursive: true, force: true });
});
const { default: extension } = await import("../src/index.js");
const servers: Server[] = [];
async function proxy(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(error => res.destroy(error)); });
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
const google = { candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] };
const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;

function configure(options: { urls: string[]; retry?: number; totalWaitTimeoutMs?: number; mode?: "json" | "sse" }) {
  process.env.PI_ANYROUTER_CC_STREAM_MODE = options.mode === "sse" ? "force" : "off";
  writeFileSync(configPath, JSON.stringify({
    baseUrl: "http://model-endpoint.invalid",
    apiKey: "fixture-only-secret",
    geminiMode: options.mode ?? "json",
    proxy: { urls: options.urls, headerTimeoutMs: 1000 },
    retry: { maxRetries: options.retry ?? 0, initialDelayMs: 20, maxDelayMs: 40, jitter: false },
    ...(options.totalWaitTimeoutMs === undefined ? {} : { totalWaitTimeoutMs: options.totalWaitTimeoutMs }),
    models: [{ id: "gemini-fixture" }],
  }));
}
function extensionHarness() {
  let registration: any;
  const handlers = new Map<string, (event: any, ctx: any) => unknown>();
  extension({ registerProvider: (_name: string, value: unknown) => { registration = value; }, on: (event: string, handler: any) => { handlers.set(event, handler); } } as any);
  assert.ok(registration);
  return { registration, fire: (event: string, payload: any, ctx: any) => handlers.get(event)?.(payload, ctx) };
}
function uiContext(frames: (string | undefined)[]) {
  return {
    hasUI: true,
    model: { provider: "anyrouter", id: "gemini-fixture" },
    sessionManager: { getSessionId: () => "session-one" },
    ui: { setStatus: (key: string, text: string | undefined) => frames.push(text === undefined ? undefined : `${key}=${text}`) },
  };
}
async function run(registration: any, signal?: AbortSignal) {
  const model = { ...registration.models[0], provider: "anyrouter", baseUrl: registration.baseUrl };
  const stream = registration.streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 1 }] }, { signal });
  const types: string[] = [];
  for await (const event of stream) types.push(event.type);
  return { types, output: await stream.result() };
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

test("status line reports waiting, resets on success, and never becomes model content", async () => {
  const frames: (string | undefined)[] = [];
  const upstream = await proxy(async (_req, res) => { await wait(120); res.setHeader("content-type", "application/json"); res.end(JSON.stringify(google)); });
  configure({ urls: [upstream] });
  const { registration, fire } = extensionHarness();
  const ctx = uiContext(frames);
  assert.equal(await fire("session_start", { type: "session_start", reason: "startup" }, ctx), undefined);
  const { output } = await run(registration);
  assert.equal(output.content[0].text, "OK");
  assert.ok(frames.some(frame => frame && /anyrouter\/gemini-fixture/.test(frame) && /waiting headers/.test(frame) && /proxy 1\/1/.test(frame)));
  assert.equal(frames.at(-1), undefined);
  assert.ok(frames.every(frame => !frame || !frame.includes("OK")), "status text must not contain model output");
});

test("per-route terminal error keeps each proxy phase, code and elapsed time while redacting secrets", async () => {
  const one = await proxy((_req, res) => res.destroy());
  const two = await proxy((_req, res) => res.destroy());
  configure({ urls: [one, two] });
  const { output } = await run(extensionHarness().registration);
  assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /All 2 configured proxies failed before response headers/);
  assert.match(output.errorMessage, /proxy 1\/2 http:\/\/127\.0\.0\.1:\d+: (connect|transport)/);
  assert.match(output.errorMessage, /proxy 2\/2/);
  assert.match(output.errorMessage, /attempt 1/);
  assert.match(output.errorMessage, /\d+ms/);
  assert.doesNotMatch(output.errorMessage, /fixture-only-secret/);
});

test("total wait budget bounds retries across dead proxies and names its limit", async () => {
  const first = await proxy((_req, res) => res.destroy());
  const second = await proxy((_req, res) => res.destroy());
  configure({ urls: [first, second], retry: 20, totalWaitTimeoutMs: 200 });
  const startedAt = performance.now();
  const { output } = await run(extensionHarness().registration);
  const elapsed = performance.now() - startedAt;
  assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /Total wait budget exhausted/);
  assert.match(output.errorMessage, /limit 200ms/);
  assert.ok(elapsed < 5000, `budget should stop retries promptly, took ${Math.round(elapsed)}ms`);
});

test("first streamed delta releases the budget so a slow completion still finishes", async () => {
  const upstream = await proxy((_req, res) => {
    res.setHeader("content-type", "text/event-stream");
    res.write(frame({ candidates: [{ content: { parts: [{ text: "OK" }] } }] }));
    res.flushHeaders();
    setTimeout(() => res.end(frame({ candidates: [{ content: { parts: [{ text: "!" }] }, finishReason: "STOP" }] })), 500);
  });
  configure({ urls: [upstream], totalWaitTimeoutMs: 150, mode: "sse" });
  const { output } = await run(extensionHarness().registration);
  assert.equal(output.stopReason, "stop");
  assert.match(output.content.map((part: any) => part.text ?? "").join(""), /OK/);
});

test("operator cancellation during the wait stays aborted instead of becoming a budget error", async () => {
  const upstream = await proxy(() => { /* never send headers */ });
  configure({ urls: [upstream], totalWaitTimeoutMs: 30000 });
  const controller = new AbortController();
  const pending = run(extensionHarness().registration, controller.signal);
  await wait(150);
  controller.abort(new Error("operator cancelled"));
  const { output } = await pending;
  assert.equal(output.stopReason, "aborted");
  assert.doesNotMatch(output.errorMessage ?? "", /Total wait budget/);
});

test("invalid budget configuration is rejected and leaves the provider unregistered", () => {
  configure({ urls: ["http://127.0.0.1:1"], totalWaitTimeoutMs: 0 });
  const errors: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  try {
    let registration: any;
    extension({ registerProvider: (_name: string, value: unknown) => { registration = value; } } as any);
    assert.equal(registration, undefined, "invalid config must not register a usable provider");
  } finally {
    console.error = original;
  }
  assert.match(errors.join("\n"), /totalWaitTimeoutMs/);
});
