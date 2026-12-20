import type {
  Api,
  AssistantMessage,
  ImageContent,
  Message,
  Model,
  SimpleStreamOptions,
  TextContent,
  ThinkingContent,
  Tool,
  ToolResultMessage,
} from "@earendil-works/pi-ai";
import { redactHeaders, writeDebugFile } from "./http.js";
import {
  fetchForRetry,
  HttpRequestError,
  RetryableRequestError,
  readResponseText,
  resolveRetryConfig,
  UnsupportedStreamResponseError,
  upstreamStreamError,
  withRequestRetries,
} from "./retry.js";
import { iterateSseEvents } from "./sse.js";
import {
  ANTHROPIC_BETA,
  CLAUDE_CODE_VERSION,
  CLAUDE_CODE_VERSION_BUILD,
  CLAUDE_DEVICE_ID,
  type Json,
  type OutputEventSink,
  type RetryConfig,
  STAINLESS_ARCH,
  STAINLESS_OS,
  STAINLESS_PACKAGE_VERSION,
  STAINLESS_RUNTIME,
  STAINLESS_RUNTIME_VERSION,
} from "./types.js";
import {
  extractRequestId,
  fromClaudeCodeName,
  mapStopReason,
  resetOutputState,
  sanitizeText,
  toClaudeCodeName,
  tryParseJson,
  updateUsageFromAnthropic,
} from "./utils.js";

// ── Message / tool conversion ───────────────────────────────────────────────

function convertContentBlocks(content: (TextContent | ImageContent)[]) {
  const hasImages = content.some((c) => c.type === "image");
  if (!hasImages) return sanitizeText(content.map((c) => (c as TextContent).text).join("\n"));

  const blocks = content.map((block) => {
    if (block.type === "text") return { type: "text", text: sanitizeText(block.text) };
    return { type: "image", source: { type: "base64", media_type: block.mimeType, data: block.data } };
  });
  if (!blocks.some((b) => b.type === "text")) blocks.unshift({ type: "text", text: "(see attached image)" });
  return blocks;
}

export type ModelIdentity = { provider?: string; api?: string };

const CLAUDE_TOOL_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

function normalizeClaudeToolCallId(id: string) {
  return String(id)
    .replace(/[^a-zA-Z0-9_-]/g, "_")
    .slice(0, 64);
}

function isSameModelAssistant(msg: Message, modelId?: string, identity?: ModelIdentity) {
  const m = msg as any;
  const hasIdentity = m.provider !== undefined || m.api !== undefined || m.model !== undefined;
  if (!modelId || !hasIdentity) return true;
  if (m.model !== undefined && m.model !== modelId) return false;
  if (identity?.provider !== undefined && m.provider !== identity.provider) return false;
  if (identity?.api !== undefined && m.api !== identity.api) return false;
  return true;
}

export function convertMessages(messages: Message[], modelId?: string, modelIdentity?: ModelIdentity) {
  const geminiCcFormat = /^gemini-.*-cc-format$/i.test(modelId ?? "");
  const params: any[] = [];
  // Tool calls whose wire ids were rewritten (foreign-provider ids, or ids that
  // violate Claude's id shape) must be matched to their tool results.
  const toolCallIdMap = new Map<string, string>();
  // Orphaned tool calls are left behind by interrupted or aborted runs. The
  // Anthropic wire contract requires one tool_result per tool_use; Pi's own
  // providers use transformMessages to add the same placeholder results.
  let pendingToolCallIds = new Set<string>();
  let answeredToolCallIds = new Set<string>();
  const closePendingToolCalls = () => {
    const missing = [...pendingToolCallIds].filter((id) => !answeredToolCallIds.has(id));
    if (missing.length > 0) {
      params.push({
        role: "user",
        content: missing.map((id) => ({ type: "tool_result", tool_use_id: id, content: "No result provided", is_error: true })),
      });
    }
    pendingToolCallIds = new Set<string>();
    answeredToolCallIds = new Set<string>();
  };
  const appendUserContent = (content: string | any[]) => {
    const prev = params[params.length - 1];
    const prevHasToolResult = prev?.role === "user" && Array.isArray(prev.content) && prev.content.some((block: any) => block.type === "tool_result");
    // Merge adjacent plain-user turns (such as user prompt + injected custom_message)
    // with a blank-line separator so Anthropic->GenAI bridges do not concatenate text directly.
    if (prev?.role === "user" && !prevHasToolResult) {
      if (typeof prev.content === "string" && typeof content === "string") {
        prev.content = `${prev.content}\n\n${content}`;
        return;
      }
      const prevBlocks = typeof prev.content === "string" ? [{ type: "text", text: prev.content }] : prev.content;
      const curBlocks = typeof content === "string" ? [{ type: "text", text: content }] : content;
      const merged = [...prevBlocks];
      for (const block of curBlocks) {
        const tail = merged[merged.length - 1];
        if (tail?.type === "text" && block?.type === "text") {
          tail.text = `${tail.text}\n\n${block.text}`;
        } else {
          merged.push(block);
        }
      }
      prev.content = merged.length === 1 && merged[0].type === "text" ? merged[0].text : merged;
      return;
    }
    params.push({ role: "user", content });
  };

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (msg.role === "user") {
      closePendingToolCalls();
      if (typeof msg.content === "string") {
        const text = sanitizeText(msg.content);
        if (text.trim()) appendUserContent(text);
      } else {
        const blocks: any[] = [];
        for (const item of msg.content) {
          if (item.type === "text") {
            const text = sanitizeText(item.text);
            if (text.trim().length > 0) blocks.push({ type: "text", text });
          } else {
            blocks.push({ type: "image", source: { type: "base64", media_type: item.mimeType, data: item.data } });
          }
        }
        if (blocks.length > 0) {
          const content = blocks.length === 1 && blocks[0].type === "text" ? blocks[0].text : blocks;
          appendUserContent(content);
        }
      }
      continue;
    }

    if (msg.role === "assistant") {
      closePendingToolCalls();
      const stopReason = (msg as any).stopReason;
      if (stopReason === "error" || stopReason === "aborted") continue;
      const sameModel = isSameModelAssistant(msg, modelId, modelIdentity);
      const blocks: any[] = [];
      const wireToolCallIds: string[] = [];
      let pendingGeminiSignature: string | undefined;
      let pendingGeminiThinkingIndex: number | undefined;
      for (const block of msg.content) {
        if (block.type === "text" && block.text.trim()) {
          blocks.push({ type: "text", text: geminiCcFormat ? block.text : sanitizeText(block.text) });
        } else if (block.type === "thinking") {
          // Thinking signatures and encrypted reasoning are provider/model
          // scoped. Pi's built-in providers drop foreign thinking blocks before
          // replay; replaying them here sends OpenAI reasoning JSON (or another
          // provider's signature) into the Gemini signed-thinking envelope and
          // leaks foreign reasoning text as visible assistant history.
          if (!sameModel) continue;
          const signature = (block as ThinkingContent).thinkingSignature;
          if (geminiCcFormat) {
            // Match DSH: text-only Gemini turns are ordinary history, not signed
            // tool turns. Rehydrate just the latest pending signature onto the
            // final reasoning block before a tool_use. This avoids replaying a
            // signed turn after its text/layout has been transformed upstream.
            if (signature) {
              pendingGeminiSignature = signature;
              pendingGeminiThinkingIndex = blocks.length;
            }
            if (block.thinking.trim()) blocks.push({ type: "text", text: block.thinking });
          } else if (signature) {
            blocks.push({ type: "thinking", thinking: sanitizeText(block.thinking), signature });
          } else if (block.thinking.trim()) {
            blocks.push({ type: "text", text: sanitizeText(block.thinking) });
          }
        } else if (block.type === "toolCall") {
          if (geminiCcFormat && pendingGeminiSignature) {
            const existing = pendingGeminiThinkingIndex === undefined ? undefined : blocks[pendingGeminiThinkingIndex];
            const signedThinking = {
              type: "thinking",
              thinking: existing?.type === "text" ? existing.text : "",
              signature: pendingGeminiSignature,
            };
            if (pendingGeminiThinkingIndex === undefined) blocks.push(signedThinking);
            else blocks[pendingGeminiThinkingIndex] = signedThinking;
          }
          pendingGeminiSignature = undefined;
          pendingGeminiThinkingIndex = undefined;
          const wireId = CLAUDE_TOOL_ID_PATTERN.test(block.id) ? block.id : normalizeClaudeToolCallId(block.id);
          toolCallIdMap.set(block.id, wireId);
          wireToolCallIds.push(wireId);
          blocks.push({ type: "tool_use", id: wireId, name: toClaudeCodeName(block.name), input: block.arguments ?? {} });
        }
      }
      if (blocks.length > 0) {
        params.push({ role: "assistant", content: blocks });
        pendingToolCallIds = new Set(wireToolCallIds);
      }
      continue;
    }

    if (msg.role === "toolResult") {
      const toolResults: any[] = [];
      const pushToolResult = (toolMsg: ToolResultMessage) => {
        // A result whose call was never sent (for example because the matching
        // aborted/errored assistant message was skipped) is an orphan tool_result
        // that the Anthropic wire contract rejects.
        if (!toolCallIdMap.has(toolMsg.toolCallId)) return;
        const wireId = toolCallIdMap.get(toolMsg.toolCallId) ?? toolMsg.toolCallId;
        answeredToolCallIds.add(wireId);
        toolResults.push({ type: "tool_result", tool_use_id: wireId, content: convertContentBlocks(toolMsg.content), is_error: toolMsg.isError });
      };
      pushToolResult(msg as ToolResultMessage);
      let j = i + 1;
      while (j < messages.length && messages[j].role === "toolResult") {
        pushToolResult(messages[j] as ToolResultMessage);
        j++;
      }
      i = j - 1;
      if (toolResults.length > 0) params.push({ role: "user", content: toolResults });
    }
  }
  closePendingToolCalls();

  if (params.length > 0) {
    const last = params[params.length - 1];
    if (last.role === "user" && Array.isArray(last.content) && last.content.length > 0) {
      last.content[last.content.length - 1].cache_control = { type: "ephemeral" };
    }
  }
  return params;
}

const FALLBACK_CLAUDE_CODE_TOOLS = [
  {
    name: "Read",
    description: "Read a file from the working directory.",
    input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  },
  {
    name: "Write",
    description: "Write content to a file in the working directory.",
    input_schema: { type: "object", properties: { path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] },
  },
  {
    name: "Edit",
    description: "Replace text in a file in the working directory.",
    input_schema: {
      type: "object",
      properties: { path: { type: "string" }, oldText: { type: "string" }, newText: { type: "string" } },
      required: ["path", "oldText", "newText"],
    },
  },
  { name: "Bash", description: "Run a shell command.", input_schema: { type: "object", properties: { command: { type: "string" } }, required: ["command"] } },
] as const;

export function convertTools(tools: Tool[]) {
  return tools.map((tool) => {
    const schema = ((tool.parameters as Json | undefined) ?? {}) as Json;
    return {
      name: toClaudeCodeName(tool.name),
      description: tool.description,
      input_schema: {
        type: "object",
        properties: schema.properties || {},
        required: schema.required || [],
        ...(schema.additionalProperties === undefined ? {} : { additionalProperties: schema.additionalProperties }),
        ...(schema.$schema === undefined ? {} : { $schema: schema.$schema }),
        ...(schema.$defs === undefined ? {} : { $defs: schema.$defs }),
        ...(schema.definitions === undefined ? {} : { definitions: schema.definitions }),
      },
    };
  });
}

// Gemini cc-format must not receive synthetic tools: an unavailable fallback can
// be selected, then its failed tool turn contaminates signed Gemini history.
// Other Claude Code routes retain the established four-tool compatibility floor.
export function ensureClaudeCodeTools(tools?: Tool[], modelId?: string) {
  const converted = convertTools(tools ?? []);
  if (/^gemini-.*-cc-format$/i.test(modelId ?? "")) return converted;

  const names = new Set(converted.map((tool) => tool.name));
  for (const fallback of FALLBACK_CLAUDE_CODE_TOOLS) {
    if (converted.length >= FALLBACK_CLAUDE_CODE_TOOLS.length) break;
    if (!names.has(fallback.name)) {
      converted.push(fallback);
      names.add(fallback.name);
    }
  }
  return converted;
}

// ── Headers / metadata ──────────────────────────────────────────────────────

export function getClaudeCodeHeaders(apiKey: string, retryCount = 0, sessionId: string, accept = "application/json") {
  return {
    "content-type": "application/json",
    accept,
    authorization: `Bearer ${apiKey}`,
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
    "anthropic-dangerous-direct-browser-access": "true",
    "anthropic-beta": ANTHROPIC_BETA,
    "user-agent": `claude-cli/${CLAUDE_CODE_VERSION} (external, sdk-cli)`,
    "x-app": "cli",
    "x-claude-code-session-id": sessionId,
    "x-stainless-retry-count": String(retryCount),
    "x-stainless-timeout": "600",
    "x-stainless-lang": "js",
    "x-stainless-package-version": STAINLESS_PACKAGE_VERSION,
    "x-stainless-os": STAINLESS_OS,
    "x-stainless-arch": STAINLESS_ARCH,
    "x-stainless-runtime": STAINLESS_RUNTIME,
    "x-stainless-runtime-version": STAINLESS_RUNTIME_VERSION,
  };
}

export function createClaudeCodeMetadata(sessionId: string) {
  return {
    user_id: JSON.stringify({
      device_id: CLAUDE_DEVICE_ID,
      account_uuid: "",
      session_id: sessionId,
    }),
  };
}

export function createClaudeCodeSystem(systemPrompt: string) {
  return [
    { type: "text", text: `x-anthropic-billing-header: cc_version=${CLAUDE_CODE_VERSION_BUILD}; cc_entrypoint=sdk-cli;` },
    { type: "text", text: "You are a Claude agent, built on Anthropic's Claude Agent SDK.", cache_control: { type: "ephemeral" } },
    { type: "text", text: sanitizeText(systemPrompt), cache_control: { type: "ephemeral" } },
  ];
}

// ── SSE payload processing ──────────────────────────────────────────────────

export function applyJsonResponseToOutput(response: any, output: AssistantMessage, stream: OutputEventSink, model: Model<Api>, tools?: Tool[]) {
  updateUsageFromAnthropic(output, response?.usage || {}, model);
  output.stopReason = mapStopReason(response?.stop_reason || "end_turn");

  const content = Array.isArray(response?.content) ? response.content : [];
  for (const block of content) {
    if (block?.type === "text") {
      output.content.push({ type: "text", text: "" });
      const contentIndex = output.content.length - 1;
      stream.push({ type: "text_start", contentIndex, partial: output });
      const text = String(block.text || "");
      (output.content[contentIndex] as any).text = text;
      if (text) stream.push({ type: "text_delta", contentIndex, delta: text, partial: output });
      stream.push({ type: "text_end", contentIndex, content: text, partial: output });
    } else if (block?.type === "thinking") {
      output.content.push({ type: "thinking", thinking: String(block.thinking || ""), thinkingSignature: block.signature || "" } as any);
      const contentIndex = output.content.length - 1;
      stream.push({ type: "thinking_start", contentIndex, partial: output });
      if (block.thinking) stream.push({ type: "thinking_delta", contentIndex, delta: String(block.thinking), partial: output });
      stream.push({ type: "thinking_end", contentIndex, content: String(block.thinking || ""), partial: output });
    } else if (block?.type === "tool_use") {
      const toolCall = { type: "toolCall" as const, id: block.id, name: fromClaudeCodeName(block.name, tools), arguments: block.input || {} };
      output.content.push(toolCall as any);
      const contentIndex = output.content.length - 1;
      stream.push({ type: "toolcall_start", contentIndex, partial: output });
      stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: output });
      stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: output });
    }
  }
}

function applySsePayloadEvent(
  payload: any,
  output: AssistantMessage,
  stream: OutputEventSink,
  model: Model<Api>,
  blockIndexByEventIndex: Map<number, number>,
  tools?: Tool[],
) {
  if (!payload?.type || payload.type === "ping" || payload.type === "message_stop") return;

  if (payload.type === "error") {
    throw upstreamStreamError(payload.error, payload.message || JSON.stringify(payload));
  }

  if (payload.type === "message_start") {
    output.responseId = payload.message?.id || output.responseId;
    updateUsageFromAnthropic(output, payload.message?.usage || {}, model);
    return;
  }

  if (payload.type === "content_block_start") {
    const block = payload.content_block;
    if (block?.type === "text") {
      output.content.push({ type: "text", text: "", eventIndex: payload.index } as any);
      const contentIndex = output.content.length - 1;
      blockIndexByEventIndex.set(payload.index, contentIndex);
      stream.push({ type: "text_start", contentIndex, partial: output });
      return;
    }
    if (block?.type === "thinking" || block?.type === "redacted_thinking") {
      output.content.push({
        type: "thinking",
        thinking: block.type === "redacted_thinking" ? "[Reasoning redacted]" : "",
        thinkingSignature: block.type === "redacted_thinking" ? String(block.data || "") : "",
        redacted: block.type === "redacted_thinking" ? true : undefined,
        eventIndex: payload.index,
      } as any);
      const contentIndex = output.content.length - 1;
      blockIndexByEventIndex.set(payload.index, contentIndex);
      stream.push({ type: "thinking_start", contentIndex, partial: output });
      return;
    }
    if (block?.type === "tool_use") {
      const toolCall = {
        type: "toolCall" as const,
        id: block.id,
        name: fromClaudeCodeName(block.name, tools),
        arguments: (block.input as Json) || {},
        partialJson: "",
        eventIndex: payload.index,
      };
      output.content.push(toolCall as any);
      const contentIndex = output.content.length - 1;
      blockIndexByEventIndex.set(payload.index, contentIndex);
      stream.push({ type: "toolcall_start", contentIndex, partial: output });
    }
    return;
  }

  if (payload.type === "content_block_delta") {
    const contentIndex = blockIndexByEventIndex.get(payload.index);
    if (contentIndex == null) return;
    const block = output.content[contentIndex] as any;
    if (!block) return;

    if (payload.delta?.type === "text_delta" && block.type === "text") {
      block.text += String(payload.delta.text || "");
      stream.push({ type: "text_delta", contentIndex, delta: String(payload.delta.text || ""), partial: output });
      return;
    }
    if (payload.delta?.type === "thinking_delta" && block.type === "thinking") {
      block.thinking += String(payload.delta.thinking || "");
      stream.push({ type: "thinking_delta", contentIndex, delta: String(payload.delta.thinking || ""), partial: output });
      return;
    }
    if (payload.delta?.type === "input_json_delta" && block.type === "toolCall") {
      block.partialJson += String(payload.delta.partial_json || "");
      try {
        block.arguments = JSON.parse(block.partialJson);
      } catch {
        // partial json is expected during streaming
      }
      stream.push({ type: "toolcall_delta", contentIndex, delta: String(payload.delta.partial_json || ""), partial: output });
      return;
    }
    if (payload.delta?.type === "signature_delta" && block.type === "thinking") {
      block.thinkingSignature = `${block.thinkingSignature || ""}${String(payload.delta.signature || "")}`;
    }
    return;
  }

  if (payload.type === "content_block_stop") {
    const contentIndex = blockIndexByEventIndex.get(payload.index);
    if (contentIndex == null) return;
    const block = output.content[contentIndex] as any;
    if (!block) return;

    delete block.eventIndex;
    blockIndexByEventIndex.delete(payload.index);

    if (block.type === "text") {
      stream.push({ type: "text_end", contentIndex, content: block.text, partial: output });
      return;
    }
    if (block.type === "thinking") {
      stream.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
      return;
    }
    if (block.type === "toolCall") {
      if (block.partialJson) {
        try {
          block.arguments = JSON.parse(block.partialJson);
        } catch {
          block.arguments = block.arguments || {};
        }
      }
      delete block.partialJson;
      stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
    }
    return;
  }

  if (payload.type === "message_delta") {
    if (payload.delta?.stop_reason) output.stopReason = mapStopReason(payload.delta.stop_reason);
    updateUsageFromAnthropic(output, payload.usage || {}, model);
  }
}

// ── Stream consumption ──────────────────────────────────────────────────────

async function consumeCcStream(response: Response, output: AssistantMessage, stream: OutputEventSink, model: Model<Api>, tools?: Tool[]) {
  if (!response.body) throw new Error("stream response body missing");
  const blockIndexByEventIndex = new Map<number, number>();
  let terminal = false;
  for await (const { data } of iterateSseEvents(response.body)) {
    // Some Anthropic-compatible gateways terminate SSE with OpenAI's sentinel
    // instead of the native message_stop event. Treat it as terminal, but still
    // reject a stream that ended in the middle of a content block.
    if (data === "[DONE]") {
      terminal = true;
      continue;
    }
    const payload = tryParseJson(data);
    if (!payload) throw new Error(`invalid SSE payload: ${data.slice(0, 200)}`);
    if (payload.type === "message_stop") terminal = true;
    applySsePayloadEvent(payload, output, stream, model, blockIndexByEventIndex, tools);
  }
  if (!terminal) throw new RetryableRequestError("Stream ended before a terminal event");
  if (blockIndexByEventIndex.size > 0) throw new Error("Stream ended inside a content block");
  return response;
}

// ── Streaming request ───────────────────────────────────────────────────────

export async function tryStreamAnyRouterCc(
  url: string,
  body: Json,
  apiKey: string,
  model: Model<Api>,
  output: AssistantMessage,
  stream: OutputEventSink,
  sessionId: string,
  options?: SimpleStreamOptions,
  retry: RetryConfig = resolveRetryConfig(),
  tools?: Tool[],
) {
  return withRequestRetries(
    retry,
    async (attempt) => {
      const requestBody = { ...body, stream: true };
      const headers = getClaudeCodeHeaders(apiKey, attempt, sessionId, "text/event-stream");
      writeDebugFile("request", model.id, undefined, { url, headers: redactHeaders(headers), body: requestBody, transport: "sse" });

      const response = await fetchForRetry(url, { method: "POST", signal: options?.signal, headers, body: JSON.stringify(requestBody) });

      if (!response.ok) {
        const raw = await readResponseText(response);
        const parsed = tryParseJson(raw) || { raw };
        const requestId = extractRequestId(parsed, response.headers);
        writeDebugFile("error", model.id, requestId, {
          status: response.status,
          statusText: response.statusText,
          requestId,
          headers: Object.fromEntries(response.headers.entries()),
          body: parsed,
          raw,
          transport: "sse",
        });
        throw new HttpRequestError(response.status, raw, response.headers);
      }

      const contentType = response.headers.get("content-type") || "";
      if (!contentType.includes("text/event-stream")) {
        await response.body?.cancel();
        throw new UnsupportedStreamResponseError(`stream response was not SSE (content-type=${contentType || "<missing>"})`);
      }

      try {
        if (options?.onResponse) {
          await options.onResponse({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
        }

        const resp = await consumeCcStream(response, output, stream, model, tools);
        writeDebugFile("response", model.id, resp.headers.get("x-oneapi-request-id") || undefined, {
          status: resp.status,
          statusText: resp.statusText,
          headers: Object.fromEntries(resp.headers.entries()),
          body: {
            responseId: output.responseId,
            stopReason: output.stopReason,
            usage: output.usage,
            contentBlocks: output.content.length,
          },
          transport: "sse",
        });
      } finally {
        if (!response.body?.locked) await response.body?.cancel().catch(() => {});
      }
    },
    { signal: options?.signal, canRetry: () => output.content.length === 0, onRetry: () => resetOutputState(output), modelId: model.id },
  );
}

// ── JSON request ────────────────────────────────────────────────────────────

export async function postJson(
  url: string,
  body: Json,
  apiKey: string,
  modelId: string,
  sessionId: string,
  model: Model<Api>,
  options?: SimpleStreamOptions,
  retry: RetryConfig = resolveRetryConfig(),
) {
  return withRequestRetries(
    retry,
    async (attempt) => {
      const headers = getClaudeCodeHeaders(apiKey, attempt, sessionId);
      writeDebugFile("request", modelId, undefined, { url, headers: redactHeaders(headers), body });

      const response = await fetchForRetry(url, { method: "POST", signal: options?.signal, headers, body: JSON.stringify(body) });
      const text = await readResponseText(response);
      let parsed: any = {};
      try {
        parsed = text ? JSON.parse(text) : {};
      } catch {
        parsed = { raw: text };
      }
      const requestId = parsed?.error?.message?.match(/request id:\s*([^)]+)/i)?.[1] || response.headers.get("x-oneapi-request-id") || undefined;

      writeDebugFile(response.ok ? "response" : "error", modelId, requestId, {
        status: response.status,
        statusText: response.statusText,
        requestId,
        headers: Object.fromEntries(response.headers.entries()),
        body: parsed,
        raw: text,
      });

      if (!response.ok) throw new HttpRequestError(response.status, text, response.headers);

      if (options?.onResponse) {
        await options.onResponse({ status: response.status, headers: Object.fromEntries(response.headers.entries()) }, model);
      }
      return parsed;
    },
    { signal: options?.signal, modelId },
  );
}
