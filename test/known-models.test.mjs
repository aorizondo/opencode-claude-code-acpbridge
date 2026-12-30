// The models OpenCode lists don't come and go with Claude Code's answers: the list it gets from Anthropic
// varies within the hour, and it runs a model that the last one leaves out all the same.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import "./helpers.mjs";

process.env.OPENCODE_MODELS_URL = "http://127.0.0.1:9"; // no models.dev: the catalogue falls back at once
delete process.env.ANTHROPIC_BASE_URL;
const { ACPPlugin } = await import("../dist/plugin/index.js");
const { contextWindowListeners } = await import("../dist/provider/model.js");

const FAKE = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/bin/cli.js", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "acp-known-models-"));
const store = join(homedir(), ".acp-model-provider");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
let seq = 0;

const ALIASES = [{ id: "default", name: "Default (recommended)" }, { id: "opus", name: "Opus 5.5" }];
const NEW = { id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work and everyday tasks" };

const read = (file) => JSON.parse(readFileSync(join(store, file), "utf8"));
const write = (file, data) => { mkdirSync(store, { recursive: true }); writeFileSync(join(store, file), JSON.stringify(data)); };
const until = async (what, ok) => {
  for (let i = 0; i < 200; i++) { if (ok()) return; await new Promise((r) => setTimeout(r, 25)); }
  assert.fail(`never happened: ${what}`);
};

/** An agent of its own (its own config dir), whose answer the test changes with `offers`. */
function claude({ env = {} } = {}) {
  const n = seq++;
  const [configDir, models, cwds] = [join(root, `config-${n}`), join(root, `models-${n}.json`), join(root, `cwds-${n}.log`)];
  mkdirSync(configDir, { recursive: true });
  return {
    options: { command: process.execPath, args: [FAKE], claudeExecutable: "/bin/true", claudeAgents: false, claudeCode: { configDir } },
    env: { FAKE_MODELS: models, FAKE_CWD_LOG: cwds, ...env },
    offers: (...list) => writeFileSync(models, JSON.stringify(list)),
    asked: () => (existsSync(cwds) ? readFileSync(cwds, "utf8").split("\n").filter(Boolean).length : 0),
  };
}

/** OpenCode loading the plugin in one location. `models()` is what it lists there now. */
async function open(agent, { location = root, options = {}, plugin = ACPPlugin } = {}) {
  let transform, listed = [], reloads = 0;
  const run = async () => { listed = []; await transform({ get: () => undefined, add: (entry) => { listed = entry.models; } }); };
  const disposable = async () => ({ dispose: async () => {} });
  const close = await plugin.setup({
    options: { ...agent.options, ...options, env: agent.env },
    location: { directory: location },
    app: { version: "2.6.7" },
    provider: { transform: async (fn) => { transform = fn; await run(); }, reload: async () => { reloads++; await run(); } },
    agent: { transform: async () => {} },
    session: { hook: disposable, get: async () => ({ location: { directory: location } }) },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    permission: { hook: disposable },
    tool: { hook: disposable },
  });
  return { close, models: () => listed.map((m) => String(m.id)), info: (id) => listed.find((m) => String(m.id) === id), reloads: () => reloads };
}
/** Opens and closes: what OpenCode listed at that start. */
async function start(agent, opts) {
  const oc = await open(agent, opts);
  await oc.close();
  return oc;
}
/** The cached answer is `ms` old. */
function age(ms) {
  const cache = read("discovery.json");
  write("discovery.json", { ...cache, ts: Date.now() - ms });
}
/** Every remembered model was last seen `ms` ago. */
function lastSeen(ms) {
  const cache = read("known-models.json");
  for (const entry of Object.values(cache.entries)) for (const m of Object.values(entry.data)) m.seen = Date.now() - ms;
  write("known-models.json", cache);
}
/** Asks the agent again, as a start with an expired answer does, and waits for the new answer. */
async function refresh(agent, opts) {
  const before = agent.asked();
  age(2 * HOUR);
  const written = Date.now();
  const oc = await start(agent, opts);
  await until("the agent was asked again", () => agent.asked() > before && read("discovery.json").ts >= written);
  return oc;
}

test("a model missing from Claude Code's answer stays listed, under its name", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  assert.deepEqual((await start(agent)).models(), ["default", "opus", "claude-opus-5-6"]);
  agent.offers(...ALIASES);
  await refresh(agent);
  assert.ok(!read("discovery.json").data.models.some((m) => m.id === NEW.id), "Claude Code left it out");
  const oc = await start(agent);
  assert.deepEqual(oc.models(), ["default", "opus", "claude-opus-5-6"]);
  assert.equal(oc.info("claude-opus-5-6").name, "Opus 5.6");
});

test("a model nobody has seen for two weeks is forgotten", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  await start(agent);
  agent.offers(...ALIASES);
  await refresh(agent);
  lastSeen(13 * DAY);
  assert.ok((await start(agent)).models().includes("claude-opus-5-6"), "13 days");
  lastSeen(15 * DAY);
  assert.deepEqual((await start(agent)).models(), ["default", "opus"], "15 days");
});

test("an alias goes when Claude Code stops offering it", async () => {
  const agent = claude();
  agent.offers(...ALIASES, { id: "fable", name: "Fable 5.2" });
  await start(agent);
  agent.offers(...ALIASES);
  await refresh(agent);
  assert.deepEqual((await start(agent)).models(), ["default", "opus"]);
});

test("a gateway's list is taken as it is", async () => {
  const agent = claude({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } });
  agent.offers(...ALIASES, NEW);
  await start(agent);
  agent.offers(...ALIASES);
  await refresh(agent);
  assert.deepEqual((await start(agent)).models(), ["default", "opus"]);
});

test("a new model is listed at once, in every open project", async () => {
  const agent = claude();
  agent.offers(...ALIASES);
  const a = await open(agent, { location: root });
  age(2 * HOUR);
  agent.offers(...ALIASES, NEW);
  const b = await open(agent, { location: tmpdir() });
  try {
    assert.deepEqual(b.models(), ["default", "opus"], "it doesn't wait for the agent");
    await until("both list it", () => a.models().includes("claude-opus-5-6") && b.models().includes("claude-opus-5-6"));
    assert.deepEqual([a.reloads(), b.reloads()], [1, 1]);
    // The same models in another order, as its answers do alternate, change nothing.
    age(2 * HOUR);
    agent.offers(NEW, ...ALIASES);
    const asked = agent.asked();
    const c = await open(agent, { location: homedir() });
    await until("asked again", () => agent.asked() > asked);
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([a.reloads(), b.reloads(), c.reloads()], [1, 1, 0]);
    await c.close();
  } finally { await a.close(); await b.close(); }
});

test("so is what an alias stands for, and the id it replaces stays", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  const a = await open(agent, { location: root });
  try {
    assert.equal(a.info("opus").name, "Opus 5.5");
    agent.offers({ id: "default", name: "Default (recommended)" }, { id: "opus", name: "Opus 5.6" }, { id: "claude-opus-5-5", name: "Opus 5.5" });
    await refresh(agent, { location: tmpdir() });
    await until("opus is Opus 5.6", () => a.info("opus")?.name === "Opus 5.6");
    assert.deepEqual(a.models(), ["default", "opus", "claude-opus-5-5", "claude-opus-5-6"]);
  } finally { await a.close(); }
});

test("also when each project has its own copy of the plugin's code, as from a local folder", async () => {
  const copy = join(root, "copy");
  cpSync(fileURLToPath(new URL("../dist", import.meta.url)), join(copy, "dist"), { recursive: true });
  cpSync(fileURLToPath(new URL("../package.json", import.meta.url)), join(copy, "package.json"));
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(copy, "node_modules"));
  const { ACPPlugin: other } = await import(pathToFileURL(join(copy, "dist", "plugin", "index.js")).href);
  assert.notEqual(other, ACPPlugin);
  const agent = claude();
  agent.offers(...ALIASES);
  const a = await open(agent, { location: root, plugin: other });
  age(2 * HOUR);
  agent.offers(...ALIASES, NEW);
  const b = await open(agent, { location: tmpdir() });
  try {
    await until("both list it", () => a.models().includes("claude-opus-5-6") && b.models().includes("claude-opus-5-6"));
  } finally { await a.close(); await b.close(); }
});

test("a project that was closed is not reloaded", async () => {
  const agent = claude();
  agent.offers(...ALIASES);
  const a = await start(agent, { location: root });
  agent.offers(...ALIASES, NEW);
  await refresh(agent, { location: tmpdir() });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(a.reloads(), 0);
});

/** What versions before this one kept of the models that finished a turn: their context windows. */
function ran(...accounts) {
  const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i); return (h >>> 0).toString(36); };
  const entries = accounts.map(([agent, ...ids]) => [
    hash(JSON.stringify({ cd: agent.options.claudeCode.configDir, v: 1 })),
    { ts: Date.now(), data: Object.fromEntries(ids.map((id) => [id, 1_000_000])) },
  ]);
  write("context-windows.json", { entries: Object.fromEntries(entries) });
}

test("the first start with this version knows the last list, and the models that already ran here", async () => {
  const agent = claude();
  agent.offers(...ALIASES, { id: "claude-sonnet-5-6", name: "Sonnet 5.6" });
  await start(agent);
  rmSync(join(store, "known-models.json"), { force: true });
  ran([agent, "opus", "claude-opus-5-6"]);
  agent.offers(...ALIASES);
  await refresh(agent);
  const oc = await start(agent);
  assert.deepEqual(oc.models().sort(), ["claude-opus-5-6", "claude-sonnet-5-6", "default", "opus"]);
  assert.equal(oc.info("claude-sonnet-5-6").name, "Sonnet 5.6");
});

test("each account gets its own back, whichever starts first with this version", async () => {
  const [one, two] = [claude(), claude()];
  for (const agent of [one, two]) agent.offers(...ALIASES);
  rmSync(join(store, "known-models.json"), { force: true });
  ran([one, "claude-opus-4-8"], [two, "claude-opus-5-6"]);
  assert.deepEqual((await start(one)).models(), ["default", "opus", "claude-opus-4-8"]);
  assert.deepEqual((await start(two)).models(), ["default", "opus", "claude-opus-5-6"]);
});

test("a change of the plugin's options doesn't lose them", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  await start(agent);
  agent.offers(...ALIASES);
  agent.env.SOMETHING = "else"; // the agent is asked again: the cached answer is not for these options
  assert.deepEqual((await start(agent)).models(), ["default", "opus", "claude-opus-5-6"]);
});

test("`sync` lists what Claude Code offers now, and nothing else", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  await start(agent);
  const other = claude(); // never started with this version
  other.offers(...ALIASES);
  ran([agent, "claude-opus-5-6"], [other, "claude-opus-5-6"]);
  agent.offers(...ALIASES);
  execFileSync(process.execPath, [CLI, "sync"], { env: { ...process.env, ACP_COMMAND: "" }, stdio: "ignore" });
  for (const a of [agent, other]) assert.deepEqual((await start(a)).models(), ["default", "opus"]);
});

test("an entry that is not a model doesn't spoil the rest of the answer", async () => {
  const agent = claude();
  agent.offers({ name: "No id" }, ...ALIASES, NEW);
  assert.deepEqual((await start(agent)).models(), ["default", "opus", "claude-opus-5-6"]);
});

test("an answer without models leaves the open projects as they are", async () => {
  const agent = claude();
  agent.offers(...ALIASES);
  const oc = await open(agent, { location: root });
  try {
    agent.offers();
    await refresh(agent, { location: tmpdir() });
    await new Promise((r) => setTimeout(r, 300));
    assert.deepEqual([oc.models(), oc.reloads()], [["default", "opus"], 0]);
  } finally { await oc.close(); }
});

test("a model in use is not forgotten, however long Claude Code leaves it out", async () => {
  const agent = claude();
  agent.offers(...ALIASES, NEW);
  await start(agent);
  agent.offers(...ALIASES);
  await refresh(agent);
  lastSeen(13 * DAY);
  const oc = await open(agent);
  try {
    // These finished a turn; the last one, in another account's project.
    for (const id of ["claude-opus-5-6", "opus", "claude-opus-4-8"]) for (const fn of contextWindowListeners()) fn(id, 1_000_000);
  } finally { await oc.close(); }
  const known = Object.values(read("known-models.json").entries).find((e) => e.data["claude-opus-5-6"])?.data ?? {};
  assert.ok(Date.now() - (known["claude-opus-5-6"]?.seen ?? 0) < HOUR, "seen today");
  assert.equal(known["claude-opus-5-6"]?.name, "Opus 5.6", "its name is kept");
  assert.deepEqual(Object.keys(known), ["claude-opus-5-6"], "nothing else is");
  assert.equal([...contextWindowListeners()].length, 0, "nothing left listening");
});
