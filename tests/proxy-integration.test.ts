import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-proxy-integration-"));
const configPath = join(directory, "anyrouter.json");
const names = ["PI_ANYROUTER_CC_CONFIG", "PI_ANYROUTER_CC_API_KEY", "PI_ANYROUTER_CC_BASE_URL", "PI_ANYROUTER_CC_MAX_RETRIES", "PI_ANYROUTER_CC_STREAM_MODE", "NO_PROXY"];
const old = names.map(name => process.env[name]);
process.env.PI_ANYROUTER_CC_CONFIG = configPath;
for (const name of names.slice(1, 4)) delete process.env[name];
process.env.NO_PROXY = "*";
after(() => {
  names.forEach((name, i) => { if (old[i] === undefined) delete process.env[name]; else process.env[name] = old[i]; });
  rmSync(directory, { recursive: true, force: true });
});
const { default: extension } = await import("../src/index.js");
const servers: Server[] = [];
async function proxy(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(error => { res.destroy(error); }); });
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return `http://127.0.0.1:${(server.address() as any).port}`;
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
});
const frame = (x: unknown) => `data: ${JSON.stringify(x)}\n\n`;
const google = { candidates: [{ content: { parts: [{ text: "OK" }] }, finishReason: "STOP" }] };
function reply(res: ServerResponse, id: string, mode: string) {
  if (id.startsWith("gemini")) {
    res.setHeader("content-type", mode === "sse" ? "text/event-stream" : "application/json");
    res.end(mode === "sse" ? frame(google) : JSON.stringify(google)); return;
  }
  if (id.startsWith("claude") && mode === "json") {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: "fixture", content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 2, output_tokens: 1 } })); return;
  }
  res.setHeader("content-type", "text/event-stream");
  if (id.startsWith("gpt")) {
    res.end(frame({ type: "response.output_item.added", output_index: 0, item: { type: "message" } }) + frame({ type: "response.output_text.delta", output_index: 0, delta: "OK" }) + frame({ type: "response.completed", response: { id: "fixture", usage: { input_tokens: 2, output_tokens: 1 } } }));
  } else {
    res.end(frame({ type: "message_start", message: { id: "fixture", usage: { input_tokens: 2 } } }) + frame({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }) + frame({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }) + frame({ type: "content_block_stop", index: 0 }) + frame({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } }) + frame({ type: "message_stop" }));
  }
}
function configure(urls: string[], id: string, mode: string, maxRetries = 0) {
  process.env.PI_ANYROUTER_CC_STREAM_MODE = mode === "json" ? "off" : "force";
  writeFileSync(configPath, JSON.stringify({ baseUrl: "http://model-endpoint.invalid", apiKey: "fixture-only-secret", geminiMode: mode === "sse" ? "sse" : "json", proxy: { urls, headerTimeoutMs: 1000 }, retry: { maxRetries, initialDelayMs: 0, maxDelayMs: 0, jitter: false }, models: [{ id }] }));
}
function registration() {
  let result: any;
  extension({ registerProvider: (_name: string, value: unknown) => { result = value; } } as any);
  assert.ok(result); return result;
}
async function run(reg: any, id: string, signal?: AbortSignal) {
  const model = { ...reg.models[0], provider: "anyrouter", baseUrl: reg.baseUrl };
  const stream = reg.streamSimple(model, { messages: [{ role: "user", content: "Reply OK", timestamp: 1 }] }, { signal });
  const events: string[] = []; for await (const event of stream) events.push(event.type);
  return { events, output: await stream.result() };
}
for (const [id, mode, route] of [["claude-fixture", "json", "/v1/messages?beta=true"], ["claude-fixture", "sse", "/v1/messages?beta=true"], ["gpt-fixture", "sse", "/v1/responses"], ["gemini-fixture", "json", "/v1beta/models/gemini-fixture:generateContent"], ["gemini-fixture", "sse", "/v1beta/models/gemini-fixture:streamGenerateContent?alt=sse"]]) {
  test(`${id}/${mode}: provider uses shared ordered proxies despite NO_PROXY=*`, async () => {
    let firstCalls = 0; const received: any[] = [];
    const first = await proxy((_req, res) => { firstCalls++; res.destroy(); });
    const second = await proxy(async (req, res) => {
      let body = ""; for await (const part of req) body += part;
      received.push({ url: req.url, body, key: req.headers["x-goog-api-key"] ?? req.headers["x-api-key"] ?? req.headers.authorization }); reply(res, id, mode);
    });
    configure([first, second], id, mode);
    const { events, output } = await run(registration(), id);
    assert.equal(firstCalls, 1); assert.equal(received.length, 1);
    assert.equal(received[0].url, `http://model-endpoint.invalid${route}`);
    assert.match(received[0].key, /fixture-only-secret/);
    assert.equal(output.stopReason, "stop"); assert.equal(output.content[0].text, "OK");
    assert.equal(events.filter(x => x === "start").length, 1);
    assert.deepEqual(events.filter(x => x === "done" || x === "error"), ["done"]);
  });
}
test("provider rereads Gemini mode and proxy list without re-registering", async () => {
  const calls: string[] = [];
  const first = await proxy((req, res) => { calls.push(`json:${req.url}`); reply(res, "gemini-fixture", "json"); });
  const second = await proxy((req, res) => { calls.push(`sse:${req.url}`); reply(res, "gemini-fixture", "sse"); });
  configure([first], "gemini-fixture", "json"); const reg = registration();
  assert.equal((await run(reg, "gemini-fixture")).output.stopReason, "stop");
  configure([second], "gemini-fixture", "sse");
  assert.equal((await run(reg, "gemini-fixture")).output.stopReason, "stop");
  assert.deepEqual(calls, ["json:http://model-endpoint.invalid/v1beta/models/gemini-fixture:generateContent", "sse:http://model-endpoint.invalid/v1beta/models/gemini-fixture:streamGenerateContent?alt=sse"]);
});
test("retry budget permits a bounded number of entire proxy traversals", async () => {
  const counts = [0, 0];
  const urls = await Promise.all(counts.map((_, i) => proxy((_req, res) => { counts[i]++; res.destroy(); })));
  configure(urls, "gemini-fixture", "json", 1);
  const { events, output } = await run(registration(), "gemini-fixture");
  assert.deepEqual(counts, [2, 2]); assert.equal(output.stopReason, "error");
  assert.match(output.errorMessage, /All 2 configured proxies failed.*exhausted after 2 attempts/);
  assert.deepEqual(events.filter(x => x === "done" || x === "error"), ["error"]);
});
test("no proxy switching or retry once Gemini streamed content is exposed", async () => {
  let firstCalls = 0, later = 0;
  const first = await proxy((_req, res) => { firstCalls++; res.setHeader("content-type", "text/event-stream"); res.end(frame({ candidates: [{ content: { parts: [{ text: "partial" }] } }] })); });
  const second = await proxy((_req, res) => { later++; reply(res, "gemini-fixture", "sse"); });
  configure([first, second], "gemini-fixture", "sse", 2);
  const { output } = await run(registration(), "gemini-fixture");
  assert.equal(output.stopReason, "error"); assert.equal(output.content[0].text, "partial");
  assert.equal(firstCalls, 1); assert.equal(later, 0);
});
