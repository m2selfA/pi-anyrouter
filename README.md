# pi-anyrouter

A pi provider extension that adapts requests to the client-specific shapes accepted by AnyRouter.

It currently supports both **Claude Code / Claude Agent SDK** requests and **Codex Responses Lite** requests. It does not require a separate local relay process.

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

You can also override config values with environment variables:

- `PI_ANYROUTER_CC_CONFIG`
- `PI_ANYROUTER_CC_BASE_URL`
- `PI_ANYROUTER_CC_API_KEY`
- `PI_ANYROUTER_CC_MAX_RETRIES` (default: `10`)
- `PI_ANYROUTER_CC_STREAM_MODE` (default: `force`)

Notes:

- For named accounts, `apiKey` is literal key content and `apiKeyEnv` names the environment variable containing the key. The legacy root `apiKey` continues accepting literal values or environment-variable names for compatibility.
- shell-command values like `"!command"` are intentionally not supported.
- this package reads `~/.pi/agent/anyrouter.json` by default rather than `models.json`.
- `PI_ANYROUTER_CC_STREAM_MODE=auto` tries real SSE streaming first and falls back to the old non-stream JSON path if streaming fails before any content arrives.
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

If AnyRouter intermittently returns `HTTP 520` / `Origin Error`, this package retries transient upstream failures automatically with exponential backoff. You can tune the retry count with `PI_ANYROUTER_CC_MAX_RETRIES`.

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

This package implements the Claude Code / Claude Agent SDK and Codex Responses Lite request shapes currently accepted by AnyRouter.

If AnyRouter changes its validation again, enable debug dumps and compare the request shape against fresh official client captures.

## Credits

Based on [pi-anyrouter-cc](https://github.com/phy-zhangzl/pi-anyrouter-cc) by zhenliangzhang, licensed under the MIT License.

This is an unofficial community project and is not affiliated with Anthropic, OpenAI, or AnyRouter.

## License

MIT. See [LICENSE](LICENSE) for the original and modification copyright notices.
