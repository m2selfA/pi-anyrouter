# pi-anyrouter

A pi provider extension that adapts requests to the client-specific shapes accepted by AnyRouter.

It supports **Claude Code / Claude Agent SDK**, **Codex Responses Lite**, and **Gemini GenerateContent** requests. It does not require a separate local relay process.

## Status

Confirmed working with provider `anyrouter` using Claude and Codex model routes:

```bash
pi --model anyrouter/claude-opus-4-8 --no-session --no-tools -p "Reply with exactly OK"
pi --model anyrouter/gpt-5.6-sol --no-session --no-tools -p "Reply with exactly OK"
```

Expected output:

```text
OK
```

## What this package fixes

Some AnyRouter Claude endpoints, especially `claude-opus-4-6`, reject older or more generic Claude-style requests with errors like:

```json
{"error":{"type":"new_api_error","message":"invalid claude code request (...)"},"type":"error"}
```

This package selects an adapter by model family:

- Claude models and AnyRouter `*-cc-format` models (including
  `gpt-6-astra-cc-format` and `gemini-*-cc-format`) use
  `POST /v1/messages?beta=true` with Claude Code headers, system blocks,
  metadata, and Anthropic SSE conversion. Gemini-named `cc-format` models are
  routed by protocol marker before their `gemini-` prefix. For Gemini
  `cc-format`, thought signatures are replayed only on assistant turns that
  contain tool calls; text-only reasoning is sent as ordinary assistant text.
- Codex models use `POST /v1/responses` with the Codex Responses Lite headers/body shape and OpenAI Responses SSE conversion.
- Model IDs starting with `gemini-` (case-insensitive) default to the [Google Generative AI API](https://ai.google.dev/api/generate-content): `POST /v1beta/models/<id>:generateContent` (JSON, default), or `:streamGenerateContent?alt=sse` when `geminiMode` is `"sse"`, with the selected AnyRouter key in `x-goog-api-key`.

## Features

- Registers provider: `anyrouter`
- Supports Claude Code and Codex Responses Lite request validation
- No local relay/proxy required
- Converts tool names to Claude Code naming
- Supports reasoning via `thinking` + `output_config`
- Built-in request/response debug dump
- Gemini cc-format sends only tools actually exposed by the active Pi runtime (no synthetic tool declarations)
- Retries transient upstream failures like HTTP 520/502/503/504 automatically
- Shows proxy/retry waiting progress in the TUI status line, so a stalled request is visible before any text arrives
- Keeps per-route failure details (phase, error code, elapsed time) in the terminal error
- Supports an optional total wait budget for the pre-output phase
- Packaged so it can be shared as a pi package

## Install

## Option A: local development checkout

Clone into a normal directory:

```bash
git clone https://github.com/lll9p/pi-anyrouter.git
cd pi-anyrouter
```

Install as a pi package from the local path:

```bash
pi install .
```

Or install directly from a path later:

```bash
pi install /absolute/path/to/pi-anyrouter
```

## Option B: direct git install

Once pushed to GitHub, install with:

```bash
pi install git:github.com/lll9p/pi-anyrouter
```

Or pin a ref/tag:

```bash
pi install git:github.com/lll9p/pi-anyrouter@<tag>
```

## Option C: manual extension placement

If you only want the extension file layout, place it at either:

- `~/.pi/agent/extensions/anyrouter/index.ts`
- `.pi/extensions/anyrouter/index.ts`

Then reload pi:

```text
/reload
```

## Config

Create:

- `~/.pi/agent/anyrouter.json`

Example:

```json
{
  "baseUrl": "https://anyrouter.top",
  "apiKey": "YOUR_ANYROUTER_KEY_OR_ENV_NAME",
  "retry": {
    "maxRetries": 10,
    "initialDelayMs": 1000,
    "maxDelayMs": 30000,
    "backoffMultiplier": 2,
    "jitter": true
  },
  "models": [
    {
      "id": "claude-opus-4-8",
      "name": "Claude Opus 4.8",
      "reasoning": true,
      "input": ["text"],
      "cost": {
        "input": 0,
        "output": 0,
        "cacheRead": 0,
        "cacheWrite": 0
      },
      "contextWindow": 200000,
      "maxTokens": 32000
    }
  ]
}
```

### Automatic retries

The optional root `retry` object applies to every account and to Claude SSE, Claude JSON, Codex SSE, Gemini JSON and Gemini SSE. It is re-read at the start of each model request, so retry-only changes apply to the next request without `/reload`. Registration changes such as accounts/models still require `/reload`.

| Setting | Default | Meaning |
| --- | --- | --- |
| `maxRetries` | `10` | Extra attempts after the first request; `10` permits at most 11 attempts per transport. Set `0` to disable. Integer, 0–1000. |
| `initialDelayMs` | `1000` | First backoff delay before jitter. Integer, 0–300000. |
| `maxDelayMs` | `30000` | Maximum wait between attempts. Integer, 0–300000; at least `initialDelayMs`. |
| `backoffMultiplier` | `2` | Delay multiplier after each failure, 1–10. Set `1` for fixed intervals. |
| `jitter` | `true` | Randomize each backoff to 50–100% of its computed value to spread concurrent requests. |

For a fixed two-second interval with more opportunities to get through, merge this into your existing configuration:

```json
{
  "retry": {
    "maxRetries": 30,
    "initialDelayMs": 2000,
    "maxDelayMs": 2000,
    "backoffMultiplier": 1,
    "jitter": false
  }
}
```

This allows 31 attempts, with up to 60 seconds of backoff plus the time spent waiting for each request. The policy bounds attempts and backoff; it does not impose a per-attempt or overall timeout. Pi's abort signal cancels both requests and backoff waits.

Retries cover HTTP `408`, `409`, `429`, `500`, `502`, `503`, `504`, `520`–`524`, `529`, fetch transport failures, interrupted response bodies, prematurely ended SSE, and structured transient SSE errors (such as `overloaded_error`). Authentication/invalid-request errors, malformed SSE and callback errors are returned immediately. Once any text, thinking or tool-call block has been emitted, the request is never replayed automatically. The same account, payload and session identifiers are used for all attempts; no account rotation occurs. An upstream request can still have been processed before a connection failure, so retries do not guarantee exactly-once upstream generation or billing.

`Retry-After` (seconds or HTTP date) and `retry-after-ms` are honored as minimum waits. If the server asks for a delay above `maxDelayMs`, the error is returned without retrying early. Configuration values are validated; unknown options and invalid values produce a configuration error. `PI_ANYROUTER_CC_MAX_RETRIES` takes precedence over `retry.maxRetries`.

### Optional total wait budget

`totalWaitTimeoutMs` caps how long a request may wait for its first model output. It is a root-level option, defaults to unlimited, and is re-read at the start of each request.

```json
{
  "baseUrl": "https://anyrouter.top",
  "apiKey": "YOUR_ANYROUTER_KEY_OR_ENV_NAME",
  "totalWaitTimeoutMs": 120000,
  "retry": { "maxRetries": 10 },
  "models": [{ "id": "gemini-4-neon" }]
}
```

| Setting | Default | Meaning |
| --- | --- | --- |
| `totalWaitTimeoutMs` | unset (unlimited) | Integer 1–86400000. Covers proxy failover, retries and backoff until the first text, thinking or tool-call output. |

The budget is released as soon as useful model output starts, so a long stream is never cut short by this setting. If output has already been received when the deadline is processed, the answer is kept; the deadline only stops requests that are still waiting. For Gemini JSON mode there is no progress before the full body arrives, so the budget covers the whole wait for that response. Operator cancellation always wins over the budget, and a budget stop is reported as an error rather than an abort.

### Waiting progress and error detail

While a request is waiting, the TUI status line shows the model, phase (`waiting headers`, `waiting response`, `retry backoff`), the route (`proxy 1/2`, `direct`, `env proxy`), the attempt counter and elapsed seconds. It is cleared on success, failure, cancellation, model change and session switch. Status text never becomes model content and is skipped entirely when no UI is attached.

When every configured route fails before response headers, the error names the last two attempted routes with their inferred phase (`dns`, `proxy-connect`, `connect`, `tls`, `headers` or `transport`), collected error codes and elapsed milliseconds. Every attempt stays attached to the error as `attempts`, and the debug dump records the same list. Proxy credentials, URL userinfo, bearer tokens and the request key are redacted. Phases are inferred from error codes and messages, not from wire-level instrumentation.

### Multiple accounts

To expose more than one AnyRouter key at the same time, define named accounts. Each account is registered as a separate Pi provider, so account selection is session-local through `/model` rather than a process-global switch:

```json
{
  "baseUrl": "https://anyrouter.top",
  "defaultAccount": "personal",
  "accounts": {
    "personal": {
      "apiKeyEnv": "ANYROUTER_PERSONAL_KEY"
    },
    "lab": {
      "apiKey": "PASTE_LAB_KEY_CONTENT_HERE"
    }
  },
  "models": [
    {
      "id": "claude-opus-4-8",
      "reasoning": true,
      "input": ["text"]
    }
  ]
}
```

Set `ANYROUTER_PERSONAL_KEY` in the environment. The `lab` entry demonstrates putting the literal key content directly in the configuration file; replace `PASTE_LAB_KEY_CONTENT_HERE` with the real key. `apiKeyEnv` is the unambiguous environment-variable form. An account may optionally define its own `baseUrl`.

The default account keeps the existing provider name `anyrouter`; other accounts use `anyrouter-<account-id>`, for example `anyrouter-lab`. Select them from `/model` or with `pi --model anyrouter-lab/claude-opus-4-8`. `PI_ANYROUTER_CC_API_KEY` remains a compatibility override for the default account only when `accounts` is configured.

Account rotation and automatic failover are intentionally not enabled: switching after a streamed response or tool call starts would be unsafe and could duplicate requests.

Add the GPT model exposed through AnyRouter's Claude Code/Anthropic Messages route as another entry:

```json
{
  "id": "gpt-6-astra-cc-format",
  "name": "GPT-6 Astra (Claude Code format)",
  "reasoning": true,
  "input": ["text"],
  "contextWindow": 200000,
  "maxTokens": 32000
}
```

Model routing is automatic: IDs containing the `cc-format` marker use the Claude Code messages adapter even when they start with `gpt` or `gemini`; ordinary GPT/Codex IDs continue to use Responses Lite and regular `gemini-*` IDs use native Gemini GenerateContent. You can explicitly force a route with `api: "anthropic-messages"` or `api: "openai-codex-responses"`.

For Gemini `*-cc-format` models, AnyRouter serves the Anthropic/Claude Code
wire protocol despite the Gemini model name. Pi preserves the latest thought
signature immediately before each corresponding `tool_use`. For text-only
assistant turns, thought blocks are replayed as ordinary text without their
signature, matching DSH behavior and avoiding stale signed-part layout checks
after history passes through other context processors. Signed thought/text bytes
are not sanitized or rewritten on this route. Signatures remain in Pi's native
`thinkingSignature` field rather than being copied into tool-call IDs.

History from a different provider or model in the same Pi session (for example
after switching between models) is converted the same way Pi's built-in
providers convert it: foreign `thinkingSignature`/reasoning blocks are dropped
instead of being replayed into the Gemini signed-thinking envelope, invalid
tool-call IDs are normalized (and matched on their tool results), errored or
aborted assistant messages are skipped, and orphaned tool calls receive
synthetic `No result provided` error results before the next message.

### Gemini models

Add the Gemini model IDs exposed by your account to `models`, for example `{ "id": "gemini-4-neon" }`. IDs starting with `gemini-` select the Google route automatically unless an explicit `api` overrides it; `api: "google-generative-ai"` also selects it for aliases without that prefix. The same `baseUrl` and AnyRouter account are used. For the Gemini route only, a trailing `/v1` or `/v1beta` on `baseUrl` is normalized to `/v1beta`.

Gemini defaults to **non-streaming JSON** (`geminiMode: "json"`). Set root `geminiMode` to `"sse"` for native streaming, or set `geminiMode` on an individual model to override the root value. This is independent of `PI_ANYROUTER_CC_STREAM_MODE`, which controls Claude only. Both modes preserve text, thinking, usage, signed parts and tool-call/result roundtrips. In JSON mode, Pi content events are emitted after the complete JSON response arrives; the upstream request remains non-streaming. A failure does not automatically switch the Gemini mode or account. `--thinking off` omits the reasoning override and leaves the upstream default in effect.

```json
{
  "geminiMode": "json",
  "proxy": {
    "urls": ["http://127.0.0.1:10808", "http://127.0.0.1:10920"],
    "headerTimeoutMs": 90000
  },
  "models": [
    { "id": "gemini-4-neon" },
    { "id": "gemini-4-carbon", "geminiMode": "sse" }
  ]
}
```

Merge these fields into your existing `anyrouter.json`, preserving base URL, keys and accounts. Replace or remove the example second proxy. Model-specific `geminiMode` takes precedence over the root value, which defaults to `"json"`. Mode/proxy changes are read at the next request; `/reload` is needed to load updated extension code or register changed accounts/models.

### Shared proxy configuration

Root `proxy` applies to **all accounts and adapters**: Claude JSON/SSE, Codex SSE and Gemini JSON/SSE. It uses the existing shared HTTP layer and requires no additional service.

SOCKS5 uses the installed Undici implementation, which currently marks this transport experimental. Prefer HTTP/HTTPS proxies when you require its stable transport path.

| Setting | Default | Behavior |
| --- | --- | --- |
| `proxy.urls` omitted | Environment | Preserve `HTTPS_PROXY` / `HTTP_PROXY` and `NO_PROXY`, including lowercase variants. |
| `proxy.urls: ["http://…", "socks5://…"]` | — | Try these HTTP, HTTPS or SOCKS5 proxies in order. Overrides environment proxy settings and `NO_PROXY`; never adds a direct fallback. |
| `proxy.urls: []` | — | Explicit direct connections, ignoring environment proxy settings. |
| `proxy.headerTimeoutMs` | `30000` | Integer 1–300000. For an explicit nonempty list, deadline per proxy until response headers arrive, including connection, TLS/tunnel setup, sending the request and waiting for generation. No effect on legacy environment routing. |

Each fetch starts at the first proxy. Connection failures, proxy handshake/authentication rejection and response-header timeouts advance to the next. After headers arrive, this timer is cleared; slower body generation can continue, and caller cancellation remains effective. Non-streaming generation can take longer before headers: increase `headerTimeoutMs` accordingly (the example uses 90 seconds).

HTTP responses from the endpoint, including 401/429/502, follow the existing HTTP retry policy instead of triggering an immediate proxy switch. Proxy 407/CONNECT handshake rejection is an exception. Caller cancellation, TLS certificate verification errors and invalid request options do not switch proxies. Body interruption does not switch proxies within that fetch; adapter retries may still run before any text, thinking or tool call is exposed, as described above.

If every proxy fails, a transport error reaches the existing retry policy, which may traverse the entire list again. The maximum sends per transport is `(retry.maxRetries + 1) × proxy count`. Set `retry.maxRetries: 0` for one traversal. Automatic Claude SSE-to-JSON fallback, when enabled, has its existing separate transport budget.

A socket failure or timeout can occur after the upstream accepted a POST: switching proxies cannot guarantee exactly-once execution or prevent duplicate billing. Failover messages identify proxy positions without printing URL credentials. TLS certificate verification stays enabled.

```bash
pi --model anyrouter/gemini-4-neon --no-session --no-tools -p "Reply with exactly OK"
```

You can also override config values with environment variables:

- `PI_ANYROUTER_CC_CONFIG`
- `PI_ANYROUTER_CC_BASE_URL`
- `PI_ANYROUTER_CC_API_KEY`
- `PI_ANYROUTER_CC_MAX_RETRIES` (overrides `retry.maxRetries`; default: `10`)
- `PI_ANYROUTER_CC_STREAM_MODE` (default: `force`)

Notes:

- For named accounts, `apiKey` is literal key content and `apiKeyEnv` names the environment variable containing the key. The legacy root `apiKey` continues accepting literal values or environment-variable names for compatibility.
- shell-command values like `"!command"` are intentionally not supported.
- this package reads `~/.pi/agent/anyrouter.json` by default rather than `models.json`.
- `PI_ANYROUTER_CC_STREAM_MODE=auto` tries SSE first and falls back to JSON only when the successful HTTP response has a non-SSE content type and no content was emitted. HTTP errors, exhausted retries, SSE errors and cancellation do not trigger a fresh JSON retry budget.
- `PI_ANYROUTER_CC_STREAM_MODE=force` uses SSE only; `PI_ANYROUTER_CC_STREAM_MODE=off` disables SSE.
- In a multi-account config, `defaultAccount` is required when more than one account is present; root `apiKey` and `accounts` cannot be used together.

## Use

After installation/configuration:

```text
/reload
/model
```

Choose a configured model, for example:

- `anyrouter / claude-opus-4-8`
- `anyrouter / gpt-5.6-sol`
- `anyrouter-lab / claude-opus-4-8`
- `anyrouter / gpt-6-astra-cc-format`

Or run directly:

```bash
pi --model anyrouter/gpt-5.6-sol
```

## Debugging

Enable request/response dumps:

```bash
PI_ANYROUTER_CC_DEBUG=1 pi --model anyrouter/gpt-5.6-sol -p "Reply with exactly OK"
```

Optional custom debug directory:

```bash
PI_ANYROUTER_CC_DEBUG=1 \
PI_ANYROUTER_CC_DEBUG_DIR=/tmp/anyrouter-cc-debug \
pi --model anyrouter/gpt-5.6-sol -p "Reply with exactly OK"
```

Default debug output directory:

- `.pi/anyrouter-cc-debug/`

For a response that unexpectedly refers to an earlier task, harness, or unavailable tool, first isolate session context before changing model/protocol settings. Across all adapters (Claude Code, Codex, and Gemini), the router collapses both flat `context.systemPrompt`/`context.tools` (Pi 0.x) and Pi 1.x `system` transcript deltas (`content`, `sections`, `toolsAdded`, `toolsRemoved`), preserves JSON schema constraints such as `additionalProperties` and `$defs`, resolves returned tool names case-insensitively against the active runtime tools, and merges adjacent plain-user turns (such as a user prompt followed by an extension `custom_message`) with blank-line separation so Anthropic-to-GenAI bridges do not fuse text across turn boundaries. Gemini cc-format forwards only tools available in the active Pi process and never pads missing tool declarations; the other Claude Code route retains its compatibility floor. Compare the request dump's `messages`, `system`, and `tools` fields with the exact test you intended. A clean `--no-session` test separates a fresh prompt from carried conversation history. Debug dumps contain prompt text and conversation history; keep them local and redact them before sharing.

Transient failures are retried according to the `retry` settings above. Each retry prints its number and delay to stderr; with debug enabled, a `phase: "retry"` record is also saved. Exhaustion returns a Pi error event with the final HTTP status and total attempts; it is not converted into a successful assistant text reply.

Claude uses SSE by default (`PI_ANYROUTER_CC_STREAM_MODE=force`); Gemini defaults to JSON and uses `geminiMode` independently. Gemini cc-format forwards exactly the tools present in the active Pi runtime; it never pads missing tools. Other Claude Code routes retain the established four-tool compatibility floor. If the Gemini upstream rejects a sparse list, enable the needed tools in Pi rather than advertising synthetic fallbacks; a declared tool that Pi cannot execute creates a misleading capability and a failing tool turn. For troubleshooting, you can force old behavior with:

```bash
PI_ANYROUTER_CC_STREAM_MODE=off pi --model anyrouter/claude-opus-4-8 -p "Reply with exactly OK"
```

## Share as a pi package

This repo is already structured as a pi package through `package.json`:

```json
{
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./src/index.ts"]
  }
}
```

That means users can install it with:

```bash
pi install git:github.com/lll9p/pi-anyrouter
```

## Publish checklist

### Publish to GitHub

```bash
git init
git add .
git commit -m "feat: add AnyRouter Claude and Codex adapters"
git branch -M main
git remote add origin git@github.com:lll9p/pi-anyrouter.git
git push -u origin main
```

### Optional npm publish

If you want npm distribution too:

```bash
npm publish
```

Then users can install with:

```bash
pi install npm:pi-anyrouter
```

## Important behavior

This package implements the Claude Code / Claude Agent SDK, Codex Responses Lite, and Gemini GenerateContent request shapes currently accepted by AnyRouter.

If AnyRouter changes its validation again, enable debug dumps and compare the request shape against fresh official client captures.

## Credits

Based on [pi-anyrouter-cc](https://github.com/phy-zhangzl/pi-anyrouter-cc) by zhenliangzhang, licensed under the MIT License.

This is an unofficial community project and is not affiliated with Anthropic, OpenAI, or AnyRouter.

## License

MIT. See [LICENSE](LICENSE) for the original and modification copyright notices.
