import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { currentRequestAttempt, updateRequestProgress } from "./request-progress.js";
import { failedTransportAttempt, summarizeTransportAttempts, type TransportAttempt } from "./transport-errors.js";
import { DEBUG_DIR, DEBUG_ENABLED, type FetchInit, type Json, type ProxyConfig } from "./types.js";

// ── Headers ─────────────────────────────────────────────────────────────────

export function redactHeaders(headers: Record<string, string>) {
  const redacted = { ...headers };
  if (redacted.authorization) redacted.authorization = "Bearer ***";
  if (redacted["x-api-key"]) redacted["x-api-key"] = "***";
  if (redacted["x-goog-api-key"]) redacted["x-goog-api-key"] = "***";
  return redacted;
}

// ── Proxy ───────────────────────────────────────────────────────────────────

const PROXY_AGENTS = new Map<string, ProxyAgent>();

function hostMatchesNoProxy(hostname: string, pattern: string) {
  const item = pattern.trim().toLowerCase();
  if (!item) return false;
  if (item === "*") return true;
  const host = hostname.toLowerCase();
  if (item.startsWith(".")) return host === item.slice(1) || host.endsWith(item);
  return host === item || host.endsWith(`.${item}`);
}

function getProxyUrl(url: string) {
  const parsed = new URL(url);
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (noProxy.split(",").some((item) => hostMatchesNoProxy(parsed.hostname, item))) return undefined;
  if (parsed.protocol === "https:") return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  return process.env.HTTP_PROXY || process.env.http_proxy;
}

function getProxyAgent(proxyUrl: string) {
  let agent = PROXY_AGENTS.get(proxyUrl);
  if (!agent) {
    agent = new ProxyAgent(proxyUrl);
    PROXY_AGENTS.set(proxyUrl, agent);
  }
  return agent;
}

const proxyContext = new AsyncLocalStorage<ProxyConfig>();

export function withProxyConfig<T>(config: ProxyConfig, operation: () => T): T {
  return proxyContext.run(config, operation);
}

export function resolveProxyConfig(value: unknown = {}): ProxyConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("proxy must be an object.");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) if (key !== "urls" && key !== "headerTimeoutMs") throw new Error(`Unknown proxy option: ${key}`);
  const headerTimeoutMs = raw.headerTimeoutMs === undefined ? 30000 : raw.headerTimeoutMs;
  if (!Number.isInteger(headerTimeoutMs) || (headerTimeoutMs as number) < 1 || (headerTimeoutMs as number) > 300000) {
    throw new Error("proxy.headerTimeoutMs must be an integer from 1 to 300000.");
  }
  let urls: string[] | undefined;
  if (raw.urls !== undefined) {
    if (!Array.isArray(raw.urls)) throw new Error("proxy.urls must be an array of proxy URLs.");
    urls = raw.urls.map((value, index) => {
      try {
        if (typeof value !== "string" || !value.trim()) throw new Error();
        const url = new URL(value);
        if (
          !["http:", "https:", "socks5:", "socks:"].includes(url.protocol) ||
          !url.hostname ||
          (url.pathname && url.pathname !== "/") ||
          url.search ||
          url.hash
        )
          throw new Error();
        decodeURIComponent(url.username);
        decodeURIComponent(url.password);
        return url.toString();
      } catch {
        throw new Error(`proxy.urls[${index}] must be a valid HTTP, HTTPS or SOCKS5 proxy URL without a path, query or fragment.`);
      }
    });
    urls = [...new Set(urls)];
  }
  return { urls, headerTimeoutMs: headerTimeoutMs as number };
}

export class ProxyTransportError extends Error {
  /** Every route attempted before this terminal error, including phase and elapsed time. */
  attempts?: TransportAttempt[];
}

function failureDetails(error: unknown) {
  const codes: string[] = [];
  const messages: string[] = [];
  const seen = new Set<unknown>();
  const pending: unknown[] = [error];
  while (pending.length && seen.size < 32) {
    const item = pending.pop();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const value = item as { code?: string; message?: string; cause?: unknown; errors?: unknown[] };
    if (typeof value.code === "string") codes.push(value.code);
    if (typeof value.message === "string") messages.push(value.message);
    if (value.cause) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors);
  }
  return { codes, messages };
}

const TRANSPORT_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function requestSecrets(init?: FetchInit) {
  const headers = init?.headers;
  if (!headers || typeof headers !== "object") return [];
  const read = (name: string) => {
    const getter = (headers as { get?: (key: string) => string | null }).get;
    if (typeof getter === "function") return getter.call(headers, name) ?? undefined;
    const record = headers as Record<string, unknown>;
    const key = Object.keys(record).find((candidate) => candidate.toLowerCase() === name);
    const value = key === undefined ? undefined : record[key];
    return typeof value === "string" ? value : undefined;
  };
  return ["authorization", "x-api-key", "x-goog-api-key"].map(read).filter((value): value is string => !!value);
}

async function observeRoute(route: { kind: "direct" | "environment" | "proxy"; index: number; count: number }, operation: () => Promise<Response>) {
  updateRequestProgress({ phase: "headers", route, retryAt: undefined });
  const response = await operation();
  updateRequestProgress({ phase: "body", route });
  return response;
}

function terminalTransportError(attempts: TransportAttempt[], message: string, cause?: unknown) {
  const error = new ProxyTransportError(message, cause === undefined ? undefined : { cause });
  error.attempts = attempts;
  return error;
}

export async function fetchWithProxy(url: string, init: FetchInit, config = proxyContext.getStore()): Promise<Response> {
  // Preserve the legacy environment/NO_PROXY behavior when no explicit list exists.
  if (config?.urls === undefined) {
    const proxyUrl = getProxyUrl(url);
    if (!proxyUrl) return observeRoute({ kind: "direct", index: 1, count: 1 }, () => fetch(url, init));
    return observeRoute(
      { kind: "environment", index: 1, count: 1 },
      () => undiciFetch(url, { ...init, dispatcher: getProxyAgent(proxyUrl) } as any) as unknown as Promise<Response>,
    );
  }
  if (config.urls.length === 0) return observeRoute({ kind: "direct", index: 1, count: 1 }, () => fetch(url, init));
  const attempts: TransportAttempt[] = [];
  const proxyUrls = config.urls;
  // All plugin bodies are serialized strings; never replay a consumed stream body.
  if (init?.body != null && typeof init.body !== "string") throw new Error("Configured proxy failover requires a serialized string request body.");
  for (let index = 0; index < config.urls.length; index++) {
    init?.signal?.throwIfAborted();
    const route = { kind: "proxy" as const, index: index + 1, count: config.urls.length };
    const startedAt = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("Proxy response-header timeout")), config.headerTimeoutMs);
    const signal = init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal;
    try {
      // The timer covers connection + response headers only. Caller cancellation remains linked during body consumption.
      return await observeRoute(
        route,
        () => undiciFetch(url, { ...init, signal, dispatcher: getProxyAgent(proxyUrls[index]) } as any) as unknown as Promise<Response>,
      );
    } catch (error) {
      if (init?.signal?.aborted) throw init.signal.reason;
      attempts.push(
        failedTransportAttempt(error, {
          attempt: currentRequestAttempt(),
          route,
          proxyUrl: proxyUrls[index],
          elapsedMs: performance.now() - startedAt,
          headerTimerExpired: controller.signal.aborted,
          proxyUrls,
          secrets: requestSecrets(init),
        }),
      );
      const { codes, messages } = failureDetails(error);
      if (codes.some((code) => /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/.test(code))) {
        throw terminalTransportError(attempts, "Proxy route failed TLS certificate verification; no proxy failover performed.", error);
      }
      const proxyHandshake = messages.some((message) => /Proxy response [(][0-9]+[)]|Proxy Authentication Required [(]407[)]/.test(message));
      if (!controller.signal.aborted && !codes.some((code) => TRANSPORT_CODES.has(code) || code.startsWith("UND_ERR_SOCKS5_")) && !proxyHandshake) throw error;
      if (index === config.urls.length - 1)
        throw terminalTransportError(
          attempts,
          `All ${config.urls.length} configured proxies failed before response headers. ${summarizeTransportAttempts(attempts)}`,
          error,
        );
      console.warn(
        `[anyrouter] proxy ${index + 1}/${config.urls.length} unavailable; trying proxy ${index + 2}/${config.urls.length}: ${summarizeTransportAttempts(attempts)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }
  throw new ProxyTransportError(`No configured proxy could complete the request. ${summarizeTransportAttempts(attempts)}`);
}

// ── Debug ───────────────────────────────────────────────────────────────────

export function writeDebugFile(kind: "request" | "response" | "error", modelId: string, requestId: string | undefined, payload: Json) {
  if (!DEBUG_ENABLED) return;
  mkdirSync(DEBUG_DIR, { recursive: true });
  const safeModel = modelId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const safeRequestId = (requestId || "no-request-id").replace(/[^a-zA-Z0-9._-]+/g, "_");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const path = join(DEBUG_DIR, `${timestamp}-${safeModel}-${safeRequestId}-${kind}.json`);
  writeFileSync(path, JSON.stringify(payload, null, 2), "utf8");
}
