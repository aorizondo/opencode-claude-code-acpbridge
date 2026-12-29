// Discovery resilience: single-flight across concurrent plugin instances (one spawn),
// and stale-cache fallback when discovery fails so the provider still registers models.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

function setupPlugin({ options = {}, env = {}, added = [], model, session, location, agents = [] }) {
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
    ...(location ? { location: { directory: location } } : {}),
    app: { version: "2.0.99" },
    provider: { transform: async (fn) => fn({ get: () => undefined, add(entry) { added.push(entry); } }) },
    agent: { transform: async (fn) => { await fn(editorFor); agents.splice(0, agents.length, ...store.keys()); } },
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

test("context windows: the first learned one is announced although OpenCode caps the model by itself", async () => {
  const { contextWindowListeners } = await import("../dist/provider/model.js");
  // OpenCode's own cap (432k on every Claude model, as of 2.6.7), in place before the plugin's transform.
  const capped = () => ({ limit: { context: 432_000, output: 128_000 } });
  const announced = {};
  const editor = {
    get: (_provider, _id) => capped(),
    update: (_provider, id, fn) => { const m = capped(); fn(m); announced[id] = m.limit.context; },
  };
  let transform, reloads = 0;
  const added = [];
  const cleanup = await setupPlugin({
    options: { ...loggedAgent().options, claudeAgents: false }, env: { REAL_FAKE: pathToFileURL(FAKE).href }, added,
    model: {
      transform: async (fn) => { transform = fn; fn(editor); return { dispose: async () => {} }; },
      reload: async () => { reloads++; transform(editor); },
    },
  });
  const report = async (size) => {
    for (const fn of contextWindowListeners()) fn("default", size);
    await new Promise((r) => setTimeout(r, 2200)); // reloads are put off 2 s, to go together
  };
  try {
    const declared = added[0].models.find((m) => String(m.id) === "default").limit.context;
    await report(declared);
    assert.equal(reloads, 1, "the figure the provider declares is not the one OpenCode has");
    assert.equal(announced.default, declared);
    await report(declared);
    assert.equal(reloads, 1, "announced already");
  } finally { await cleanup(); }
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

/** A discovery agent that logs the folder of each of its sessions, and is slow to start while `slow()` says so. */
function loggedAgent(customAgents = [{ name: "helper" }]) {
  const n = seq++;
  const configDir = join(root, `config-${n}`);
  mkdirSync(join(configDir, "agents"), { recursive: true });
  writeFileSync(join(configDir, "agents", "helper.md"), "You help.\n");
  const [log, slowFile, script] = [join(root, `cwds-${n}.log`), join(root, `slow-${n}`), join(root, `agent-${n}.mjs`)];
  writeFileSync(script, [
    `import { existsSync } from "node:fs";`,
    `if (existsSync(process.env.SLOW_FILE)) await new Promise((r) => setTimeout(r, 1500));`,
    `await import(process.env.REAL_FAKE);`,
  ].join("\n"));
  return {
    options: { command: process.execPath, args: [script], claudeExecutable: "/bin/true", claudeCode: { configDir } },
    env: { FAKE_CWD_LOG: log, SLOW_FILE: slowFile, REAL_FAKE: pathToFileURL(FAKE).href, FAKE_CUSTOM_AGENTS: JSON.stringify(customAgents) },
    folders: () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []),
    slow: (on) => (on ? writeFileSync(slowFile, "") : rmSync(slowFile, { force: true })),
  };
}
/** Sets the plugin up for a location, notes what it registered, and disposes it. */
async function load(agent, location) {
  const [added, agents, started] = [[], [], Date.now()];
  const cleanup = await setupPlugin({ options: agent.options, env: agent.env, location, added, agents });
  const elapsed = Date.now() - started;
  await cleanup();
  return { elapsed, agents, models: (added[0]?.models ?? []).map((m) => String(m.id)) };
}
const folder = (...parts) => { const dir = join(root, `loc-${seq++}`, ...parts); mkdirSync(dir, { recursive: true }); return dir; };

test("sessions without a project: a new folder does not launch the agent again", async () => {
  const agent = loggedAgent();
  await load(agent, folder());
  assert.equal(agent.folders().length, 1);
  // OpenCode makes a folder for each session without a project (`<data>/scratch/<uuid>`).
  agent.slow(true);
  const { elapsed, agents } = await load(agent, folder("scratch", "814a4747-edff-445b-9066-ec94a31e7ad7"));
  assert.ok(elapsed < 1200, `its models waited for the agent (${elapsed} ms)`);
  assert.ok(agents.includes("helper"), "with the user's agents all the same");
  assert.equal(agent.folders().length, 1, "one launch for both");
});

test("the agents are listed in the location's own folder, not where the server was started", async () => {
  const agent = loggedAgent([{ name: "helper" }, { name: "reviewer" }]);
  const repo = folder();
  mkdirSync(join(repo, ".git"));
  mkdirSync(join(repo, ".claude", "agents"), { recursive: true });
  writeFileSync(join(repo, ".claude", "agents", "reviewer.md"), "You review.\n");
  const { agents } = await load(agent, repo);
  assert.deepEqual(agent.folders(), [repo]);
  assert.ok(agents.includes("reviewer"), `the project's agent is registered: ${agents}`);
  // Claude Code looks for them from the session's folder up to the repository's root.
  mkdirSync(join(repo, "packages", "app"), { recursive: true });
  const nested = await load(agent, join(repo, "packages", "app"));
  assert.ok(nested.agents.includes("reviewer"), "from a folder inside it too");
});

test("a location reached through a link gets the agents of the folder it leads to", async () => {
  const agent = loggedAgent([{ name: "reviewer" }]);
  const [app, links] = [folder("team", "app"), folder()];
  mkdirSync(join(app, "..", ".claude", "agents"), { recursive: true });
  writeFileSync(join(app, "..", ".claude", "agents", "reviewer.md"), "You review.\n");
  symlinkSync(app, join(links, "app"));
  const { agents } = await load(agent, join(links, "app"));
  assert.ok(agents.includes("reviewer"), `Claude Code looks from the real folder up: ${agents}`);
  await load(agent, app);
  assert.equal(agent.folders().length, 1, "one listing for both ways to the folder");
});

test("a location whose folder is gone still gets its models", async () => {
  const agent = loggedAgent();
  const { models } = await load(agent, join(root, "deleted"));
  assert.ok(models.length);
  assert.deepEqual(agent.folders(), [root], "discovered from the nearest folder that is there");
});

test("an unreadable expired cache doesn't take OpenCode down when it is refreshed in the background", async () => {
  const agent = loggedAgent();
  const dir = folder();
  await load(agent, dir);
  const file = join(homedir(), ".acp-model-provider", "discovery.json");
  const cache = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...cache, ts: Date.now() - 2 * 60 * 60 * 1000, data: { ...cache.data, models: { id: "x" } } }));
  const unhandled = [];
  const note = (e) => unhandled.push(String(e));
  process.on("unhandledRejection", note);
  try {
    await load(agent, dir);
    for (let i = 0; i < 200 && agent.folders().length < 2; i++) await new Promise((r) => setTimeout(r, 50));
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual(unhandled, []);
  } finally { process.off("unhandledRejection", note); }
});

test("an expired listing of the agents registers at once and is refreshed in the background", async () => {
  const agent = loggedAgent();
  const dir = folder();
  await load(agent, dir);
  const file = join(homedir(), ".acp-model-provider", "custom-agents.json");
  const cache = JSON.parse(readFileSync(file, "utf8"));
  const expired = Date.now() - 2 * 60 * 60 * 1000; // TTL is 1h; the models' own entry is still good
  for (const entry of Object.values(cache.entries)) entry.ts = expired;
  writeFileSync(file, JSON.stringify(cache));
  agent.slow(true);
  const { elapsed, agents } = await load(agent, dir);
  assert.ok(elapsed < 1200, `setup waited for the agent (${elapsed} ms)`);
  assert.ok(agents.includes("helper"), "registered with the last known agents");
  for (let i = 0; i < 200 && agent.folders().length < 2; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(agent.folders().length, 2, "and listed again");
});
