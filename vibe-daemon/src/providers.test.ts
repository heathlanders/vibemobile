// providers.ts (ADR 0016) — provider table, `provider:model` routing, live model
// discovery (fake fetch, no network), registry merge + pricing via gateway.ts.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  clearDiscoveryCache,
  discoverNativeModels,
  isConfigured,
  isNativeProvider,
  nativeModel,
  splitModelId,
} from "./providers.js";
import { listModels, priceFor, providerFor, upstreamModel } from "./gateway.js";

const KEYS = [
  "OPENAI_API_KEY",
  "GOOGLE_GENERATIVE_AI_API_KEY",
  "XAI_API_KEY",
  "MISTRAL_API_KEY",
  "DEEPSEEK_API_KEY",
  "GROQ_API_KEY",
  "OPENROUTER_API_KEY",
  "VIBE_OLLAMA_URL",
  "VIBE_MODELS_FILE",
  "VIBE_GATEWAY_URL",
  "VIBE_GATEWAY_MODELS",
];

// Run with ONLY [vars] set among the provider/registry env; restore afterwards.
async function withOnly(vars: Record<string, string>, fn: () => Promise<void> | void) {
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  process.env.VIBE_MODELS_FILE = "/nonexistent/models.json"; // never read the operator's real file
  Object.assign(process.env, vars);
  clearDiscoveryCache();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearDiscoveryCache();
  }
}

function fakeFetch(routes: Record<string, unknown>, seen: string[] = []) {
  return (async (url: string) => {
    seen.push(url);
    const body = routes[url];
    return { ok: body !== undefined, json: async () => body } as Response;
  }) as unknown as typeof fetch;
}

test("splitModelId: first colon splits, only for native providers", () => {
  assert.deepEqual(splitModelId("openai:gpt-5"), { provider: "openai", model: "gpt-5" });
  assert.deepEqual(splitModelId("ollama:llama3:8b"), { provider: "ollama", model: "llama3:8b" });
  assert.deepEqual(splitModelId("openrouter:meta/llama-4"), { provider: "openrouter", model: "meta/llama-4" });
  assert.equal(splitModelId("claude-opus-4-8"), null);
  assert.equal(splitModelId("anthropic:claude"), null); // Claude never routes native
  assert.equal(splitModelId("evil:thing"), null);
});

test("providerFor: prefix wins, else operator registry, else anthropic", async () => {
  await withOnly({ VIBE_GATEWAY_MODELS: JSON.stringify([{ id: "gpt-4o", provider: "openai" }]) }, () => {
    assert.equal(providerFor("xai:grok-4"), "xai");
    assert.equal(providerFor("gpt-4o"), "openai");
    assert.equal(providerFor("claude-sonnet-4-6"), "anthropic");
    assert.equal(upstreamModel("google:gemini-2.5-pro"), "gemini-2.5-pro");
    assert.equal(upstreamModel("gpt-4o"), "gpt-4o");
  });
  for (const p of ["openai", "google", "xai", "mistral", "deepseek", "groq", "openrouter", "ollama"]) {
    assert.equal(isNativeProvider(p), true, p);
  }
  assert.equal(isNativeProvider("anthropic"), false);
});

const KEYED = ["openai", "google", "xai", "mistral", "deepseek", "groq", "openrouter"];
// Every keyed provider's key set (fake values), as if the daemon's env held them all.
const ALL_KEYS = Object.fromEntries(KEYS.filter((k) => k.endsWith("_KEY")).map((k) => [k, "fake-value"]));

test("subscription only (ADR 0037): a keyed provider is refused even with its key in env; Ollama still runs", async () => {
  await withOnly({ ...ALL_KEYS, VIBE_OLLAMA_URL: "http://127.0.0.1:11434/v1" }, () => {
    for (const p of KEYED) {
      assert.equal(isConfigured(p), false, p);
      assert.throws(() => nativeModel(p, "m"), /disabled: it bills an API key/, p);
    }
    assert.equal(isConfigured("ollama"), true);
    assert.ok(nativeModel("ollama", "llama3:8b"));
  });
  await withOnly({}, () => {
    assert.equal(isConfigured("ollama"), false);
    assert.throws(() => nativeModel("ollama", "llama3:8b"), /not configured/);
  });
});

test("discovery: keyed providers are never probed or offered, even with keys; Ollama is", async () => {
  await withOnly({ ...ALL_KEYS, VIBE_OLLAMA_URL: "http://127.0.0.1:11434/v1" }, async () => {
    const seen: string[] = [];
    const f = fakeFetch(
      {
        "https://api.openai.com/v1/models": { data: [{ id: "gpt-5" }] },
        "https://openrouter.ai/api/v1/models": { data: [{ id: "deepseek/deepseek-r1" }] },
        "http://127.0.0.1:11434/v1/models": { data: [{ id: "llama3:8b" }, { id: "nomic-embed-text" }] },
      },
      seen,
    );
    const models = await discoverNativeModels(f);
    assert.deepEqual(models.map((m) => m.id), ["ollama:llama3:8b"], "chat models only, namespaced");
    assert.deepEqual(seen, ["http://127.0.0.1:11434/v1/models"], "no keyed provider is called");

    await discoverNativeModels(f);
    assert.equal(seen.length, 1, "second call served from cache");
  });
});

test("listModels (direct mode) offers no keyed provider's models, even with keys in env", async () => {
  await withOnly({ ...ALL_KEYS }, async () => {
    const live = async () => [{ id: "claude-opus-4-8", label: "Claude Opus 4.8", provider: "anthropic" }];
    const f = fakeFetch({ "https://api.openai.com/v1/models": { data: [{ id: "gpt-5" }] } });
    const m = await listModels(live, () => discoverNativeModels(f));
    assert.deepEqual(m.map((x) => x.id), ["claude-opus-4-8"]);
  });
});

test("discovery fails soft: a dead endpoint yields no models, not an error", async () => {
  await withOnly({ VIBE_OLLAMA_URL: "http://127.0.0.1:11434/v1" }, async () => {
    const boom = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    assert.deepEqual(await discoverNativeModels(boom), []);
  });
});

test("listModels appends discovered models; the models file annotates them", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vibe-models-"));
  const file = path.join(dir, "models.json");
  fs.writeFileSync(file, JSON.stringify([{ id: "openai:gpt-5", price: { in: 1.25, out: 10 }, tags: ["coding", "reasoning"] }]));
  await withOnly({}, async () => {
    process.env.VIBE_MODELS_FILE = file;
    const live = async () => [{ id: "claude-opus-4-8", label: "Claude Opus 4.8", provider: "anthropic" }];
    const discover = async () => [{ id: "openai:gpt-5", label: "gpt-5", provider: "openai" }];
    const m = await listModels(live, discover);
    assert.deepEqual(m, [
      { id: "claude-opus-4-8", label: "Claude Opus 4.8", provider: "anthropic" },
      { id: "openai:gpt-5", label: "gpt-5", provider: "openai", price: { in: 1.25, out: 10 }, tags: ["coding", "reasoning"] },
    ]);
    assert.deepEqual(priceFor("openai:gpt-5"), { in: 1.25, out: 10 });
  });
  fs.rmSync(dir, { recursive: true });
});
