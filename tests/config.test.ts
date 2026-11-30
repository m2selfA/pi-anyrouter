import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { getAccountForProvider, loadSourceProvider, providerNameForAccount } from "../src/config.js";

type EnvValues = Record<string, string | undefined>;

function withEnv(values: EnvValues, action: () => void) {
  const previous = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(values)) {
    previous.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    action();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function writeConfig(value: unknown) {
  const directory = mkdtempSync(join(tmpdir(), "pi-anyrouter-config-"));
  const path = join(directory, "anyrouter.json");
  writeFileSync(path, JSON.stringify(value), "utf8");
  return { path, cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

const models = [{ id: "claude-opus-4-8" }];

function clearOverrides() {
  return {
    PI_ANYROUTER_CC_API_KEY: undefined,
    PI_ANYROUTER_CC_BASE_URL: undefined,
    TEST_ANYROUTER_PERSONAL_KEY: undefined,
    TEST_ANYROUTER_LITERAL_CONTENT: undefined,
    TEST_ANYROUTER_MISSING_KEY: undefined,
  };
}

test("keeps the legacy single-key config as the anyrouter provider", () => {
  const config = writeConfig({ baseUrl: "https://legacy.example", apiKey: "legacy-secret", models });
  try {
    withEnv(clearOverrides(), () => {
      const source = loadSourceProvider(config.path);
      assert.equal(source.geminiMode, "json");
      assert.deepEqual(source.proxy, { urls: undefined, headerTimeoutMs: 30000 });
      assert.equal(source.defaultAccount, "default");
      assert.equal(source.baseUrl, "https://legacy.example");
      assert.equal(source.apiKey, "legacy-secret");
      assert.deepEqual(Object.keys(source.accounts), ["default"]);
      assert.equal(source.accounts.default.providerName, "anyrouter");
      assert.equal(getAccountForProvider(source, "anyrouter").apiKey, "legacy-secret");
    });
  } finally {
    config.cleanup();
  }
});

test("loads independent named accounts and maps the default to anyrouter", () => {
  const config = writeConfig({
    baseUrl: "https://shared.example",
    defaultAccount: "personal",
    accounts: {
      personal: { apiKeyEnv: "TEST_ANYROUTER_PERSONAL_KEY" },
      lab: { apiKey: "TEST_ANYROUTER_LITERAL_CONTENT", baseUrl: "https://lab.example" },
    },
    models,
  });
  try {
    withEnv({ ...clearOverrides(), TEST_ANYROUTER_PERSONAL_KEY: "personal-secret", TEST_ANYROUTER_LITERAL_CONTENT: "wrong-env-value" }, () => {
      const source = loadSourceProvider(config.path);
      assert.equal(source.defaultAccount, "personal");
      assert.equal(source.accounts.personal.providerName, "anyrouter");
      assert.equal(source.accounts.lab.providerName, "anyrouter-lab");
      assert.equal(source.accounts.personal.apiKey, "personal-secret");
      assert.equal(source.accounts.lab.apiKey, "TEST_ANYROUTER_LITERAL_CONTENT");
      assert.equal(source.accounts.lab.baseUrl, "https://lab.example");
      assert.equal(getAccountForProvider(source, "anyrouter-lab").apiKey, "TEST_ANYROUTER_LITERAL_CONTENT");
      assert.throws(() => getAccountForProvider(source, "anyrouter-removed"), /No configured AnyRouter account/);
      assert.equal(providerNameForAccount("personal", "personal"), "anyrouter");
      assert.equal(providerNameForAccount("lab", "personal"), "anyrouter-lab");
    });
  } finally {
    config.cleanup();
  }
});

test("keeps the legacy API key override scoped to the default account", () => {
  const config = writeConfig({
    baseUrl: "https://shared.example",
    defaultAccount: "personal",
    accounts: {
      personal: { apiKey: "personal-config" },
      lab: { apiKey: "lab-config" },
    },
    models,
  });
  try {
    withEnv({ ...clearOverrides(), PI_ANYROUTER_CC_API_KEY: "personal-override" }, () => {
      const source = loadSourceProvider(config.path);
      assert.equal(source.accounts.personal.apiKey, "personal-override");
      assert.equal(source.accounts.lab.apiKey, "lab-config");
    });
  } finally {
    config.cleanup();
  }
});

test("validates the optional total wait budget and keeps it absent by default", () => {
  const disabled = writeConfig({ baseUrl: "https://legacy.example", apiKey: "legacy-secret", models });
  const enabled = writeConfig({ baseUrl: "https://legacy.example", apiKey: "legacy-secret", totalWaitTimeoutMs: 120000, models });
  try {
    withEnv(clearOverrides(), () => {
      assert.equal(loadSourceProvider(disabled.path).totalWaitTimeoutMs, undefined);
      assert.equal(loadSourceProvider(enabled.path).totalWaitTimeoutMs, 120000);
      for (const value of [0, -1, 1.5, 86400001, "100", null]) {
        const invalid = writeConfig({ baseUrl: "https://legacy.example", apiKey: "legacy-secret", totalWaitTimeoutMs: value, models });
        try { assert.throws(() => loadSourceProvider(invalid.path), /totalWaitTimeoutMs/); } finally { invalid.cleanup(); }
      }
    });
  } finally { disabled.cleanup(); enabled.cleanup(); }
});

test("rejects ambiguous account configuration without leaking key material", () => {
  const missingDefault = writeConfig({
    baseUrl: "https://shared.example",
    accounts: { personal: { apiKey: "personal-secret" }, lab: { apiKey: "lab-secret" } },
    models,
  });
  const bothKeySources = writeConfig({
    baseUrl: "https://shared.example",
    accounts: { personal: { apiKey: "personal-secret", apiKeyEnv: "TEST_ANYROUTER_PERSONAL_KEY" } },
    models,
  });
  const missingEnv = writeConfig({
    baseUrl: "https://shared.example",
    accounts: { personal: { apiKeyEnv: "TEST_ANYROUTER_MISSING_KEY" } },
    models,
  });
  try {
    withEnv(clearOverrides(), () => {
      assert.throws(() => loadSourceProvider(missingDefault.path), /defaultAccount/);
      assert.throws(() => loadSourceProvider(bothKeySources.path), /both apiKey and apiKeyEnv/);
      assert.throws(() => loadSourceProvider(missingEnv.path), (error) => {
        assert.match(String(error), /TEST_ANYROUTER_MISSING_KEY/);
        assert.doesNotMatch(String(error), /personal-secret|lab-secret/);
        return true;
      });
    });
  } finally {
    missingDefault.cleanup();
    bothKeySources.cleanup();
    missingEnv.cleanup();
  }
});

test("loads root Gemini mode, model overrides and shared proxy settings", () => {
  const config = writeConfig({ baseUrl: "https://shared.example", apiKey: "fixture-secret", geminiMode: "sse", proxy: { urls: ["http://127.0.0.1:10808"], headerTimeoutMs: 45000 }, models: [{ id: "gemini-4-neon", geminiMode: "json" }] });
  try {
    withEnv(clearOverrides(), () => {
      const source = loadSourceProvider(config.path);
      assert.equal(source.geminiMode, "sse");
      assert.equal(source.models[0].geminiMode, "json");
      assert.deepEqual(source.proxy, { urls: ["http://127.0.0.1:10808/"], headerTimeoutMs: 45000 });
    });
  } finally { config.cleanup(); }
});

for (const overrides of [
  { geminiMode: "auto" }, { geminiMode: null },
  { models: [{ id: "gemini-4-neon", geminiMode: "stream" }] },
  { proxy: null }, { proxy: { urls: "http://proxy" } },
  { proxy: { urls: ["http://user:private-password@proxy/path"] } },
  { proxy: { headerTimeoutMs: null } }, { proxy: { headerTimeoutMs: -1 } },
]) test(`rejects invalid Gemini/proxy configuration ${JSON.stringify(overrides).replace("private-password", "***")}`, () => {
  const config = writeConfig({ baseUrl: "https://shared.example", apiKey: "fixture-secret", models, ...overrides });
  try {
    withEnv(clearOverrides(), () => {
      assert.throws(() => loadSourceProvider(config.path), error => {
        assert.match(String(error), /geminiMode|proxy/);
        assert.doesNotMatch(String(error), /private-password|fixture-secret/);
        return true;
      });
    });
  } finally { config.cleanup(); }
});
