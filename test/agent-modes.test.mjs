// What the plugin registers per system prompt mode: the Claude Code agents (exclusive only), the user's
// Claude agents (every mode, plugin agents included), pairing and the subagent hook (exclusive only), the
// per-request session mode, and memory access. Runs the real setup() against a stub OpenCode context and
// the fake ACP agent for discovery.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "./helpers.mjs";

// The models.dev fetch is a network call: point it at a closed port so the catalog falls back at once.
process.env.OPENCODE_MODELS_URL = "http://127.0.0.1:9";
const { ACPPlugin } = await import("../dist/plugin/index.js");

const FAKE = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "acp-modes-"));
let seq = 0;

/** A Claude config dir holding the given agent files ({ "name.md": text }). */
function configDirWith(files = {}) {
  const dir = join(root, `config-${seq++}`);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(dir, "agents"), { recursive: true });
    writeFileSync(join(dir, "agents", name), text);
  }
  return dir;
}

/** The plugin's setup against a stub OpenCode context. `items` may be shared across setups (a reload). */
async function setupPlugin({ options = {}, env = {}, agents = [], items, parentModel } = {}) {
  const hooks = [];
  const map = items ?? new Map([["build", { id: "build", name: "build", permissions: [], mode: "primary" }]]);
  for (const id of agents) map.set(id, { id, name: id, permissions: [], mode: "primary" });
  const disposable = () => ({ dispose: async () => {} });
  const editorFor = (store) => ({
    list: () => [...store.values()],
    get: (id) => store.get(id),
    default() {},
    remove(id) { store.delete(id); },
    update(id, fn) {
      if (!store.has(id)) store.set(id, { id, name: id, permissions: [], mode: "primary" });
      fn(store.get(id));
    },
  });
  const ctx = {
    options: { ...options, env },
    app: { version: "2.0.99" },
    provider: { transform: async (fn) => fn({ get: () => undefined, add() {} }) },
    agent: { transform: async (fn) => fn(editorFor(map)) },
    session: {
      hook: async (name, cb, o) => { hooks.push({ name, cb, providerID: o?.providerID }); return disposable(); },
      get: async () => ({ location: { directory: "/work/app" }, ...(parentModel ? { model: parentModel } : {}) }),
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    permission: { hook: async (name, cb) => { hooks.push({ name, cb }); return disposable(); } },
    tool: { hook: async (name, cb) => { hooks.push({ name: `tool:${name}`, cb }); return disposable(); } },
  };
  const cleanup = await ACPPlugin.setup(ctx);
  return {
    items: map,
    cleanup,
    hook: (name, providerID) => hooks.find((h) => h.name === name && h.providerID === providerID),
    permission: () => hooks.find((h) => h.name === "evaluate")?.cb,
    /** The primary `context` hook that records sessions (the unfiltered first one). */
    environment: () => hooks.find((h) => h.name === "context" && h.providerID === undefined)?.cb,
    compaction: () => hooks.find((h) => h.name === "compaction" && h.providerID === undefined)?.cb,
    subagent: () => hooks.find((h) => h.name === "tool:execute.before")?.cb,
  };
}

const pluginOptions = (extra) => ({
  command: process.execPath,
  args: [FAKE],
  claudeExecutable: "/bin/true",
  ...extra,
});

const LISTED = [{ name: "diagnosis-analyst", description: "ACP description" }];
const DIAGNOSIS = "---\nname: diagnosis-analyst\ndescription: From the file\ntools: Read\n---\nYou find root causes.\n";

async function withSetup(config, fn) {
  const setup = await setupPlugin(config);
  try {
    await fn(setup);
  } finally {
    await setup.cleanup();
  }
}

test("pointer (default): no Claude Code agents; the user's Claude agents as subagents; pairing inert", async () => {
  // No settingSources in the config: the discovery still lists them (its own union with user/project).
  const configDir = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS });
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir } }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(LISTED) },
  }, async ({ items, hook }) => {
    assert.equal(items.has("claude"), false);
    assert.equal(items.has("claude-plan"), false);
    const agent = items.get("diagnosis-analyst");
    assert.equal(agent.mode, "subagent");
    assert.equal(agent.description, "From the file", "the frontmatter description wins");
    assert.equal(agent.system, "You find root causes.");
    assert.equal(agent.model, undefined, "no model: it inherits like any subagent");

    const event = { sessionID: "ses_p", model: { providerID: "acp" }, agent: "build", tools: {}, options: {}, system: [], messages: [] };
    await hook("context", "acp").cb(event);
    assert.equal(event.options.pairedAgent, undefined, "any agent may use the provider");
    assert.equal(event.options.mode, "default", "every request runs in the default session mode");
    assert.equal(event.options.allowedTools, undefined, "no preset agent options: the clean brain's own settings only");
  });
});

test("replace and append: no Claude Code agents, any agent on the provider", async () => {
  for (const systemPromptMode of ["replace", "append"]) {
    await withSetup({
      options: pluginOptions({ claudeCode: { configDir: configDirWith(), systemPromptMode } }),
      env: { FAKE_CUSTOM_AGENTS: "[]" },
    }, async ({ items, hook }) => {
      assert.deepEqual([...items.keys()], ["build"], systemPromptMode);
      const event = { sessionID: "ses_r", model: { providerID: "acp" }, agent: "build", tools: {}, options: {}, system: [], messages: [] };
      await hook("context", "acp").cb(event);
      assert.equal(event.options.pairedAgent, undefined, systemPromptMode);
    });
  }
});

test("preset (exclusive): exactly `claude` (default) and `claude-plan` (plan, high effort), on the provider", async () => {
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir: configDirWith(), systemPromptMode: "preset" } }),
    env: { FAKE_CUSTOM_AGENTS: "[]" },
  }, async ({ items, hook }) => {
    assert.deepEqual([...items.keys()].sort(), ["build", "claude", "claude-plan"]);
    const claude = items.get("claude");
    const plan = items.get("claude-plan");
    assert.equal(String(claude.model.providerID), "acp");
    assert.equal(claude.model.variant, undefined);
    assert.equal(plan.model.variant, "high");
    assert.equal(claude.name, "Claude Code");

    const mine = { sessionID: "ses_e", model: { providerID: "acp" }, agent: "claude", tools: {}, options: {}, system: [], messages: [] };
    await hook("context", "acp").cb(mine);
    assert.equal(mine.options.pairedAgent, true);
    assert.equal(mine.options.mode, "default");
    assert.deepEqual(mine.options.allowedTools, ["mcp__host"], "the preset agents keep the native options");
    const plain = { sessionID: "ses_e", model: { providerID: "acp" }, agent: "build", tools: {}, options: {}, system: [], messages: [] };
    await hook("context", "acp").cb(plain);
    assert.equal(plain.options.pairedAgent, false, "the provider refuses other agents");
    const planning = { sessionID: "ses_f", model: { providerID: "acp" }, agent: "claude-plan", tools: {}, options: {}, system: [], messages: [] };
    await hook("context", "acp").cb(planning);
    assert.equal(planning.options.mode, "plan");
  });
});

test("preset: a subagent of an imported agent cannot run on the provider (the subagent hook keeps it off)", async () => {
  const configDir = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS });
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir, systemPromptMode: "preset" } }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(LISTED) },
    parentModel: { providerID: "acp", id: "default" },
  }, async ({ subagent }) => {
    // Inherits the Claude Code parent's model and no other is known: refused with the reason.
    await assert.rejects(
      subagent()({ tool: "subagent", sessionID: "ses_s", input: { agent: "diagnosis-analyst" } }),
      /Claude Code \(acp\) model/,
    );
    // An explicit model of another provider is left alone.
    const input = { agent: "diagnosis-analyst", model: "opencode/big-pickle" };
    await subagent()({ tool: "subagent", sessionID: "ses_s", input: { ...input } });
  });
});

test("preset: the user's Claude agents are subagents too; a name taken by someone else is skipped", async () => {
  const configDir = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS, "build.md": "---\nname: build\n---\nOverride attempt\n" });
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir, systemPromptMode: "preset" } }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify([...LISTED, { name: "build" }]) },
  }, async ({ items }) => {
    assert.equal(items.get("diagnosis-analyst").mode, "subagent");
    assert.equal(items.get("build").system, undefined, "the existing agent is untouched");
    assert.equal(items.get("build").mode, "primary");
  });
});

test("reload: the agents this plugin created are updated in place and removed once no longer listed; others' ids are kept", async () => {
  const configDir = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS, "pattern-analyst.md": "---\nname: pattern-analyst\n---\nPatterns\n" });
  const items = new Map([["build", { id: "build", name: "build", permissions: [], mode: "primary" }]]);
  const config = (listed) => ({
    options: pluginOptions({ claudeCode: { configDir } }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(listed) },
    items,
  });
  const first = await setupPlugin(config([...LISTED, { name: "pattern-analyst" }]));
  await first.cleanup();
  assert.equal(items.get("pattern-analyst").system, "Patterns");
  // A reload sees the same agents: updated, not "already exists".
  const again = await setupPlugin(config([...LISTED, { name: "pattern-analyst" }]));
  await again.cleanup();
  assert.equal(items.get("diagnosis-analyst").system, "You find root causes.");
  // The user removes one: its file goes (the agents directory changes, so the listing is read again) and it goes away on the next setup.
  rmSync(join(configDir, "agents", "pattern-analyst.md"));
  const third = await setupPlugin(config(LISTED));
  await third.cleanup();
  assert.equal(items.has("pattern-analyst"), false);
  assert.equal(items.has("diagnosis-analyst"), true);
  assert.equal(items.get("build").mode, "primary");
});

test("claudeAgents: false turns the user's Claude agents off in every mode", async () => {
  const configDir = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS });
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir }, claudeAgents: false }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(LISTED) },
  }, async ({ items }) => {
    assert.deepEqual([...items.keys()], ["build"]);
  });
});

test("plugin agents: `plugin:agent` from the installed plugin's agents/ becomes the subagent `plugin-agent`", async () => {
  const configDir = configDirWith();
  const install = join(configDir, "plugins", "cache", "market", "caveman", "1.0.0");
  mkdirSync(join(install, "agents"), { recursive: true });
  mkdirSync(join(install, ".claude-plugin"), { recursive: true });
  writeFileSync(join(install, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "caveman" }));
  writeFileSync(join(install, "agents", "reviewer.md"), "---\nname: reviewer\ndescription: Reviews in short words\n---\nReview briefly.\n");
  mkdirSync(join(configDir, "plugins"), { recursive: true });
  writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: { "caveman@market": [{ scope: "user", installPath: install, version: "1.0.0" }] },
  }));
  await withSetup({
    options: pluginOptions({ claudeCode: { configDir } }),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify([{ name: "caveman:reviewer", description: "ACP" }]) },
  }, async ({ items }) => {
    const agent = items.get("caveman-reviewer");
    assert.equal(agent.mode, "subagent");
    assert.equal(agent.description, "Reviews in short words");
    assert.equal(agent.system, "Review briefly.");
    assert.equal(items.has("caveman:reviewer"), false);
  });
});

test("the plugin's env option picks the config dir the agent files come from", async () => {
  const fromEnv = configDirWith({ "diagnosis-analyst.md": DIAGNOSIS });
  await withSetup({
    options: pluginOptions({}),
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(LISTED), CLAUDE_CONFIG_DIR: fromEnv },
  }, async ({ items }) => {
    assert.equal(items.get("diagnosis-analyst").system, "You find root causes.");
  });
});

test("memory access (auto memory on): exclusive → the Claude Code agents; otherwise the session's latest primary request decides", async () => {
  const configDir = configDirWith();
  const memory = `${configDir}/projects/-work-app/memory/*`;
  const evaluate = (sessionID, agent) => ({ sessionID, agent, action: "external_directory", resources: [memory], effect: "ask" });
  const request = (sessionID, providerID, agent = "build") => ({ sessionID, model: { providerID }, agent, system: [], messages: [], tools: {}, options: {} });

  await withSetup({ options: pluginOptions({ claudeCode: { configDir, systemPromptMode: "preset", autoMemory: true } }), env: { FAKE_CUSTOM_AGENTS: "[]" } }, async ({ permission }) => {
    const claude = evaluate("ses_m", "claude");
    permission()(claude);
    assert.equal(claude.effect, "allow");
    const build = evaluate("ses_m", "build");
    permission()(build);
    assert.equal(build.effect, "ask");
  });

  await withSetup({ options: pluginOptions({ claudeCode: { configDir, autoMemory: true } }), env: { FAKE_CUSTOM_AGENTS: "[]" } }, async ({ permission, environment, compaction }) => {
    // One session, its latest primary request on the provider: allowed for any agent.
    await environment()(request("ses_x", "acp"));
    const on = evaluate("ses_x", "build");
    permission()(on);
    assert.equal(on.effect, "allow");
    // The same session moves to another provider: asked for again.
    await environment()(request("ses_x", "opencode"));
    const off = evaluate("ses_x", "build");
    permission()(off);
    assert.equal(off.effect, "ask");
    // Compaction and generate requests on the provider do not flip the signal.
    await compaction()(request("ses_x", "acp"));
    const stillOff = evaluate("ses_x", "build");
    permission()(stillOff);
    assert.equal(stillOff.effect, "ask");
    // A session never seen (no request yet) is not granted.
    const unknown = evaluate("ses_unknown", "build");
    permission()(unknown);
    assert.equal(unknown.effect, "ask");
  });
});

test.after(() => rmSync(root, { recursive: true, force: true }));
