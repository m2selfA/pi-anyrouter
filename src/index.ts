import { randomUUID } from "node:crypto";
import {
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type AssistantMessageEventStream,
  type Context,
  createAssistantMessageEventStream,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  applyJsonResponseToOutput,
  convertMessages,
  createClaudeCodeMetadata,
  createClaudeCodeSystem,
  ensureClaudeCodeTools,
  postJson,
  tryStreamAnyRouterCc,
} from "./claude-code.js";
import { buildCodexRequestBody, createCodexMetadata, getCodexResponsesUrl, tryStreamAnyRouterCodex } from "./codex.js";
import { getAccountForProvider, loadSourceProvider } from "./config.js";
import { isGeminiModel, tryStreamAnyRouterGemini } from "./gemini.js";
import { withProxyConfig, writeDebugFile } from "./http.js";
import { createProgressReporter } from "./progress.js";
import { observeResponseOutput, withRequestProgress } from "./request-progress.js";
import { UnsupportedStreamResponseError } from "./retry.js";
import { API_ID, CONFIG_PATH, type Json, type LoadedProvider, type LoadedProviderAccount, PROVIDER_NAME } from "./types.js";
import { collapseTranscriptContext, createEmptyUsage, getStreamMode, isCodexModel, mapReasoningEffort, resetOutputState } from "./utils.js";
import { createWaitBudget } from "./wait-budget.js";

function streamAnyRouterCc(
  model: Model<Api>,
  context: Context,
  options?: SimpleStreamOptions,
  progress?: ReturnType<typeof createProgressReporter>,
): AssistantMessageEventStream {
  const stream = createAssistantMessageEventStream();
  (async () => {
    const output: AssistantMessage = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: createEmptyUsage(),
      stopReason: "pending",
      timestamp: Date.now(),
    };

    try {
      const source = loadSourceProvider();
      const outputStream = stream;
      await withRequestProgress(
        { provider: model.provider, model: model.id, maxAttempts: source.retry.maxRetries + 1, observer: progress?.capture(model.provider, model.id) },
        async () => {
          const waitBudget = createWaitBudget(source.totalWaitTimeoutMs, options?.signal);
          const requestOptions = { ...options, signal: waitBudget.signal } as SimpleStreamOptions;
          const stream = {
            push(event: AssistantMessageEvent) {
              if (observeResponseOutput(event)) waitBudget.release();
              outputStream.push(event);
            },
            end() {
              outputStream.end();
            },
          };
          try {
            await withProxyConfig(source.proxy, async () => {
              const account = getAccountForProvider(source, model.provider);
              const apiKey = options?.apiKey || account.apiKey;
              const sessionId = options?.sessionId || randomUUID();

              const resolvedContext = collapseTranscriptContext(context);
              const configuredModel = source.models.find((item) => item.id === model.id);
              if (isGeminiModel(model.id, configuredModel?.api)) {
                await tryStreamAnyRouterGemini(
                  account.baseUrl,
                  apiKey,
                  model,
                  resolvedContext,
                  output,
                  stream,
                  requestOptions,
                  source.retry,
                  configuredModel?.geminiMode ?? source.geminiMode,
                );
                stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse", message: output });
                stream.end();
                return;
              }
              if (isCodexModel(model.id, configuredModel?.api)) {
                const turnId = randomUUID();
                const metadata = createCodexMetadata(sessionId, turnId);
                let codexBody: Json = buildCodexRequestBody(model, resolvedContext, options, sessionId, metadata);
                if (options?.onPayload) {
                  const replaced = await options.onPayload(codexBody, model);
                  if (replaced !== undefined) codexBody = replaced as Json;
                }
                stream.push({ type: "start", partial: output });
                await tryStreamAnyRouterCodex(
                  getCodexResponsesUrl(account.baseUrl),
                  codexBody,
                  apiKey,
                  model,
                  output,
                  stream,
                  sessionId,
                  metadata,
                  requestOptions,
                  source.retry,
                );
                if (options?.signal?.aborted) throw new Error("Request was aborted");
                stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse" | "deferred", message: output });
                stream.end();
                return;
              }

              const url = `${account.baseUrl.replace(/\/$/, "")}/v1/messages?beta=true`;
              let requestBody: Json = {
                model: model.id,
                messages: convertMessages(resolvedContext.messages, model.id, { provider: model.provider, api: model.api }),
                max_tokens: options?.maxTokens || model.maxTokens || 32000,
                stream: false,
                metadata: createClaudeCodeMetadata(sessionId),
                system: createClaudeCodeSystem(resolvedContext.systemPrompt || "You are an expert coding assistant operating inside pi."),
                context_management: {
                  edits: [{ type: "clear_thinking_20251015", keep: "all" }],
                },
              };
              requestBody.tools = ensureClaudeCodeTools(resolvedContext.tools, model.id);
              if (options?.reasoning && model.reasoning) {
                requestBody.thinking = { type: "adaptive", display: "omitted" };
                requestBody.output_config = { effort: mapReasoningEffort(options.reasoning) };
              }
              if (options?.onPayload) {
                const replaced = await options.onPayload(requestBody, model);
                if (replaced !== undefined) requestBody = replaced as Json;
              }

              stream.push({ type: "start", partial: output });

              const streamMode = getStreamMode();
              if (streamMode !== "off") {
                try {
                  await tryStreamAnyRouterCc(url, requestBody, apiKey, model, output, stream, sessionId, requestOptions, source.retry, resolvedContext.tools);
                  if (options?.signal?.aborted) throw new Error("Request was aborted");
                  stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse" | "deferred", message: output });
                  stream.end();
                  return;
                } catch (streamError) {
                  if (
                    streamMode === "force" ||
                    output.content.length > 0 ||
                    options?.signal?.aborted ||
                    !(streamError instanceof UnsupportedStreamResponseError)
                  ) {
                    throw streamError;
                  }
                  writeDebugFile("error", model.id, undefined, {
                    phase: "stream-fallback",
                    errorMessage: streamError instanceof Error ? streamError.message : String(streamError),
                  });
                  resetOutputState(output);
                }
              }

              const response = await postJson(url, requestBody, apiKey, model.id, sessionId, model, requestOptions, source.retry);
              applyJsonResponseToOutput(response, output, stream, model, resolvedContext.tools);
              stream.push({ type: "done", reason: output.stopReason as "stop" | "length" | "toolUse" | "deferred", message: output });
              stream.end();
            });
          } finally {
            waitBudget.dispose();
          }
        },
      );
    } catch (error) {
      output.stopReason = options?.signal?.aborted ? "aborted" : "error";
      output.errorMessage = error instanceof Error ? `[anyrouter] ${error.message}` : String(error);
      const attempts = (error as { attempts?: unknown } | null)?.attempts;
      writeDebugFile("error", model.id, undefined, {
        stopReason: output.stopReason,
        errorMessage: output.errorMessage,
        ...(Array.isArray(attempts) && attempts.length > 0 ? { attempts } : {}),
      });
      stream.push({ type: "error", reason: output.stopReason, error: output });
      stream.end();
    }
  })();
  return stream;
}

function toProviderModels(source: LoadedProvider) {
  return source.models.map((model) => ({
    id: model.id,
    name: model.name ? `${model.name} (AnyRouter)` : `${model.id} (AnyRouter)`,
    api: API_ID,
    reasoning: model.reasoning ?? true,
    thinkingLevelMap:
      (model.reasoning ?? true) ? { off: "off", minimal: "minimal", low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max" } : undefined,
    input: model.input ?? ["text"],
    cost: {
      input: model.cost?.input ?? 0,
      output: model.cost?.output ?? 0,
      cacheRead: model.cost?.cacheRead ?? 0,
      cacheWrite: model.cost?.cacheWrite ?? 0,
    },
    contextWindow: model.contextWindow ?? 200000,
    maxTokens: model.maxTokens ?? 32000,
  }));
}

function registerAccountProvider(
  pi: ExtensionAPI,
  source: LoadedProvider,
  account: LoadedProviderAccount,
  progress: ReturnType<typeof createProgressReporter>,
) {
  pi.registerProvider(account.providerName, {
    name: account.providerName === PROVIDER_NAME ? "AnyRouter" : `AnyRouter (${account.id})`,
    baseUrl: account.baseUrl,
    apiKey: account.apiKey,
    api: API_ID,
    models: toProviderModels(source),
    streamSimple: (model, context, options) => streamAnyRouterCc(model, context, options, progress),
  });
}

export default function (pi: ExtensionAPI) {
  const progress = createProgressReporter();
  const bind = (ctx: ExtensionContext, model = ctx.model) =>
    progress.bind(ctx.hasUI ? { ui: ctx.ui, session: ctx.sessionManager.getSessionId(), provider: model?.provider, model: model?.id } : undefined);
  if (typeof pi.on === "function") {
    pi.on("session_start", (_event, ctx) => bind(ctx));
    pi.on("before_agent_start", (_event, ctx) => bind(ctx));
    pi.on("before_provider_request", (_event, ctx) => bind(ctx));
    pi.on("model_select", (event, ctx) => bind(ctx, event.model));
    pi.on("session_shutdown", () => progress.dispose());
  }
  try {
    const source = loadSourceProvider();
    for (const account of Object.values(source.accounts)) {
      registerAccountProvider(pi, source, account, progress);
    }
  } catch (error) {
    console.error(`[anyrouter] Failed to register provider: ${error instanceof Error ? error.message : String(error)}`);
    console.error(`[anyrouter] Config path: ${CONFIG_PATH}`);
    console.error(`[anyrouter] You can override with PI_ANYROUTER_CC_CONFIG, PI_ANYROUTER_CC_BASE_URL, PI_ANYROUTER_CC_API_KEY`);
  }
}
