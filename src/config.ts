import { readFileSync } from "node:fs";
import { resolveProxyConfig } from "./http.js";
import { resolveRetryConfig } from "./retry.js";
import {
  CONFIG_PATH,
  type GeminiMode,
  type LoadedProvider,
  type LoadedProviderAccount,
  PROVIDER_NAME,
  type ProviderAccountConfig,
  type ProviderConfigFile,
} from "./types.js";
import { resolveTotalWaitTimeoutMs } from "./wait-budget.js";

export function resolveGeminiMode(value: unknown = "json"): GeminiMode {
  if (value !== "json" && value !== "sse") throw new Error('geminiMode must be "json" or "sse".');
  return value;
}

const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveConfigValue(value?: unknown) {
  if (!value) return "";
  if (typeof value !== "string") throw new Error("apiKey values must be strings.");
  if (value.startsWith("!")) {
    throw new Error("anyrouter does not support shell-command apiKey values. Use a literal key, env var name, or PI_ANYROUTER_CC_API_KEY.");
  }
  return process.env[value] || value;
}

function validateAccountId(accountId: string) {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error(`Invalid AnyRouter account id "${accountId}". Use letters, digits, ".", "_" or "-", starting with a letter or digit.`);
  }
}

function resolveAccountKey(accountId: string, account: ProviderAccountConfig, override?: string) {
  const apiKeyValue = account.apiKey;
  const apiKeyEnv = account.apiKeyEnv;

  if (apiKeyValue !== undefined && apiKeyEnv !== undefined) {
    throw new Error(`Account "${accountId}" cannot define both apiKey and apiKeyEnv.`);
  }
  if (apiKeyValue !== undefined && (typeof apiKeyValue !== "string" || !apiKeyValue.trim())) {
    throw new Error(`Account "${accountId}" has an invalid apiKey.`);
  }
  if (apiKeyValue?.startsWith("!")) {
    throw new Error(`Account "${accountId}" does not support shell-command apiKey values.`);
  }
  if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== "string" || !apiKeyEnv.trim())) {
    throw new Error(`Account "${accountId}" has an invalid apiKeyEnv.`);
  }

  if (override) return override;

  if (apiKeyEnv !== undefined) {
    const apiKey = process.env[apiKeyEnv];
    if (!apiKey) {
      throw new Error(`Missing apiKey for account "${accountId}": environment variable "${apiKeyEnv}" is not set.`);
    }
    return apiKey;
  }

  if (apiKeyValue !== undefined) return apiKeyValue;

  throw new Error(`Missing apiKey for account "${accountId}". Set apiKey or apiKeyEnv.`);
}

function resolveAccountBaseUrl(accountId: string, account: ProviderAccountConfig, configuredBaseUrl: string, baseUrlOverride?: string) {
  if (account.baseUrl !== undefined && (typeof account.baseUrl !== "string" || !account.baseUrl.trim())) {
    throw new Error(`Account "${accountId}" has an invalid baseUrl.`);
  }
  return baseUrlOverride || account.baseUrl || configuredBaseUrl;
}

export function providerNameForAccount(accountId: string, defaultAccount: string) {
  return accountId === defaultAccount ? PROVIDER_NAME : `${PROVIDER_NAME}-${accountId}`;
}

function buildAccount(
  accountId: string,
  account: ProviderAccountConfig,
  defaultAccount: string,
  configuredBaseUrl: string,
  baseUrlOverride: string | undefined,
  apiKeyOverride: string | undefined,
): LoadedProviderAccount {
  validateAccountId(accountId);
  return {
    id: accountId,
    providerName: providerNameForAccount(accountId, defaultAccount),
    baseUrl: resolveAccountBaseUrl(accountId, account, configuredBaseUrl, baseUrlOverride),
    apiKey: resolveAccountKey(accountId, account, accountId === defaultAccount ? apiKeyOverride : undefined),
  };
}

export function loadSourceProvider(configPath = CONFIG_PATH): LoadedProvider {
  let content = "";
  try {
    content = readFileSync(configPath, "utf8");
  } catch {
    throw new Error(`Config file not found: ${configPath}. Create ~/.pi/agent/anyrouter.json or set PI_ANYROUTER_CC_CONFIG.`);
  }

  let parsed: ProviderConfigFile;
  try {
    const value: unknown = JSON.parse(content);
    if (!isRecord(value)) throw new Error("the root value must be an object");
    parsed = value as ProviderConfigFile;
  } catch (error) {
    throw new Error(`Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  if (parsed.baseUrl !== undefined && (typeof parsed.baseUrl !== "string" || !parsed.baseUrl.trim())) {
    throw new Error(`Invalid baseUrl in ${configPath}.`);
  }
  const baseUrlOverride = process.env.PI_ANYROUTER_CC_BASE_URL || undefined;
  const configuredBaseUrl = parsed.baseUrl;
  if (!baseUrlOverride && !configuredBaseUrl) {
    throw new Error(`Missing baseUrl in ${configPath}. You can also set PI_ANYROUTER_CC_BASE_URL.`);
  }
  const sharedBaseUrl = baseUrlOverride || configuredBaseUrl;
  if (!sharedBaseUrl) throw new Error(`Missing baseUrl in ${configPath}.`);

  const models = Array.isArray(parsed.models) ? parsed.models : [];
  if (!models.length) throw new Error(`No models configured in ${configPath}. Add at least one model entry.`);

  const apiKeyOverride = process.env.PI_ANYROUTER_CC_API_KEY || undefined;
  const accounts: Record<string, LoadedProviderAccount> = {};
  let defaultAccount: string;

  if (parsed.accounts !== undefined) {
    if (!isRecord(parsed.accounts)) {
      throw new Error(`Invalid accounts in ${configPath}: expected an object keyed by account id.`);
    }
    if (parsed.apiKey !== undefined) {
      throw new Error(`Config ${configPath} cannot define both root apiKey and accounts.`);
    }

    const accountIds = Object.keys(parsed.accounts);
    if (!accountIds.length) throw new Error(`No accounts configured in ${configPath}.`);
    for (const accountId of accountIds) validateAccountId(accountId);

    if (parsed.defaultAccount !== undefined && (typeof parsed.defaultAccount !== "string" || !parsed.defaultAccount.trim())) {
      throw new Error(`Invalid defaultAccount in ${configPath}.`);
    }
    defaultAccount = parsed.defaultAccount || (accountIds.length === 1 ? accountIds[0] : "");
    if (!defaultAccount || !accountIds.includes(defaultAccount)) {
      throw new Error(`defaultAccount must name one of the configured accounts in ${configPath}.`);
    }

    for (const accountId of accountIds) {
      const rawAccount = parsed.accounts[accountId];
      if (!isRecord(rawAccount)) throw new Error(`Invalid configuration for account "${accountId}".`);
      accounts[accountId] = buildAccount(accountId, rawAccount as ProviderAccountConfig, defaultAccount, sharedBaseUrl, baseUrlOverride, apiKeyOverride);
    }
  } else {
    if (parsed.defaultAccount !== undefined) {
      throw new Error(`defaultAccount requires accounts in ${configPath}.`);
    }
    defaultAccount = "default";
    accounts[defaultAccount] = buildAccount(defaultAccount, { apiKey: parsed.apiKey }, defaultAccount, sharedBaseUrl, baseUrlOverride, apiKeyOverride);
  }

  const geminiMode = resolveGeminiMode(parsed.geminiMode);
  for (const model of models) if (model.geminiMode !== undefined) resolveGeminiMode(model.geminiMode);
  const proxy = resolveProxyConfig(parsed.proxy);
  const retry = resolveRetryConfig(parsed.retry);
  const totalWaitTimeoutMs = resolveTotalWaitTimeoutMs(parsed.totalWaitTimeoutMs);
  const selected = accounts[defaultAccount];
  return {
    geminiMode,
    proxy,
    retry,
    totalWaitTimeoutMs,
    baseUrl: selected.baseUrl,
    apiKey: selected.apiKey,
    defaultAccount,
    accounts,
    models,
  };
}

export function getAccountForProvider(source: LoadedProvider, providerName: string) {
  const account = Object.values(source.accounts).find((candidate) => candidate.providerName === providerName);
  if (!account) {
    throw new Error(`No configured AnyRouter account for provider "${providerName}". Run /reload after updating the account configuration.`);
  }
  return account;
}
