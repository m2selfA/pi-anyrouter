import { randomUUID } from "node:crypto";
import {
  type Api,
  type AssistantMessage,
  type Context,
  calculateCost,
  contentText,
  type Model,
  type SimpleStreamOptions,
  type TextContent,
  type Tool,
} from "@earendil-works/pi-ai";
import {
  convertMessages,
  convertTools,
  mapStopReasonString,
  resolveGoogleFunctionCallingMode,
  supportsGoogleStrictToolSampling,
} from "@earendil-works/pi-ai/api/google-shared";
import { writeDebugFile } from "./http.js";
import {
  fetchForRetry,
  HttpRequestError,
  RetryableRequestError,
  readResponseText,
  UnsupportedStreamResponseError,
  upstreamStreamError,
  withRequestRetries,
} from "./retry.js";
import { iterateSseEvents } from "./sse.js";
import type { GeminiMode, Json, OutputEventSink, RetryConfig } from "./types.js";
import { isClaudeCodeFormatModel, resetOutputState } from "./utils.js";

export function isGeminiModel(modelId: string, configuredApi?: string) {
  // Explicit API selection wins. Otherwise a `cc-format` marker identifies
  // the Claude Code wire protocol even when the model id starts with gemini-.
  return configuredApi ? configuredApi === "google-generative-ai" : /^gemini-/i.test(modelId) && !isClaudeCodeFormatModel(modelId);
}

function getGeminiUrl(baseUrl: string, modelId: string, mode: GeminiMode) {
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Gemini baseUrl must use HTTP or HTTPS");
  if (url.username || url.password || url.search || url.hash) throw new Error("Gemini baseUrl cannot contain credentials, a query, or a fragment");
  const prefix = url.pathname.replace(/\/+$/, "").replace(/\/v1(?:beta)?$/, "");
  url.pathname = `${prefix}/v1beta/models/${encodeURIComponent(modelId)}:${mode === "sse" ? "streamGenerateContent" : "generateContent"}`;
  if (mode === "sse") url.searchParams.set("alt", "sse");
  return url.toString();
}

type SystemDelta = {
  role: "system";
  content: string | TextContent[];
  sections?: Record<string, string | null>;
  toolsAdded?: Tool[];
  toolsRemoved?: { name: string }[];
};

function collapseGeminiContext(context: Context): Context {
  // Pi 1.x carries system text and tool deltas in the transcript; older Pi passes flat fields.
  const messages: Context["messages"] = [];
  const prompt = context.systemPrompt ? [context.systemPrompt] : [];
  const sections = new Map<string, string>();
  const tools = new Map(context.tools?.map((tool) => [tool.name, tool]));
  for (const message of context.messages as (Context["messages"][number] | SystemDelta)[]) {
    if (message.role !== "system") {
      messages.push(message);
      continue;
    }
    const text = contentText(message.content);
    if (text) prompt.push(text);
    for (const [name, section] of Object.entries(message.sections ?? {})) {
      if (section === null) sections.delete(name);
      else sections.set(name, section);
    }
    for (const { name } of message.toolsRemoved ?? []) tools.delete(name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return { messages, systemPrompt: [...prompt, ...sections.values()].filter(Boolean).join("\n\n"), tools: [...tools.values()] };
}

function buildBody(model: Model<Api>, context: Context, options?: SimpleStreamOptions): Json {
  const { messages, systemPrompt, tools } = collapseGeminiContext(context);
  const generationConfig: Json = { maxOutputTokens: options?.maxTokens ?? model.maxTokens };
  if (options?.temperature !== undefined) generationConfig.temperature = options.temperature;
  if (model.reasoning && options?.reasoning) {
    generationConfig.thinkingConfig = {
      includeThoughts: true,
      thinkingLevel: ["minimal", "low"].includes(options.reasoning) ? "LOW" : "HIGH",
    };
  }
  // Only the model's type parameter changes here; the actual API/provider/model identity matches the Pi transcript.
  const body: Json = { generationConfig, contents: convertMessages(model as Model<"google-generative-ai">, { messages }) };
  if (systemPrompt) body.systemInstruction = { parts: [{ text: systemPrompt }] };
  if (tools?.length) {
    const supportsStrictMode = supportsGoogleStrictToolSampling(model.id);
    body.tools = convertTools(tools, false, supportsStrictMode);
    const mode = resolveGoogleFunctionCallingMode(tools, options?.toolChoice, supportsStrictMode);
    if (mode) body.toolConfig = { functionCallingConfig: { mode } };
  }
  return body;
}

function geminiStreamError(error: Json, redact: (value: string) => string) {
  const message = redact(typeof error.message === "string" ? error.message : "Gemini returned a stream error");
  if (["RESOURCE_EXHAUSTED", "UNAVAILABLE", "INTERNAL", "DEADLINE_EXCEEDED"].includes(error.status) || error.code === "get_channel_failed") {
    return new RetryableRequestError(message);
  }
  return upstreamStreamError({ ...error, message }, message);
}

type GeminiOptions = SimpleStreamOptions & { onProviderStreamEvent?: (event: unknown, model: Model<Api>) => void | Promise<void> };

async function* geminiEvents(response: Response, mode: GeminiMode) {
  if (mode === "json") {
    yield { event: "message", data: await readResponseText(response) };
  } else if (response.body) {
    yield* iterateSseEvents(response.body);
  }
}

async function consumeGeminiResponse(
  response: Response,
  mode: GeminiMode,
  model: Model<Api>,
  output: AssistantMessage,
  stream: OutputEventSink,
  options: GeminiOptions | undefined,
  redact: (value: string) => string,
) {
  const requestId = response.headers.get("x-oneapi-request-id");
  const premature = () =>
    new RetryableRequestError(
      `Gemini ${mode === "sse" ? "SSE ended" : "JSON response arrived"} without a finish reason${requestId ? ` (request ID: ${requestId})` : ""}`,
    );
  if (!response.body) throw premature();
  let cursor = -1;
  let finishing: string | undefined;
  let usage: Json = {};

  function endTextBlock() {
    const block = output.content[cursor];
    if (block?.type === "text") stream.push({ type: "text_end", contentIndex: cursor, content: block.text, partial: output });
    if (block?.type === "thinking") stream.push({ type: "thinking_end", contentIndex: cursor, content: block.thinking, partial: output });
    cursor = -1;
  }

  try {
    for await (const { event, data } of geminiEvents(response, mode)) {
      options?.signal?.throwIfAborted();
      if (data === "[DONE]") break;
      const chunk: Json = JSON.parse(data);
      if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) throw new Error(`Invalid Gemini ${mode === "sse" ? "SSE event" : "JSON response"}`);
      await options?.onProviderStreamEvent?.(chunk, model);
      options?.signal?.throwIfAborted();
      if (chunk.error || event === "error") throw geminiStreamError(chunk.error ?? chunk, redact);
      if (chunk.promptFeedback?.blockReason && chunk.promptFeedback.blockReason !== "BLOCK_REASON_UNSPECIFIED") {
        throw new Error(`Gemini blocked the prompt: ${chunk.promptFeedback.blockReason}`);
      }
      if (typeof chunk.responseId === "string") output.responseId ||= chunk.responseId;
      const candidate = chunk.candidates?.find((value: Json) => (value.index ?? 0) === 0);
      if (candidate?.finishReason) finishing = candidate.finishReason;
      for (const part of candidate?.content?.parts ?? []) {
        const signature = typeof part.thoughtSignature === "string" ? part.thoughtSignature : undefined;
        if (part.functionCall) {
          endTextBlock();
          const call = part.functionCall;
          if (typeof call.name !== "string" || !call.name || (call.args != null && (typeof call.args !== "object" || Array.isArray(call.args)))) {
            throw new Error("Invalid Gemini function call");
          }
          const id =
            typeof call.id === "string" && call.id && !output.content.some((block) => block.type === "toolCall" && block.id === call.id)
              ? call.id
              : `gemini_${randomUUID()}`;
          const toolCall = { type: "toolCall" as const, id, name: call.name, arguments: call.args ?? {}, ...(signature && { thoughtSignature: signature }) };
          const contentIndex = output.content.push(toolCall) - 1;
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
          stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: output });
          stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
        } else if ((typeof part.text === "string" && part.text.length > 0) || signature) {
          const type = part.thought === true ? "thinking" : "text";
          const delta = typeof part.text === "string" ? part.text : "";
          // Signed parts must retain their own boundaries when replayed to Gemini.
          if (signature || output.content[cursor]?.type !== type) {
            endTextBlock();
            cursor = output.content.push(type === "thinking" ? { type, thinking: "" } : { type, text: "" }) - 1;
            stream.push({ type: type === "thinking" ? "thinking_start" : "text_start", contentIndex: cursor, partial: output });
          }
          const block = output.content[cursor];
          if (block.type === "thinking") {
            block.thinking += delta;
            if (signature) block.thinkingSignature = signature;
            stream.push({ type: "thinking_delta", contentIndex: cursor, delta, partial: output });
          } else if (block.type === "text") {
            block.text += delta;
            if (signature) block.textSignature = signature;
            stream.push({ type: "text_delta", contentIndex: cursor, delta, partial: output });
          }
          if (signature) endTextBlock();
        }
      }
      if (chunk.usageMetadata) {
        usage = { ...usage, ...chunk.usageMetadata };
        const cached = usage.cachedContentTokenCount ?? 0;
        const reasoning = usage.thoughtsTokenCount ?? 0;
        const input = Math.max(0, (usage.promptTokenCount ?? 0) - cached);
        const completion = (usage.candidatesTokenCount ?? 0) + reasoning;
        Object.assign(output.usage, {
          input,
          output: completion,
          cacheRead: cached,
          reasoning,
          totalTokens: usage.totalTokenCount ?? input + completion + cached,
        });
        calculateCost(model, output.usage);
      }
    }
  } finally {
    endTextBlock();
  }

  if (!finishing) throw premature();
  output.rawStopReason = finishing;
  const reason = mapStopReasonString(finishing);
  if (reason !== "stop" && reason !== "length") throw new Error(`Gemini stopped with ${finishing}`);
  output.stopReason = reason === "stop" && output.content.some((block) => block.type === "toolCall") ? "toolUse" : reason;
}

export async function tryStreamAnyRouterGemini(
  baseUrl: string,
  apiKey: string,
  model: Model<Api>,
  context: Context,
  output: AssistantMessage,
  stream: OutputEventSink,
  options: GeminiOptions | undefined,
  retry: RetryConfig,
  mode: GeminiMode = "json",
) {
  const url = getGeminiUrl(baseUrl, model.id, mode);
  const payload = buildBody(model, context, options);
  const replacement = await options?.onPayload?.(payload, model);
  const body = replacement === undefined ? payload : replacement;
  const serialized = JSON.stringify(body);
  const headers = { "content-type": "application/json", accept: mode === "sse" ? "text/event-stream" : "application/json", "x-goog-api-key": apiKey };
  const redact = (value: string) => (apiKey ? value.replaceAll(apiKey, "***") : value);
  stream.push({ type: "start", partial: output });
  return withRequestRetries(
    retry,
    async () => {
      writeDebugFile("request", model.id, undefined, { url, body, transport: `gemini-${mode}` });
      const response = await fetchForRetry(url, { method: "POST", headers, body: serialized, signal: options?.signal, redirect: "error" });
      const requestId = response.headers.get("x-oneapi-request-id") ?? undefined;
      try {
        await options?.onResponse?.({ status: response.status, headers: Object.fromEntries(response.headers) }, model);
        if (!response.ok) {
          throw new HttpRequestError(response.status, redact(await readResponseText(response)), response.headers);
        }
        const contentType = response.headers.get("content-type");
        const expectedType = mode === "sse" ? "text/event-stream" : "application/json";
        if (!contentType?.toLowerCase().includes(expectedType)) {
          throw new UnsupportedStreamResponseError(
            `Gemini ${mode} response has an unexpected content-type=${contentType || "<missing>"}; expected ${expectedType}`,
          );
        }
        await consumeGeminiResponse(response, mode, model, output, stream, options, redact);
        writeDebugFile("response", model.id, requestId, {
          status: response.status,
          responseId: output.responseId,
          stopReason: output.stopReason,
          usage: output.usage,
          transport: `gemini-${mode}`,
        });
      } finally {
        if (!response.body?.locked) await response.body?.cancel().catch(() => {});
      }
    },
    {
      signal: options?.signal,
      modelId: model.id,
      canRetry: () => output.content.length === 0,
      onRetry: () => {
        resetOutputState(output);
        output.rawStopReason = undefined;
      },
    },
  );
}
