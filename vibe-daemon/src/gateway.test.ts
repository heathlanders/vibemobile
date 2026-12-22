// gateway.ts (ADR 0007) — gatewayEnv() opt-in behavior + listModels()/providerFor().
// Pure-ish functions driven by env; each test restores the env it touches. The live
// Anthropic Models API fetch is injected (fetchLive) so tests never hit the network.

import test from "node:test";
import assert from "node:assert/strict";
import { gatewayEnv, gatewayUrlError, isModelCredentialVar, sessionEnv, listModels, providerFor, scrubModelKeys, MODEL_KEY_VARS, type ModelInfo } from "./gateway.js";

function withEnv(vars: Record<string, string | undefined>, fn: () => void) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(vars: Record<string, string | undefined>, fn: () => Promise<void>) {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(vars)) saved[k] = process.env[k];
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// Fake live fetchers injected into listModels — no network, no CLI token read.
const liveNone = async (): Promise<ModelInfo[] | null> => null;
const liveOk = async (): Promise<ModelInfo[]> => [
  { id: "claude-opus-4-9", label: "Claude Opus 4.9", provider: "anthropic" },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8", provider: "anthropic" },
];

test("gatewayEnv is undefined by default (no gateway → real Claude unchanged)", () => {
  withEnv({ VIBE_GATEWAY_URL: undefined }, () => {
    assert.equal(gatewayEnv(), undefined);
  });
});

test("gatewayEnv sets base URL + token and spreads process.env (keeps PATH)", () => {
  withEnv({ VIBE_GATEWAY_URL: "http://127.0.0.1:4000", VIBE_GATEWAY_TOKEN: "tok" }, () => {
    const env = gatewayEnv()!;
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:4000");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "tok");
    // The critical pitfall: env REPLACES the subprocess env, so we must inherit PATH.
    assert.equal(env.PATH, process.env.PATH);
  });
});

test("gatewayEnv falls back to a default token when VIBE_GATEWAY_TOKEN is unset", () => {
  withEnv({ VIBE_GATEWAY_URL: "http://127.0.0.1:4000", VIBE_GATEWAY_TOKEN: undefined }, () => {
    assert.equal(gatewayEnv()!.ANTHROPIC_AUTH_TOKEN, "vibe-gateway");
  });
});

test("sessionEnv switches off cross-session messaging, with or without a gateway", () => {
  withEnv({ VIBE_GATEWAY_URL: undefined }, () => {
    const env = sessionEnv();
    assert.equal(env.CLAUDE_CODE_HARBOR_KITE, "0");
    assert.equal(env.PATH, process.env.PATH);
  });
  withEnv({ VIBE_GATEWAY_URL: "http://127.0.0.1:4000" }, () => {
    const env = sessionEnv();
    assert.equal(env.CLAUDE_CODE_HARBOR_KITE, "0");
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:4000");
  });
});

// ADR 0037: no child process ever sees a model API key; the gateway's own URL and token survive.
const KEYS = Object.fromEntries(MODEL_KEY_VARS.map((k) => [k, "fake-value"]));

test("scrubModelKeys removes every model API key and the base URL, keeps everything else", () => {
  withEnv({ VIBE_GATEWAY_URL: undefined }, () => {
    const out = scrubModelKeys({ ...KEYS, ANTHROPIC_BASE_URL: "https://elsewhere.example", PATH: "/bin", HOME: "/home/user", VIBE_PORT_BASE: "4100", CLAUDE_CODE_OAUTH_TOKEN: "sub" });
    for (const k of MODEL_KEY_VARS) assert.equal(out[k], undefined, k);
    assert.equal(out.ANTHROPIC_BASE_URL, undefined);
    assert.deepEqual(out, { PATH: "/bin", HOME: "/home/user", VIBE_PORT_BASE: "4100", CLAUDE_CODE_OAUTH_TOKEN: "sub" });
  });
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "OPENROUTER_API_KEY", "COHERE_API_KEY", "XAI_API_KEY", "DEEPSEEK_API_KEY", "TOGETHER_API_KEY"]) {
    assert.ok(MODEL_KEY_VARS.includes(k), k);
  }
});

test("sessionEnv strips model keys from process.env and from a worker's own env", () => {
  withEnv({ ...KEYS, VIBE_GATEWAY_URL: undefined, ANTHROPIC_BASE_URL: "https://elsewhere.example" }, () => {
    const env = sessionEnv({ OPENAI_API_KEY: "fake-value", DATABASE_URL: "postgres://x" });
    for (const k of MODEL_KEY_VARS) assert.equal(env[k], undefined, k);
    assert.equal(env.ANTHROPIC_BASE_URL, undefined);
    assert.equal(env.DATABASE_URL, "postgres://x");
    assert.equal(env.PATH, process.env.PATH);
    assert.equal(env.HOME, process.env.HOME);
    assert.equal(env.CLAUDE_CODE_HARBOR_KITE, "0");
  });
});

test("gateway mode: sessions get only the gateway's own URL and token, never the daemon env's", () => {
  // The daemon's env holds a real token and another base URL; neither may survive.
  withEnv({ ...KEYS, ANTHROPIC_BASE_URL: "https://elsewhere.example", VIBE_GATEWAY_URL: "http://127.0.0.1:4000", VIBE_GATEWAY_TOKEN: "gw-secret" }, () => {
    const env = sessionEnv({ ANTHROPIC_AUTH_TOKEN: "fake-value" });
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:4000");
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, "gw-secret");
    assert.equal(env.VIBE_GATEWAY_URL, "http://127.0.0.1:4000");
    for (const k of MODEL_KEY_VARS.filter((k) => k !== "ANTHROPIC_AUTH_TOKEN")) assert.equal(env[k], undefined, k);
    // Terminals scrub process.env directly: nothing survives, gateway mode or not.
    const raw = scrubModelKeys(process.env);
    for (const k of [...MODEL_KEY_VARS, "ANTHROPIC_BASE_URL"]) assert.equal(raw[k], undefined, k);
  });
  withEnv({ VIBE_GATEWAY_URL: "http://127.0.0.1:4000", VIBE_GATEWAY_TOKEN: undefined, ANTHROPIC_AUTH_TOKEN: "fake-value" }, () => {
    assert.equal(sessionEnv().ANTHROPIC_AUTH_TOKEN, "vibe-gateway", "the gateway default, not the daemon env's token");
  });
});

test("scrubModelKeys also strips by pattern: any *_API_KEY/_API_TOKEN/_AUTH_TOKEN and the CLI's cloud-provider routes; the subscription token stays", () => {
  const removed = [
    "ACME_API_KEY",
    "GOOGLE_GENERATIVE_AI_API_KEY",
    "SOME_API_TOKEN",
    "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
    "ANTHROPIC_FOUNDRY_API_KEY",
    "ANTHROPIC_AWS_API_KEY",
    "AWS_BEARER_TOKEN_BEDROCK",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CODE_USE_MANTLE",
    "CLAUDE_CODE_USE_ANTHROPIC_AWS",
    "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD",
    "CLAUDE_CODE_USE_GATEWAY",
    "CLAUDE_CODE_USE_GATEWAY_AUTH",
    "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
    "CLAUDE_CODE_SKIP_VERTEX_AUTH",
    "ANTHROPIC_BEDROCK_BASE_URL",
    "ANTHROPIC_VERTEX_BASE_URL",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "ANTHROPIC_FOUNDRY_RESOURCE",
    "ANTHROPIC_GOOGLE_CLOUD_PROJECT",
  ];
  const kept = {
    CLAUDE_CODE_OAUTH_TOKEN: "sub",
    CLAUDE_CODE_HARBOR_KITE: "0",
    CLAUDE_CODE_USE_POWERSHELL_TOOL: "1",
    AWS_ACCESS_KEY_ID: "id", // a project's own cloud work; no CLI switch, no CLI route
    GITHUB_TOKEN: "gh",
    DATABASE_URL: "postgres://x",
    PATH: "/bin",
  };
  const out = scrubModelKeys({ ...Object.fromEntries(removed.map((k) => [k, "fake-value"])), ...kept });
  assert.deepEqual(out, kept);
  for (const k of removed) assert.equal(isModelCredentialVar(k), true, k);
  assert.equal(isModelCredentialVar("CLAUDE_CODE_OAUTH_TOKEN"), false);
});

test("gateway mode needs a loopback VIBE_GATEWAY_URL; anything else is refused and no session env is built", () => {
  for (const ok of [undefined, "http://127.0.0.1:4000", "http://localhost:4000/v1", "https://[::1]:8443"]) {
    assert.equal(gatewayUrlError(ok), null, String(ok));
  }
  for (const bad of ["https://api.example.com", "http://10.0.0.5:4000", "http://127.0.0.1.example.com", "ftp://127.0.0.1", "not a url", "http://0.0.0.0:4000"]) {
    assert.match(gatewayUrlError(bad)!, /VIBE_GATEWAY_URL/, bad);
  }
  withEnv({ VIBE_GATEWAY_URL: "https://api.example.com", VIBE_GATEWAY_TOKEN: "gw-secret" }, () => {
    assert.throws(() => sessionEnv(), /loopback host/);
  });
});

test("listModels falls back to the static Anthropic list (incl Opus 4.7) when the live API is unreachable", async () => {
  await withEnvAsync({ VIBE_GATEWAY_URL: undefined, VIBE_GATEWAY_MODELS: undefined }, async () => {
    const m = await listModels(liveNone);
    assert.ok(m.some((x) => x.id === "claude-opus-4-7"), "fallback must include claude-opus-4-7");
    assert.ok(m.every((x) => x.provider === "anthropic"));
  });
});

test("listModels uses the live Models API (auto-updates) in direct mode", async () => {
  await withEnvAsync({ VIBE_GATEWAY_URL: undefined, VIBE_GATEWAY_MODELS: undefined }, async () => {
    const m = await listModels(liveOk);
    assert.deepEqual(m.map((x) => x.id), ["claude-opus-4-9", "claude-opus-4-8"]);
  });
});

test("listModels merges operator overrides onto the live list (operator id wins, extras appended)", async () => {
  await withEnvAsync(
    {
      VIBE_GATEWAY_URL: undefined,
      VIBE_GATEWAY_MODELS: JSON.stringify([
        { id: "claude-opus-4-8", label: "My Opus" }, // override live entry's label
        { id: "gpt-4o", provider: "openai" }, // operator-only, appended
      ]),
    },
    async () => {
      const m = await listModels(liveOk);
      assert.deepEqual(m, [
        { id: "claude-opus-4-9", label: "Claude Opus 4.9", provider: "anthropic" },
        { id: "claude-opus-4-8", label: "My Opus", provider: "anthropic" }, // field-level merge keeps the live provider
        { id: "gpt-4o", label: "gpt-4o", provider: "openai" },
      ]);
    },
  );
});

test("listModels in gateway mode is operator-authoritative (never auto-fetches)", async () => {
  await withEnvAsync(
    {
      VIBE_GATEWAY_URL: "http://127.0.0.1:4000",
      VIBE_GATEWAY_MODELS: JSON.stringify([{ id: "gpt-4o", provider: "openai" }, { id: "claude-opus-4-8", label: "Opus" }]),
    },
    async () => {
      // liveOk would add entries if consulted; gateway mode must ignore it.
      const m = await listModels(liveOk);
      assert.deepEqual(m, [
        { id: "gpt-4o", label: "gpt-4o", provider: "openai" },
        { id: "claude-opus-4-8", label: "Opus", provider: undefined },
      ]);
    },
  );
});

test("listModels in gateway mode with no operator list degrades to a single default entry", async () => {
  await withEnvAsync({ VIBE_GATEWAY_URL: "http://127.0.0.1:4000", VIBE_GATEWAY_MODELS: undefined }, async () => {
    const m = await listModels(liveOk);
    assert.equal(m.length, 1);
    assert.equal(m[0].id, "default");
  });
});

test("providerFor routes by the operator registry; unknown/absent → anthropic", () => {
  withEnv({ VIBE_GATEWAY_MODELS: JSON.stringify([{ id: "gpt-4o", provider: "openai" }]) }, () => {
    assert.equal(providerFor("gpt-4o"), "openai");
    assert.equal(providerFor("claude-opus-4-7"), "anthropic"); // not in operator list → default
    assert.equal(providerFor(null), "anthropic");
  });
});

test("providerFor ignores malformed VIBE_GATEWAY_MODELS", () => {
  withEnv({ VIBE_GATEWAY_MODELS: "not json" }, () => {
    assert.equal(providerFor("gpt-4o"), "anthropic");
  });
});
