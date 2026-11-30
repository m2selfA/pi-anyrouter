import { setTimeout as delay } from "node:timers/promises";
import { fetchWithProxy, ProxyTransportError, writeDebugFile } from "./http.js";
import { updateRequestProgress } from "./request-progress.js";
import type { FetchInit, RetryConfig } from "./types.js";

export const DEFAULT_RETRY_CONFIG: Readonly<RetryConfig> = Object.freeze({
  maxRetries: 10,
  initialDelayMs: 1000,
  maxDelayMs: 30000,
  backoffMultiplier: 2,
  jitter: true,
});

export function resolveRetryConfig(value: unknown = {}): RetryConfig {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("retry must be an object.");
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!Object.hasOwn(DEFAULT_RETRY_CONFIG, key)) throw new Error(`Unknown retry option: ${key}`);
  }
  const resolved = { ...DEFAULT_RETRY_CONFIG, ...raw } as RetryConfig;
  const override = process.env.PI_ANYROUTER_CC_MAX_RETRIES;
  if (override !== undefined) {
    if (!/^\d+$/.test(override.trim())) throw new Error("PI_ANYROUTER_CC_MAX_RETRIES must be an integer from 0 to 1000.");
    resolved.maxRetries = Number(override);
  }
  for (const [key, max] of [
    ["maxRetries", 1000],
    ["initialDelayMs", 300000],
    ["maxDelayMs", 300000],
  ] as const) {
    const number = resolved[key];
    if (!Number.isInteger(number) || number < 0 || number > max) throw new Error(`retry.${key} must be an integer from 0 to ${max}.`);
  }
  if (!Number.isFinite(resolved.backoffMultiplier) || resolved.backoffMultiplier < 1 || resolved.backoffMultiplier > 10) {
    throw new Error("retry.backoffMultiplier must be a number from 1 to 10.");
  }
  if (typeof resolved.jitter !== "boolean") throw new Error("retry.jitter must be a boolean.");
  if (resolved.maxDelayMs < resolved.initialDelayMs) throw new Error("retry.maxDelayMs must be at least initialDelayMs.");
  return resolved;
}

const TRANSIENT_STATUSES = new Set([408, 409, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

export class RetryableRequestError extends Error {}

export class UnsupportedStreamResponseError extends Error {}

export class HttpRequestError extends Error {
  readonly retryAfterMs: number | undefined;
  constructor(
    readonly status: number,
    body: string,
    headers: Headers,
  ) {
    super(`HTTP ${status}${body ? `: ${body}` : ""}`);
    const milliseconds = headers.get("retry-after-ms");
    const seconds = headers.get("retry-after");
    if (milliseconds !== null && /^\d+(?:\.\d+)?$/.test(milliseconds.trim())) this.retryAfterMs = Number(milliseconds);
    else if (seconds !== null) {
      const wait = /^\d+(?:\.\d+)?$/.test(seconds.trim()) ? Number(seconds) * 1000 : Date.parse(seconds) - Date.now();
      if (Number.isFinite(wait)) this.retryAfterMs = Math.max(0, wait);
    }
  }
}

export function isRetryableFailure(error: unknown) {
  return error instanceof HttpRequestError ? TRANSIENT_STATUSES.has(error.status) : error instanceof RetryableRequestError;
}

export function upstreamStreamError(error: any, fallback: string): Error {
  const message = String(error?.message || fallback);
  const code = error?.type || error?.code;
  return ["overloaded_error", "rate_limit_error", "rate_limit_exceeded", "server_error", "api_error", "server_overloaded"].includes(code)
    ? new RetryableRequestError(message)
    : new Error(message);
}

// Only transport failures are classified here; payload/callback/programming errors are never retried.
export async function fetchForRetry(url: string, init: FetchInit) {
  try {
    return await fetchWithProxy(url, init);
  } catch (error) {
    if (error instanceof ProxyTransportError || (error instanceof TypeError && /fetch failed|failed to fetch/i.test(error.message))) {
      throw new RetryableRequestError(error.message, { cause: error });
    }
    throw error;
  }
}

export async function readResponseText(response: Response) {
  try {
    return await response.text();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    if (!response.ok) throw new HttpRequestError(response.status, "Response body interrupted", response.headers);
    throw new RetryableRequestError("Response body interrupted", { cause: error });
  }
}

export async function readStreamChunk(reader: ReadableStreamDefaultReader<Uint8Array>) {
  try {
    return await reader.read();
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") throw error;
    throw new RetryableRequestError("Stream connection interrupted", { cause: error });
  }
}

export async function withRequestRetries<T>(
  retry: RetryConfig,
  operation: (attempt: number) => Promise<T>,
  context: { signal?: AbortSignal; canRetry?: () => boolean; onRetry?: () => void; modelId: string },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    context.signal?.throwIfAborted();
    updateRequestProgress({ phase: "preparing", attempt: attempt + 1, maxAttempts: retry.maxRetries + 1, retryAt: undefined, route: undefined });
    try {
      const result = await operation(attempt);
      context.signal?.throwIfAborted();
      return result;
    } catch (error) {
      // Prefer the structured cancellation reason (a wait budget or operator abort) over the
      // transport's generic AbortError text so the terminal error stays actionable.
      if (context.signal?.aborted) throw context.signal.reason ?? error;
      if (error instanceof Error && error.name === "AbortError") throw error;
      if (!isRetryableFailure(error) || context.canRetry?.() === false) throw error;
      if (attempt >= retry.maxRetries) {
        if (attempt > 0 && error instanceof Error) error.message += ` (retries exhausted after ${attempt + 1} attempts)`;
        throw error;
      }
      const serverDelay = error instanceof HttpRequestError ? error.retryAfterMs : undefined;
      // Do not retry earlier than the server requests, or exceed the configured wait cap.
      if (serverDelay !== undefined && serverDelay > retry.maxDelayMs) throw error;
      const baseDelay = Math.min(retry.maxDelayMs, retry.initialDelayMs === 0 ? 0 : retry.initialDelayMs * retry.backoffMultiplier ** attempt);
      const backoff = retry.jitter ? baseDelay * (0.5 + Math.random() * 0.5) : baseDelay;
      const waitMs = Math.ceil(Math.max(backoff, serverDelay || 0));
      const reason = error instanceof HttpRequestError ? `HTTP ${error.status}` : "transient upstream failure";
      console.warn(`[anyrouter] ${reason}; retry ${attempt + 1}/${retry.maxRetries} in ${waitMs}ms`);
      writeDebugFile("error", context.modelId, undefined, { phase: "retry", retry: attempt + 1, maxRetries: retry.maxRetries, delayMs: waitMs, reason });
      updateRequestProgress({ phase: "retry", attempt: attempt + 2, retryAt: performance.now() + waitMs });
      try {
        await delay(waitMs, undefined, { signal: context.signal });
      } catch (backoffError) {
        // A cancellation during backoff happens outside the operation try block above;
        // keep the structured reason instead of the timer's generic AbortError text.
        if (context.signal?.aborted) throw context.signal.reason ?? backoffError;
        throw backoffError;
      }
      context.onRetry?.();
    }
  }
}
