// Discovery resilience: single-flight across concurrent plugin instances (one spawn),
// and stale-cache fallback when discovery fails so the provider still registers models.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./helpers.mjs";

// models.dev is a network call: point it at a closed port so the catalog falls back at once.
process.env.OPENCODE_MODELS_URL = "http://127.0.0.1:9";
const { ACPPlugin } = await import("../dist/plugin/index.js");

const FAKE = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "acp-discovery-"));
let seq = 0;

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

function setupPlugin({ options = {}, env = {}, added = [], model, session }) {
  const disposable = () => ({ dispose: async () => {} });
  const store = new Map([["build", { id: "build", name: "build", permissions: [], mode: "primary" }]]);
  const editorFor = {
    list: () => [...store.values()],
    get: (id) => store.get(id),
    default() {},
    remove(id) { store.delete(id); },
    update(id, fn) {
      if (!store.has(id)) store.set(id, { id, name: id, permissions: [], mode: "primary" });
      fn(store.get(id));
    },
  };
  const ctx = {
    options: { ...options, env },
    app: { version: "2.0.99" },
    provider: { transform: async (fn) => fn({ get: () => undefined, add(entry) { added.push(entry); } }) },
    agent: { transform: async (fn) => fn(editorFor) },
    ...(model ? { model } : {}),
    session: {
      hook: async () => disposable(),
      get: async () => ({ location: { directory: "/work/app" } }),
      ...session,
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    permission: { hook: async () => disposable() },
    tool: { hook: async () => disposable() },
  };
  return ACPPlugin.setup(ctx);
}

test("discovery: an expired cache still registers the last known models when discovery fails", async () => {
  const dir = join(root, `config-${seq++}`);
  const fail = join(root, `fail-${seq++}.mjs`);
  // Answers `initialize` with a JSON-RPC error so discoverAgent rejects at once.
  writeFileSync(fail, [
    `import { createInterface } from "node:readline";`,
    `createInterface({ input: process.stdin }).on("line", (line) => {`,
    `  let msg; try { msg = JSON.parse(line); } catch { return; }`,
    `  if (msg.id !== undefined && msg.method === "initialize")`,
    `    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "discovery boom" } }) + "\\n");`,
    `});`,
  ].join("\n"));
  const command = process.execPath;
  const args = [fail];
  const claudeExecutable = "/bin/true";
  const modelKey = hash(JSON.stringify({ c: command, a: args, cd: dir, ce: claudeExecutable, v: 3, b: process.env.ANTHROPIC_BASE_URL }));
  const cacheDir = join(homedir(), ".acp-model-provider");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "discovery.json"), JSON.stringify({
    ts: Date.now() - 2 * 60 * 60 * 1000, // expired (TTL is 1h)
    key: modelKey,
    data: {
      models: [{ id: "claude-sonnet-stale", name: "Stale Sonnet" }],
      modes: [],
      promptCaps: {},
      agentVersion: "0.112.0",
    },
  }));

  const added = [];
  const cleanup = await setupPlugin({
    options: { command, args, claudeExecutable, claudeCode: { configDir: dir } },
    added,
  });
  try {
    const models = added[0]?.models ?? [];
    assert.ok(models.some((m) => String(m.id) === "claude-sonnet-stale"), `expected stale model, got ${models.map((m) => String(m.id))}`);
  } finally {
    await cleanup();
  }
});

test("discovery: concurrent plugin instances share a single spawn", async () => {
  const dir = join(root, `config-${seq++}`);
  const spawnLog = join(root, `spawns-${seq++}.log`);
  const script = join(root, `count-${seq++}.mjs`);
  writeFileSync(script, [
    `import { appendFileSync } from "node:fs";`,
    `appendFileSync(process.env.SPAWN_LOG, "x\\n");`,
    `await import(process.env.REAL_FAKE);`,
  ].join("\n"));
  const options = {
    command: process.execPath,
    args: [script],
    claudeExecutable: "/bin/true",
    claudeCode: { configDir: dir },
  };
  const env = { SPAWN_LOG: spawnLog, REAL_FAKE: pathToFileURL(FAKE).href, FAKE_CUSTOM_AGENTS: "[]" };

  const addedA = [];
  const addedB = [];
  const pa = setupPlugin({ options, env, added: addedA });
  const pb = setupPlugin({ options, env, added: addedB });
  const [cleanupA, cleanupB] = await Promise.all([pa, pb]);
  try {
    const spawns = readFileSync(spawnLog, "utf8").split("\n").filter(Boolean);
    assert.equal(spawns.length, 1, "both instances must share one discoverAgent spawn");
    assert.ok(addedA[0]?.models?.length || addedB[0]?.models?.length, "provider registered with models");
  } finally {
    await cleanupA();
    await cleanupB();
  }
});

test("context windows: a reported window is cached, applied by the model transform and reloaded", async () => {
  const { contextWindowListeners } = await import("../dist/provider/model.js");
  const dir = join(root, `config-${seq++}`);
  const command = process.execPath;
  const args = [join(root, "unused.mjs")];
  const claude = "/bin/true";
  const modelKey = hash(JSON.stringify({ c: command, a: args, cd: dir, ce: claude, v: 3, b: process.env.ANTHROPIC_BASE_URL }));
  const cacheDir = join(homedir(), ".acp-model-provider");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "discovery.json"), JSON.stringify({
    ts: Date.now(), key: modelKey,
    data: { models: [{ id: "default", name: "Default" }, { id: "haiku", name: "Haiku" }], modes: [], promptCaps: {}, agentVersion: "0.112.0" },
  }));

  let transform;
  let reloaded;
  const reload = new Promise((r) => { reloaded = r; });
  const added = [];
  const cleanup = await setupPlugin({
    options: { command, args, claudeExecutable: claude, claudeAgents: false, claudeCode: { configDir: dir }, contextWindows: { default: 500_000 } },
    added,
    model: { transform: async (fn) => { transform = fn; return { dispose: async () => {} }; }, reload: async () => reloaded() },
  });
  try {
    assert.ok(transform, "model transform registered");
    for (const fn of contextWindowListeners()) fn("haiku", 1_000_000);
    await Promise.race([reload, new Promise((_, rej) => setTimeout(() => rej(new Error("no reload")), 5000))]);
    const models = new Map((added[0]?.models ?? []).map((m) => [String(m.id), { ...m, limit: { ...m.limit } }]));
    assert.equal(models.get("haiku").limit.context, 200_000, "catalogue figure before");
    transform({ get: (p, id) => (p === "acp" ? models.get(id) : undefined), update: (p, id, fn) => fn(models.get(id)) });
    assert.equal(models.get("haiku").limit.context, 1_000_000, "learned window");
    assert.equal(models.get("default").limit.context, 500_000, "user override");
    const cache = readFileSync(join(cacheDir, "context-windows.json"), "utf8");
    assert.ok(cache.includes("1000000"), "learned window cached");
  } finally {
    await cleanup();
  }
  assert.equal([...contextWindowListeners()].length, 0, "listener removed on dispose");
});

test("followModelSwitch: OpenCode's session is moved to the model Claude Code went on with", async () => {
  const { modelSwitchListeners } = await import("../dist/provider/model.js");
  const dir = join(root, `config-${seq++}`);
  const command = process.execPath;
  const args = [join(root, "unused.mjs")];
  const claude = "/bin/true";
  const cacheDir = join(homedir(), ".acp-model-provider");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "discovery.json"), JSON.stringify({
    ts: Date.now(), key: hash(JSON.stringify({ c: command, a: args, cd: dir, ce: claude, v: 3, b: process.env.ANTHROPIC_BASE_URL })),
    data: { models: [{ id: "sonnet", name: "Sonnet 5.6" }, { id: "claude-sonnet-5", name: "Sonnet 5" }], modes: [], promptCaps: {}, agentVersion: "0.112.0" },
  }));
  const options = { command, args, claudeExecutable: claude, claudeAgents: false, claudeCode: { configDir: dir } };
  const switched = [];
  const picked = { ses_a: { providerID: "acp", id: "sonnet", variant: "high" }, ses_b: { providerID: "acp", id: "opus" }, ses_c: { providerID: "openrouter", id: "sonnet" } };
  const session = {
    get: async ({ sessionID }) => ({ model: picked[sessionID], location: { directory: "/work/app" } }),
    switchModel: async ({ sessionID, model }) => { switched.push([String(sessionID), `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`]); },
  };
  const tell = async (sessionID, to = "claude-sonnet-5") => {
    const answers = [];
    for (const fn of modelSwitchListeners()) answers.push(await fn({ sessionID, from: "sonnet", to }));
    return answers;
  };

  const cleanup = await setupPlugin({ options, session });
  try {
    assert.deepEqual(await tell("ses_a"), [true]);
    assert.deepEqual(switched, [["ses_a", "acp/claude-sonnet-5#high"]], "same effort variant");
    assert.deepEqual(await tell("ses_b"), [false], "another model picked meanwhile");
    assert.deepEqual(await tell("ses_c"), [false], "another provider");
    assert.deepEqual(await tell("ses_a", "claude-unlisted-1"), [false], "a model OpenCode doesn't list");
    assert.deepEqual(await tell("ses_new"), [true], "a session on its agent's default model");
    assert.equal(switched.length, 2);
  } finally { await cleanup(); }
  assert.equal(modelSwitchListeners().size, 0, "listener removed on dispose");

  const off = await setupPlugin({ options: { ...options, followModelSwitch: false }, session });
  try { assert.equal(modelSwitchListeners().size, 0); } finally { await off(); }
});

test("pairing watcher: a Claude Code agent picked on another model is moved to acp (session events)", async () => {
  const dir = join(root, `config-${seq++}`);
  const command = process.execPath;
  const args = [join(root, "unused.mjs")];
  const claude = "/bin/true";
  const modelKey = hash(JSON.stringify({ c: command, a: args, cd: dir, ce: claude, v: 3, b: process.env.ANTHROPIC_BASE_URL }));
  const cacheDir = join(homedir(), ".acp-model-provider");
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(join(cacheDir, "discovery.json"), JSON.stringify({
    ts: Date.now(), key: modelKey,
    data: { models: [{ id: "default", name: "Default" }], modes: [], promptCaps: {}, agentVersion: "0.112.0" },
  }));
  const switched = [];
  const disposable = () => ({ dispose: async () => {} });
  const store = new Map([["build", { id: "build", name: "build", permissions: [], mode: "primary" }]]);
  const editor = {
    list: () => [...store.values()],
    get: (id) => store.get(id),
    default() {},
    remove(id) { store.delete(id); },
    update(id, fn) {
      if (!store.has(id)) store.set(id, { id, name: id, permissions: [], mode: "primary" });
      fn(store.get(id));
    },
  };
  const ctx = {
    options: { command, args, claudeExecutable: claude, claudeAgents: false, contextWindows: false, claudeCode: { configDir: dir, systemPromptMode: "preset" } },
    app: { version: "2.0.99" },
    provider: { transform: async (fn) => fn({ get: () => undefined, add() {} }) },
    agent: { transform: async (fn) => fn(editor) },
    model: { default: async () => ({ data: { providerID: "openai", id: "gpt-x" } }) },
    session: {
      hook: async () => disposable(),
      get: async () => ({ agent: "claude", model: { providerID: "openai", id: "gpt-x" }, location: { directory: "/work/app" } }),
      switchModel: async (input) => { switched.push(input); },
    },
    event: {
      subscribe: ({ signal }) => ({
        async *[Symbol.asyncIterator]() {
          yield { type: "session.created", data: { sessionID: "ses_w1" } };
          yield { type: "session.agent.selected", data: { sessionID: "ses_w1" } };
          await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
        },
      }),
    },
    permission: { hook: async () => disposable() },
    tool: { hook: async () => disposable() },
  };
  const cleanup = await ACPPlugin.setup(ctx);
  try {
    const end = Date.now() + 3000;
    while (!switched.length && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
    assert.equal(switched.length, 1, "the pair is fixed once");
    assert.equal(String(switched[0].sessionID), "ses_w1");
    assert.equal(String(switched[0].model.providerID), "acp");
  } finally {
    await cleanup();
  }
});

test("discovery: an expired cache registers at once and is refreshed in the background", async () => {
  const dir = join(root, `config-${seq++}`);
  const spawnLog = join(root, `spawns-${seq++}.log`);
  const script = join(root, `slow-${seq++}.mjs`);
  writeFileSync(script, [
    `import { appendFileSync } from "node:fs";`,
    `appendFileSync(process.env.SPAWN_LOG, "x\\n");`,
    `await new Promise((r) => setTimeout(r, 1500)); // an agent slow to start`,
    `await import(process.env.REAL_FAKE);`,
  ].join("\n"));
  const command = process.execPath;
  const args = [script];
  const claudeExecutable = "/bin/true";
  const env = { SPAWN_LOG: spawnLog, REAL_FAKE: pathToFileURL(FAKE).href };
  const modelKey = hash(JSON.stringify({ c: command, a: args, cd: dir, ce: claudeExecutable, v: 3, b: process.env.ANTHROPIC_BASE_URL, e: env }));
  const cacheFile = join(homedir(), ".acp-model-provider", "discovery.json");
  mkdirSync(dirname(cacheFile), { recursive: true });
  const expired = Date.now() - 2 * 60 * 60 * 1000; // TTL is 1h
  writeFileSync(cacheFile, JSON.stringify({
    ts: expired,
    key: modelKey,
    data: { models: [{ id: "stale-model", name: "Stale" }], modes: [], promptCaps: {}, agentVersion: "0.112.0" },
  }));

  const added = [];
  const started = Date.now();
  const cleanup = await setupPlugin({
    options: { command, args, claudeExecutable, claudeAgents: false, claudeCode: { configDir: dir } },
    env,
    added,
  });
  const elapsed = Date.now() - started;
  try {
    assert.ok(elapsed < 1200, `setup waited for the agent (${elapsed} ms)`);
    assert.ok((added[0]?.models ?? []).some((m) => String(m.id) === "stale-model"), "registered with the last known models");
    let refreshed;
    for (let i = 0; i < 200 && !refreshed; i++) {
      const cache = JSON.parse(readFileSync(cacheFile, "utf8"));
      if (cache.ts > expired) refreshed = cache;
      else await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(refreshed, "the background discovery refreshed the cache");
    assert.equal(refreshed.key, modelKey);
    assert.ok(!(refreshed.data.models ?? []).some((m) => m.id === "stale-model"), "with what the agent offers now");
    assert.equal(readFileSync(spawnLog, "utf8").split("\n").filter(Boolean).length, 1, "one spawn");
  } finally {
    await cleanup();
  }
});
