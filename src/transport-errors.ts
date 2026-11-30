import type { ProgressRoute } from "./progress.js";

export type TransportPhase = "dns" | "proxy-connect" | "connect" | "tls" | "headers" | "transport";
export type TransportAttempt = {
  attempt: number;
  route: ProgressRoute;
  address?: string;
  elapsedMs: number;
  outcome: "headers" | "failed";
  phase: TransportPhase;
  status?: number;
  codes: string[];
  message?: string;
};

/** Inspect bounded cause/AggregateError trees without trusting their shape. */
export function collectFailureDetails(error: unknown) {
  const codes: string[] = [];
  const messages: string[] = [];
  const pending: unknown[] = [error];
  const seen = new Set<unknown>();
  while (pending.length && seen.size < 32) {
    const item = pending.pop();
    if (!item || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const value = item as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
    if (typeof value.code === "string") codes.push(value.code);
    if (typeof value.message === "string") messages.push(value.message);
    if (value.cause) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors.slice(0, 32));
  }
  return { codes: [...new Set(codes)], messages: [...new Set(messages)] };
}

export function safeProxyAddress(value: string) {
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}`;
  } catch {
    return "<invalid proxy>";
  }
}

export function redactNetworkText(value: string, proxyUrls: readonly string[] = [], secrets: readonly string[] = []) {
  let text = value;
  for (const raw of proxyUrls) {
    try {
      const url = new URL(raw);
      for (const candidate of [raw, url.toString()]) text = text.split(candidate).join(safeProxyAddress(raw));
      for (const candidate of [url.password, decodeURIComponent(url.password)]) if (candidate) text = text.split(candidate).join("***");
    } catch {
      /* Invalid configuration values are never interpolated. */
    }
  }
  text = text.replace(/\b(https?|socks5?h?):\/\/[^\s/]*@/gi, "$1://***@").replace(/\bBearer\s+[^\s,;]+/gi, "Bearer ***");
  for (const secret of secrets) if (secret) text = text.split(secret).join("***");
  return text;
}

/** This phase is inferred from the available error codes, not wire instrumentation. */
export function classifyTransportFailure(error: unknown, headerTimerExpired = false): TransportPhase {
  const { codes, messages } = collectFailureDetails(error);
  if (headerTimerExpired || codes.includes("UND_ERR_HEADERS_TIMEOUT")) return "headers";
  if (codes.some((code) => code === "ENOTFOUND" || code === "EAI_AGAIN")) return "dns";
  if (
    codes.some((code) => /CERT|TLS|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/.test(code)) ||
    messages.some((message) => /TLS|SSL|handshake|certificate/i.test(message))
  )
    return "tls";
  if (
    codes.some((code) => code.startsWith("UND_ERR_SOCKS5_")) ||
    messages.some((message) => /Proxy response [(][0-9]+[)]|Proxy Authentication Required [(]407[)]/.test(message))
  )
    return "proxy-connect";
  if (codes.some((code) => ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT"].includes(code))) return "connect";
  return "transport";
}

export function failedTransportAttempt(
  error: unknown,
  details: {
    attempt: number;
    route: ProgressRoute;
    proxyUrl?: string;
    elapsedMs: number;
    headerTimerExpired?: boolean;
    proxyUrls?: readonly string[];
    secrets?: readonly string[];
  },
): TransportAttempt {
  const failure = collectFailureDetails(error);
  return {
    attempt: details.attempt,
    route: { ...details.route },
    address: details.proxyUrl ? safeProxyAddress(details.proxyUrl) : undefined,
    elapsedMs: Math.max(0, Math.round(details.elapsedMs)),
    outcome: "failed",
    phase: classifyTransportFailure(error, details.headerTimerExpired),
    codes: failure.codes.slice(0, 12),
    message: redactNetworkText(failure.messages.join("; ") || "Unknown transport failure", details.proxyUrls, details.secrets).slice(0, 600),
  };
}

export function summarizeTransportAttempts(attempts: readonly TransportAttempt[]) {
  const failures = attempts.filter((item) => item.outcome === "failed");
  return failures
    .slice(-2)
    .map((item) => {
      const route = item.route.kind === "proxy" ? `proxy ${item.route.index}/${item.route.count}` : item.route.kind;
      return `${route}${item.address ? ` ${item.address}` : ""}: ${item.phase}${item.codes.length ? ` [${item.codes.join(", ")}]` : ""}, ${item.elapsedMs}ms (attempt ${item.attempt})`;
    })
    .join("; ");
}
