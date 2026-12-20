import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, afterEach } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-transcript-integration-"));
const configPath = join(directory, "anyrouter.json");
const envNames = [
  "PI_ANYROUTER_CC_CONFIG",
  "PI_ANYROUTER_CC_API_KEY",
  "PI_ANYROUTER_CC_BASE_URL",
  "PI_ANYROUTER_CC_MAX_RETRIES",
  "PI_ANYROUTER_CC_STREAM_MODE",
  "NO_PROXY",
];
const oldEnv = envNames.map((name) => process.env[name]);
process.env.PI_ANYROUTER_CC_CONFIG = configPath;
for (const name of envNames.slice(1, 4)) delete process.env[name];
process.env.NO_PROXY = "*";
process.env.PI_ANYROUTER_CC_STREAM_MODE = "force";

after(() => {
  envNames.forEach((name, index) => {
    if (oldEnv[index] === undefined) delete process.env[name];
    else process.env[name] = oldEnv[index];
  });
  rmSync(directory, { recursive: true, force: true });
});

const { default: extension } = await import("../src/index.js");
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

test("streams Pi 1.x transcript system prompt and fabric_exec loadout through Gemini cc-format", async () => {
  let capturedBody: any;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("content-type", "text/event-stream");
      const frames = [
        { type: "message_start", message: { id: "msg_1", usage: { input_tokens: 10, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_fab_1", name: "Fabric_exec", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"code":"return 42"}' } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } },
        { type: "message_stop" },
      ]
        .map((payload) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`)
        .join("");
      res.end(frames);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "fixture-key",
      retry: { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, jitter: false },
      models: [{ id: "gemini-4-neon-cc-format" }],
    }),
  );

  let registration: any;
  extension({ registerProvider: (_name: string, value: unknown) => { registration = value; }, on: () => {} } as any);
  const model = {
    ...registration.models.find((m: any) => m.id === "gemini-4-neon-cc-format"),
    provider: "anyrouter",
    baseUrl: registration.baseUrl,
  };
  const stream = registration.streamSimple(model, {
    messages: [
      {
        role: "system",
        content: "Full Pi 1.10 system prompt",
        sections: { tools: "Available tools: fabric_exec" },
        toolsAdded: [
          {
            name: "fabric_exec",
            description: "Execute TypeScript via Fabric",
            parameters: {
              type: "object",
              properties: { code: { type: "string" } },
              required: ["code"],
              additionalProperties: false,
            },
          },
        ],
      },
      { role: "user", content: "hi" },
      { role: "user", content: [{ type: "text", text: "Proxy contract: call extensions.experiment inside fabric_exec." }] },
    ],
  } as any);
  const output = await stream.result();

  assert.ok(capturedBody);
  assert.equal(capturedBody.tools.length, 1);
  assert.equal(capturedBody.tools[0].name, "Fabric_exec");
  assert.equal(capturedBody.tools[0].input_schema.additionalProperties, false);
  assert.match(capturedBody.system[2].text, /Full Pi 1\.10 system prompt/);
  assert.match(capturedBody.system[2].text, /Available tools: fabric_exec/);
  assert.deepEqual(capturedBody.messages, [
    { role: "user", content: "hi\n\nProxy contract: call extensions.experiment inside fabric_exec." },
  ]);
  assert.equal(output.stopReason, "toolUse");
  assert.equal(output.content[0].type, "toolCall");
  assert.equal(output.content[0].name, "fabric_exec");
  assert.deepEqual(output.content[0].arguments, { code: "return 42" });
});

test("streams Pi 1.x transcript system prompt and tool deltas through Codex Responses Lite", async () => {
  let capturedBody: any;
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.setHeader("content-type", "text/event-stream");
      const frames = [
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "fabric_exec", arguments: "" } },
        { type: "response.function_call_arguments.delta", output_index: 0, delta: '{"code":"return 7"}' },
        { type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "fabric_exec", arguments: '{"code":"return 7"}' } },
        { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 } } },
      ]
        .map((payload) => `event: ${payload.type}\ndata: ${JSON.stringify(payload)}\n\n`)
        .join("");
      res.end(frames);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as any).port;
  writeFileSync(
    configPath,
    JSON.stringify({
      baseUrl: `http://127.0.0.1:${port}`,
      apiKey: "fixture-key",
      retry: { maxRetries: 0, initialDelayMs: 0, maxDelayMs: 0, backoffMultiplier: 1, jitter: false },
      models: [{ id: "gpt-6-astra" }],
    }),
  );

  let registration: any;
  extension({ registerProvider: (_name: string, value: unknown) => { registration = value; }, on: () => {} } as any);
  const model = {
    ...registration.models.find((m: any) => m.id === "gpt-6-astra"),
    provider: "anyrouter",
    baseUrl: registration.baseUrl,
  };
  const stream = registration.streamSimple(model, {
    messages: [
      {
        role: "system",
        content: "Codex Pi 1.10 system",
        sections: { env: "Windows" },
        toolsAdded: [
          {
            name: "fabric_exec",
            description: "Execute TypeScript via Fabric",
            parameters: { type: "object", properties: { code: { type: "string" } }, required: ["code"] },
          },
        ],
      },
      { role: "user", content: "run 7" },
    ],
  } as any);
  const output = await stream.result();

  assert.ok(capturedBody);
  assert.equal(capturedBody.input[0].role, "developer");
  assert.match(capturedBody.input[0].content[0].text, /Codex Pi 1.10 system/);
  assert.match(capturedBody.input[0].content[0].text, /Windows/);
  assert.deepEqual(capturedBody.tools.map((t: any) => t.name), ["fabric_exec"]);
  assert.equal(output.stopReason, "toolUse");
  assert.equal(output.content[0].type, "toolCall");
  assert.equal(output.content[0].name, "fabric_exec");
  assert.deepEqual(output.content[0].arguments, { code: "return 7" });
});
