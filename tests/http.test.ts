import assert from "node:assert/strict";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { readFileSync } from "node:fs";
import { createServer as createNetServer, type Socket } from "node:net";
import test, { afterEach } from "node:test";
import { fetchWithProxy, ProxyTransportError, redactHeaders, resolveProxyConfig, withProxyConfig } from "../src/http.js";
import { updateRequestProgress, withRequestProgress } from "../src/request-progress.js";

const servers: Server[] = [];
async function serve(handler: RequestListener) {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  return { server, url: `http://127.0.0.1:${(server.address() as any).port}` };
}
afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve());
  })));
});
const target = "http://upstream.invalid/v1/test";
const init = { method: "POST", body: '{"stable":true}', headers: { "content-type": "application/json", authorization: "Bearer fixture-key" } };
const config = (urls: string[], headerTimeoutMs = 1000) => resolveProxyConfig({ urls, headerTimeoutMs });

test("proxy configuration validates, normalizes and deduplicates URLs without leaking credentials", () => {
  assert.deepEqual(resolveProxyConfig(), { urls: undefined, headerTimeoutMs: 30000 });
  assert.deepEqual(config([]).urls, []);
  assert.deepEqual(config(["http://127.0.0.1:10808", "http://127.0.0.1:10808/"]).urls, ["http://127.0.0.1:10808/"]);
  for (const value of [null, [], "http://proxy", { typo: true }, { urls: "http://proxy" }, { headerTimeoutMs: 0 }, { headerTimeoutMs: null }, { headerTimeoutMs: 1.5 }, { headerTimeoutMs: 300001 }]) {
    assert.throws(() => resolveProxyConfig(value));
  }
  for (const url of ["", "not-a-url", "ftp://proxy", "http://secret:password@proxy/path", "http://proxy?secret", "http://proxy#secret", "http://bad%ZZ:secret@proxy"]) {
    assert.throws(() => config([url]), error => {
      assert.match(String(error), /proxy.urls\[0\]/); assert.doesNotMatch(String(error), /password|bad%ZZ/); return true;
    });
  }
});

test("first unavailable proxy falls through to second using real HTTP and the same body", async () => {
  const received: any[] = [];
  const dead = await serve((_req, res) => res.end());
  const unavailable = dead.url;
  await new Promise<void>(resolve => dead.server.close(() => resolve()));
  const next = await serve(async (req, res) => {
    let body = ""; for await (const part of req) body += part;
    received.push({ url: req.url, body, auth: req.headers.authorization });
    res.setHeader("content-type", "application/json"); res.end('{"ok":true}');
  });
  // Keep the header deadline generous: this test covers failover, not timeout behavior,
  // and a loaded machine can delay a local server past the 1s default.
  const response = await fetchWithProxy(target, init, config([unavailable, next.url], 5000));
  assert.deepEqual(await response.json(), { ok: true });
  assert.deepEqual(received, [{ url: target, body: init.body, auth: "Bearer fixture-key" }]);
});

test("header timeout advances once and ignores NO_PROXY when an explicit list exists", async () => {
  let stalled = 0, nextCalls = 0;
  const first = await serve(() => { stalled++; });
  const next = await serve((_req, res) => { nextCalls++; res.end("OK"); });
  const old = process.env.NO_PROXY; process.env.NO_PROXY = "*";
  try {
    const response = await fetchWithProxy(target, init, config([first.url, next.url], 150));
    assert.equal(await response.text(), "OK"); assert.equal(stalled, 1); assert.equal(nextCalls, 1);
  } finally { if (old === undefined) delete process.env.NO_PROXY; else process.env.NO_PROXY = old; }
});

for (const status of [200, 401, 429, 502]) test(`HTTP ${status} response does not cause proxy switching`, async () => {
  let later = 0;
  const first = await serve((_req, res) => { res.writeHead(status); res.end("reply"); });
  const next = await serve((_req, res) => { later++; res.end("unexpected"); });
  const response = await fetchWithProxy(target, init, config([first.url, next.url]));
  assert.equal(response.status, status); assert.equal(await response.text(), "reply"); assert.equal(later, 0);
});

test("caller cancellation before headers never advances to a second proxy", async () => {
  let later = 0; const controller = new AbortController();
  const first = await serve(() => { controller.abort(new Error("operator cancelled")); });
  const next = await serve((_req, res) => { later++; res.end("unexpected"); });
  await assert.rejects(fetchWithProxy(target, { ...init, signal: controller.signal }, config([first.url, next.url])), /operator cancelled/);
  assert.equal(later, 0);
});

test("pre-aborted caller does not open a connection", async () => {
  let calls = 0; const proxy = await serve((_req, res) => { calls++; res.end("unexpected"); });
  await assert.rejects(fetchWithProxy(target, { ...init, signal: AbortSignal.abort() }, config([proxy.url])), { name: "AbortError" });
  assert.equal(calls, 0);
});

test("header timeout stops at headers, allowing a slower response body", async () => {
  let later = 0;
  const first = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" }); res.flushHeaders();
    const timer = setTimeout(() => res.end("slow body"), 180); res.once("close", () => clearTimeout(timer));
  });
  const next = await serve((_req, res) => { later++; res.end("unexpected"); });
  const response = await fetchWithProxy(target, init, config([first.url, next.url], 80));
  assert.equal(await response.text(), "slow body"); assert.equal(later, 0);
});

test("caller cancellation remains attached after headers and partial response", async () => {
  let later = 0; const controller = new AbortController();
  const first = await serve((_req, res) => { res.writeHead(200); res.write("partial"); });
  const next = await serve((_req, res) => { later++; res.end("unexpected"); });
  const response = await fetchWithProxy(target, { ...init, signal: controller.signal }, config([first.url, next.url]));
  const reader = response.body!.getReader(); assert.ok((await reader.read()).value?.length);
  controller.abort(); await assert.rejects(reader.read()); reader.releaseLock(); assert.equal(later, 0);
});

test("interrupted response body is never replayed by the proxy layer", async () => {
  let later = 0;
  const first = await serve((_req, res) => {
    res.writeHead(200, { "content-length": "500" }); res.write("partial");
    const timer = setTimeout(() => res.destroy(), 20); res.once("close", () => clearTimeout(timer));
  });
  const next = await serve((_req, res) => { later++; res.end("unexpected"); });
  const response = await fetchWithProxy(target, init, config([first.url, next.url]));
  await assert.rejects(response.text()); assert.equal(later, 0);
});

test("all failed proxies produce a bounded transport error without direct fallback", async (t) => {
  const direct = t.mock.method(globalThis, "fetch", async () => { throw new Error("direct must not run"); });
  const one = await serve((_req, res) => res.destroy());
  const two = await serve((_req, res) => res.destroy());
  await assert.rejects(fetchWithProxy(target, init, config([one.url, two.url])), error => error instanceof ProxyTransportError && /All 2 configured proxies failed/.test(error.message));
  assert.equal(direct.mock.callCount(), 0);
});

test("per-route attempts report the current retry attempt, not the route position", async () => {
  const one = await serve((_req, res) => res.destroy());
  const two = await serve((_req, res) => res.destroy());
  const error = await withProxyConfig(config([one.url, two.url]), () =>
    withRequestProgress({ provider: "anyrouter", model: "gemini-fixture", maxAttempts: 3 }, async () => {
      updateRequestProgress({ attempt: 3 });
      return fetchWithProxy(target, init);
    }),
  ).catch(value => value);
  assert.ok(error instanceof ProxyTransportError);
  assert.deepEqual(error.attempts.map((item: any) => item.attempt), [3, 3]);
  assert.deepEqual(error.attempts.map((item: any) => item.route.index), [1, 2]);
  assert.match(error.message, /proxy 1\/2 .*\(attempt 3\); proxy 2\/2 .*\(attempt 3\)/);
});
test("terminal proxy error redacts request credentials regardless of header casing or Headers objects", async () => {
  const one = await serve((_req, res) => res.destroy());
  const secrets = ["mixed-case-secret", "plain-secret", "headed-secret"];
  const request = (headers: Record<string, string>) => ({ ...init, headers });
  const cases = [
    request({ "X-Api-Key": secrets[0], Authorization: `Bearer ${secrets[0]}`, "x-goog-api-key": secrets[0] }),
    request({ authorization: `Bearer ${secrets[1]}`, "x-api-key": secrets[1] }),
    { ...init, headers: new Headers({ authorization: `Bearer ${secrets[2]}`, "x-api-key": secrets[2] }) },
  ];
  for (const [index, requestInit] of cases.entries()) {
    await assert.rejects(fetchWithProxy(target, requestInit as any, config([one.url])), error => {
      assert.ok(error instanceof ProxyTransportError);
      assert.match(error.message, /proxy 1\/1/);
      for (const secret of secrets) assert.doesNotMatch(error.message, new RegExp(secret));
      assert.doesNotMatch(error.message, /Bearer\s+[^*\s]/);
      assert.ok(index < cases.length);
      return true;
    });
  }
});
test("explicit empty list selects direct fetch and rejects non-replayable bodies for a pool", async (t) => {
  const direct = t.mock.method(globalThis, "fetch", async () => new Response("direct"));
  assert.equal(await (await fetchWithProxy(target, init, config([]))).text(), "direct");
  assert.equal(direct.mock.callCount(), 1);
  await assert.rejects(fetchWithProxy(target, { body: new ReadableStream() }, config(["http://127.0.0.1:1"])), /serialized string/);
});

test("concurrent request proxy contexts remain isolated across awaits", async () => {
  const first = await serve((_req, res) => res.end("one"));
  const second = await serve((_req, res) => res.end("two"));
  const values = await Promise.all([first, second].map(({url}, i) => withProxyConfig(config([url]), async () => {
    await new Promise(resolve => setTimeout(resolve, i ? 5 : 15));
    return (await fetchWithProxy(target, init)).text();
  })));
  assert.deepEqual(values, ["one", "two"]);
});

test("HTTPS CONNECT failure advances to the next configured proxy", async () => {
  let rejected = 0, accepted = 0;
  const first = await serve((_req, res) => res.end());
  first.server.on("connect", (_req, socket) => { rejected++; socket.end("HTTP/1.1 503 Unavailable\r\n\r\n"); });
  const second = await serve((_req, res) => { accepted++; res.end("OK"); });
  second.server.on("connect", (_req, socket) => { accepted++; socket.end("HTTP/1.1 502 Unavailable\r\n\r\n"); });
  await assert.rejects(fetchWithProxy("https://upstream.invalid/test", init, config([first.url, second.url], 1000)), ProxyTransportError);
  assert.equal(rejected, 1); assert.equal(accepted, 1);
});

test("HTTP proxy authentication rejection switches once and supplies the next proxy credentials", async () => {
  let rejected = 0, accepted = 0;
  const first = await serve((_req, res) => { rejected++; res.writeHead(407); res.end("proxy auth required"); });
  const second = await serve((req, res) => {
    accepted++;
    assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("fixture-user:fixture-pass").toString("base64"));
    assert.equal(req.headers.authorization, "Bearer fixture-key");
    res.end("OK");
  });
  const authenticated = new URL(second.url); authenticated.username = "fixture-user"; authenticated.password = "fixture-pass";
  const response = await fetchWithProxy(target, init, config([first.url, authenticated.toString()]));
  assert.equal(await response.text(), "OK"); assert.equal(rejected, 1); assert.equal(accepted, 1);
});

test("TLS certificate rejection is permanent and never reaches the next proxy", async () => {
  let secureRequests = 0, later = 0;
  const first = createHttpsServer({
    key: readFileSync(new URL("./fixtures/proxy-test-key.pem", import.meta.url)),
    cert: readFileSync(new URL("./fixtures/proxy-test-cert.pem", import.meta.url)),
  }, (_req, res) => { secureRequests++; res.end("untrusted"); });
  servers.push(first);
  await new Promise<void>((resolve, reject) => { first.once("error", reject); first.listen(0, "localhost", resolve); });
  const second = await serve((_req, res) => { later++; res.end("unexpected"); });
  await assert.rejects(fetchWithProxy(target, init, config([`https://localhost:${(first.address() as any).port}`, second.url])), /TLS certificate verification/);
  assert.equal(secureRequests, 0); assert.equal(later, 0);
});

for (const failure of ["auth rejected", "auth failed", "connect rejected"]) {
  test(`SOCKS5 ${failure} advances to an HTTP fallback proxy`, async (t) => {
    const sockets = new Set<Socket>();
    let stage = 0, connections = 0, fallbackCalls = 0;
    const first = createNetServer(socket => {
      connections++; sockets.add(socket); socket.on("close", () => sockets.delete(socket)); socket.on("error", () => {});
      let pending = Buffer.alloc(0);
      socket.on("data", chunk => {
        pending = Buffer.concat([pending, chunk]);
        if (stage === 0) {
          if (pending.length < 2 || pending.length < 2 + pending[1]) return;
          assert.equal(pending[0], 5);
          pending = pending.subarray(2 + pending[1]); stage = 1;
          socket.write(Buffer.from([5, failure === "auth rejected" ? 255 : failure === "auth failed" ? 2 : 0]));
        } else if (stage === 1) {
          if (failure === "auth failed") {
            if (pending.length < 2) return;
            const passOffset = 2 + pending[1];
            if (pending.length <= passOffset || pending.length < passOffset + 1 + pending[passOffset]) return;
            assert.equal(pending[0], 1); stage = 2; socket.write(Buffer.from([1, 1]));
          } else if (failure === "connect rejected") {
            if (pending.length < 5) return;
            const addressBytes = pending[3] === 3 ? 1 + pending[4] : pending[3] === 4 ? 16 : 4;
            if (pending.length < 4 + addressBytes + 2) return;
            assert.equal(pending[0], 5); assert.equal(pending[1], 1); stage = 2;
            socket.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
          }
        }
      });
    });
    t.after(async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => first.close(() => resolve()));
    });
    await new Promise<void>((resolve, reject) => { first.once("error", reject); first.listen(0, "127.0.0.1", resolve); });
    const next = await serve((_req, res) => { fallbackCalls++; res.end("OK"); });
    const credentials = failure === "auth failed" ? "fixture-user:fixture-pass@" : "";
    const response = await fetchWithProxy(target, init, config([`socks5://${credentials}127.0.0.1:${(first.address() as any).port}`, next.url], 2000));
    assert.equal(await response.text(), "OK");
    assert.equal(connections, 1); assert.equal(fallbackCalls, 1);
    assert.equal(stage, failure === "auth rejected" ? 1 : 2);
  });
}

test("API key redaction includes Gemini headers", () => {
  assert.equal(redactHeaders({ "x-goog-api-key": "fixture-key" })["x-goog-api-key"], "***");
});
