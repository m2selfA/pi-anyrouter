import assert from "node:assert/strict";
import test from "node:test";
import { classifyTransportFailure, collectFailureDetails, failedTransportAttempt, redactNetworkText, safeProxyAddress, summarizeTransportAttempts } from "../src/transport-errors.js";

const failure = (code: string, message = "connection failed") => Object.assign(new Error(message), { code });
for (const [code, phase] of [["ENOTFOUND", "dns"], ["EAI_AGAIN", "dns"], ["UND_ERR_SOCKS5_AUTH_REJECTED", "proxy-connect"], ["ECONNREFUSED", "connect"], ["ENETUNREACH", "connect"], ["UND_ERR_CONNECT_TIMEOUT", "connect"], ["UND_ERR_HEADERS_TIMEOUT", "headers"], ["CERT_HAS_EXPIRED", "tls"], ["EPROTO", "transport"], ["UND_ERR_SOCKET", "transport"]]) {
  test(`transport classification ${code} is bounded to available evidence`, () => assert.equal(classifyTransportFailure(failure(code)), phase));
}
test("TLS handshake text and proxy CONNECT status are classified without fabricating a network diagnosis", () => {
  assert.equal(classifyTransportFailure(failure("EPROTO", "SSL alert handshake failure")), "tls");
  assert.equal(classifyTransportFailure(new Error("Proxy response (407)")), "proxy-connect");
  assert.equal(classifyTransportFailure(new Error("opaque"), true), "headers");
});
test("nested causes, cycles and AggregateError retain distinct error codes", () => {
  const inner = new AggregateError([failure("ECONNREFUSED"), failure("ENETUNREACH")], "failed routes");
  const outer = new TypeError("fetch failed", { cause: inner }); (inner as any).cause = outer;
  assert.deepEqual(collectFailureDetails(outer).codes.sort(), ["ECONNREFUSED", "ENETUNREACH"]);
  let deep: Error = failure("END", "end"); for (let i = 0; i < 80; i++) deep = new Error(`layer ${i}`, { cause: deep });
  assert.equal(collectFailureDetails(deep).messages.length, 32);
});
test("network details remove literal and encoded proxy passwords, URL userinfo and API secrets", () => {
  const proxy = "http://user:secret%40value@proxy.example:1080/";
  const message = `${proxy} secret@value secret%40value socks5://other:password@host:1080 Bearer token-value key-value`;
  const safe = redactNetworkText(message, [proxy], ["key-value"]);
  assert.doesNotMatch(safe, /secret|password|user:|other:|token-value|key-value/);
  assert.equal(safeProxyAddress(proxy), "http://proxy.example:1080");
  assert.equal(safeProxyAddress("socks5://user:password@host:1080"), "socks5://host:1080");
});
test("per-route errors retain route, phase, all causes and elapsed time", () => {
  const item = failedTransportAttempt(new TypeError("fetch failed", { cause: failure("ECONNREFUSED", "refused") }), { attempt: 2, route: { kind: "proxy", index: 1, count: 2 }, proxyUrl: "http://user:password@proxy:1080", elapsedMs: 12.6 });
  assert.deepEqual(item.codes, ["ECONNREFUSED"]); assert.equal(item.phase, "connect"); assert.equal(item.elapsedMs, 13); assert.equal(item.attempt, 2); assert.equal(item.address, "http://proxy:1080");
  assert.match(item.message!, /fetch failed; refused/);
  const text = summarizeTransportAttempts([item, { ...item, route: { ...item.route, index: 2 }, elapsedMs: 1000, phase: "headers", codes: [] }]);
  assert.match(text, /proxy 1\/2.*ECONNREFUSED.*13ms.*attempt 2/); assert.match(text, /proxy 2\/2.*headers.*1000ms/); assert.doesNotMatch(text, /password|user:/);
});
test("error messages and summary size stay bounded for adversarial failures", () => {
  const item = failedTransportAttempt(new Error("x".repeat(20000)), { attempt: 1, route: { kind: "direct", index: 1, count: 1 }, elapsedMs: -5 });
  assert.equal(item.message!.length, 600); assert.equal(item.elapsedMs, 0); assert.equal(summarizeTransportAttempts(Array(100).fill(item)).split("; ").length, 2);
});
