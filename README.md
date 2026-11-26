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

- Claude models (including AnyRouter's `gpt-6-astra-cc-format`) use `POST /v1/messages?beta=true` with Claude Code headers, system blocks, metadata, and Anthropic SSE conversion.
- Codex models use `POST /v1/responses` with the Codex Responses Lite headers/body shape and OpenAI Responses SSE conversion.
- Model IDs starting with `gemini-` (case-insensitive) default to the [Google Generative AI API](https://ai.google.dev/api/generate-content): `POST /v1beta/models/<id>:streamGenerateContent?alt=sse` with the selected AnyRouter key in `x-goog-api-key`.

## Features

- Registers provider: `anyrouter`
- Supports Claude Code and Codex Responses Lite request validation
- No local relay/proxy required
- Converts tool names to Claude Code naming
- Supports reasoning via `thinking` + `output_config`
- Built-in request/response debug dump
- Supplies a four-tool Claude Code compatibility floor for sparse Pi contexts (while preserving real Pi tools)
- Retries transient upstream failures like HTTP 520/502/503/504 automatically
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

The optional root `retry` object applies to every account and to Claude SSE, Claude JSON, Codex SSE and Gemini SSE. It is re-read at the start of each model request, so retry-only changes apply to the next request without `/reload`. Registration changes such as accounts/models still require `/reload`.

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

Model routing is automatic: IDs containing the `cc-format` marker use the Claude Code messages adapter even when they start with `gpt`; regular GPT/Codex IDs continue to use Responses Lite. You can explicitly force a route with `api: "anthropic-messages"` or `api: "openai-codex-responses"`.

### Gemini models

Add the Gemini model IDs exposed by your account to `models`, for example `{ "id": "gemini-4-neon" }`. IDs starting with `gemini-` select the Google route automatically unless an explicit `api` overrides it; `api: "google-generative-ai"` also selects it for aliases without that prefix. The same `baseUrl` and AnyRouter account are used. For the Gemini route only, a trailing `/v1` or `/v1beta` on `baseUrl` is normalized to `/v1beta`.

Gemini uses native SSE regardless of `PI_ANYROUTER_CC_STREAM_MODE`, which controls Claude only. An empty or unfinished stream is retried only if no content was emitted; there is no fallback to a different account or protocol. `--thinking off` omits the reasoning override and leaves the upstream default in effect.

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

Transient failures are retried according to the `retry` settings above. Each retry prints its number and delay to stderr; with debug enabled, a `phase: "retry"` record is also saved. Exhaustion returns a Pi error event with the final HTTP status and total attempts; it is not converted into a successful assistant text reply.

The runtime uses SSE by default (`PI_ANYROUTER_CC_STREAM_MODE=force`). AnyRouter's Claude Code route currently rejects sparse tool declarations; the adapter preserves configured Pi tools and adds compatibility schemas until four Claude-style tools are present. For troubleshooting, you can force old behavior with:

```bash
PI_ANYROUTER_CC_STREAM_MODE=off pi --model anyrouter/claude-opus-4-8 -p "Reply with exactly OK"
```

## Share as a pi package

This repo is already structured as a pi package through `package.json`:

```json
{
  "keywords": ["pi-package"],
  "pi": {
    "extensions": ["./index.ts"]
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
