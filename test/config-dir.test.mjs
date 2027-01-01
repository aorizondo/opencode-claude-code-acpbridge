// One resolver for Claude's config dir (option → plugin env → inherited env → ~/.claude), checked
// against the env the agent process really gets, and the agent env defaults.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "./helpers.mjs";

const { claudeConfigDirOf, applyAgentEnvDefaults, agentEnv } = await import("../dist/acp/claude-config.js");
const { claudeConfigRoot } = await import("../dist/plugin/memory-access.js");
const { discoverAgent } = await import("../dist/plugin/discover.js");

const FAKE = fileURLToPath(new URL("./fake-acp-agent.mjs", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "acp-cfgdir-"));
let seq = 0;

/** The env the agent process is spawned with, as discovery spawns it (dumped by the fake agent). */
async function spawnedEnv({ claudeCode = {}, env = {}, inherited = {} }) {
  const keys = ["CLAUDE_CONFIG_DIR", "CLAUDE_CODE_THINKING_DISPLAY", "CLAUDE_CODE_DISABLE_AUTO_MEMORY"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) {
    if (inherited[k] === undefined) delete process.env[k];
    else process.env[k] = inherited[k];
  }
  const out = join(dir, `env-${seq++}.json`);
  try {
    await discoverAgent({
      command: process.execPath,
      args: [FAKE],
      claudeCode,
      env: { ...env, FAKE_ENV_OUT: out },
      timeoutMs: 15_000,
    });
    return JSON.parse(readFileSync(out, "utf8"));
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

test("config dir: the configDir option wins over every environment", () => {
  assert.equal(claudeConfigDirOf({ configDir: "/opt/claude-a" }, { CLAUDE_CONFIG_DIR: "/plugin" }, { CLAUDE_CONFIG_DIR: "/inherited" }), "/opt/claude-a");
});

test("config dir: the plugin's env option wins over the inherited environment", () => {
  assert.equal(claudeConfigDirOf({}, { CLAUDE_CONFIG_DIR: "/plugin" }, { CLAUDE_CONFIG_DIR: "/inherited" }), "/plugin");
});

test("config dir: the inherited CLAUDE_CONFIG_DIR, then ~/.claude; false and empty values count as unset", () => {
  assert.equal(claudeConfigDirOf({}, {}, { CLAUDE_CONFIG_DIR: "/inherited" }), "/inherited");
  assert.equal(claudeConfigDirOf({ configDir: false }, { CLAUDE_CONFIG_DIR: "/plugin" }, {}), "/plugin");
  assert.equal(claudeConfigDirOf({}, { CLAUDE_CONFIG_DIR: "" }, { CLAUDE_CONFIG_DIR: "" }), join(homedir(), ".claude"));
  assert.equal(claudeConfigDirOf({}, {}, {}), join(homedir(), ".claude"));
  // The memory root follows the same resolver and drops trailing slashes.
  assert.equal(claudeConfigRoot({ configDir: "/data/claude/" }), "/data/claude");
  assert.equal(claudeConfigRoot({}, { CLAUDE_CONFIG_DIR: "/plugin/" }), "/plugin");
});

test("spawn env: the agent gets the config dir the resolver names, for each source", async () => {
  const fromOption = await spawnedEnv({ claudeCode: { configDir: join(dir, "opt") }, inherited: { CLAUDE_CONFIG_DIR: join(dir, "inh") } });
  assert.equal(fromOption.CLAUDE_CONFIG_DIR, join(dir, "opt"));

  const fromPluginEnv = await spawnedEnv({ env: { CLAUDE_CONFIG_DIR: join(dir, "plug") }, inherited: { CLAUDE_CONFIG_DIR: join(dir, "inh") } });
  assert.equal(fromPluginEnv.CLAUDE_CONFIG_DIR, join(dir, "plug"));

  const fromInherited = await spawnedEnv({ inherited: { CLAUDE_CONFIG_DIR: join(dir, "inh") } });
  assert.equal(fromInherited.CLAUDE_CONFIG_DIR, join(dir, "inh"));

  const fallback = await spawnedEnv({});
  assert.equal(fallback.CLAUDE_CONFIG_DIR, null, "unset: the agent falls back to ~/.claude itself");
  // …and the bridge reads the same place the agent does.
  assert.equal(claudeConfigDirOf({}, {}, {}), join(homedir(), ".claude"));
});

test("thinking display: summarized unless the user set it (inherited env or the plugin's env)", async () => {
  assert.equal((await spawnedEnv({})).CLAUDE_CODE_THINKING_DISPLAY, "summarized");
  assert.equal((await spawnedEnv({ inherited: { CLAUDE_CODE_THINKING_DISPLAY: "omitted" } })).CLAUDE_CODE_THINKING_DISPLAY, "omitted");
  assert.equal((await spawnedEnv({ env: { CLAUDE_CODE_THINKING_DISPLAY: "omitted" } })).CLAUDE_CODE_THINKING_DISPLAY, "omitted");
  // The plugin's env beats the inherited one, as in the spawn itself.
  assert.equal((await spawnedEnv({ env: { CLAUDE_CODE_THINKING_DISPLAY: "omitted" }, inherited: { CLAUDE_CODE_THINKING_DISPLAY: "summarized" } })).CLAUDE_CODE_THINKING_DISPLAY, "omitted");
});

test("agent env: Claude Code's auto memory is off unless claudeCode.autoMemory; a value set is the user's", async () => {
  // Claude Code injects <configDir>/projects/<project>/memory/MEMORY.md into every session, clean brain or not.
  assert.equal((await spawnedEnv({})).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal((await spawnedEnv({ claudeCode: { autoMemory: true } })).CLAUDE_CODE_DISABLE_AUTO_MEMORY, null);
  assert.equal((await spawnedEnv({ env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "0" } })).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "0");
  const inherited = await spawnedEnv({ claudeCode: { autoMemory: true }, inherited: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" } });
  assert.equal(inherited.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  // The runtime's builder (connect) is the same one.
  assert.equal(agentEnv({ ctrl: {}, pluginEnv: {}, inherited: {} }).CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
  assert.equal(agentEnv({ ctrl: { autoMemory: true }, pluginEnv: {}, inherited: {} }).CLAUDE_CODE_DISABLE_AUTO_MEMORY, undefined);
});

test("the agent waits two minutes for an answer to begin, and doesn't read `@file`s on its own; a set value stays", () => {
  const env = agentEnv({ ctrl: {}, pluginEnv: {}, inherited: {} });
  assert.equal(env.API_TIMEOUT_MS, "120000");
  assert.equal(env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK, "1");
  assert.equal(env.CLAUDE_CODE_DISABLE_FILE_MENTIONS, "1");
  assert.equal(env.MAX_MCP_OUTPUT_TOKENS, "200000");
  const own = agentEnv({ ctrl: {}, pluginEnv: { API_TIMEOUT_MS: "9" }, inherited: { MAX_MCP_OUTPUT_TOKENS: "7", CLAUDE_CODE_DISABLE_FILE_MENTIONS: "0" } });
  assert.deepEqual([own.API_TIMEOUT_MS, own.MAX_MCP_OUTPUT_TOKENS, own.CLAUDE_CODE_DISABLE_FILE_MENTIONS], ["9", "7", "0"]);
  // A gateway can hold an answer back until it is whole.
  const gateway = agentEnv({ ctrl: {}, pluginEnv: {}, inherited: { ANTHROPIC_BASE_URL: "http://gw" } });
  assert.equal(gateway.API_TIMEOUT_MS, undefined);
  assert.equal(gateway.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK, undefined);
});

test("what would win over the effort picked, the login or a long tool is not inherited; in the plugin's env it is a choice", () => {
  const vars = { CLAUDE_CODE_EFFORT_LEVEL: "max", CLAUDE_CODE_SIMPLE: "1", MCP_TOOL_TIMEOUT: "60000" };
  const inherited = agentEnv({ ctrl: {}, pluginEnv: {}, inherited: { ...vars, PATH: "/bin" } });
  for (const key of Object.keys(vars)) assert.equal(inherited[key], undefined, key);
  assert.equal(inherited.PATH, "/bin");
  const chosen = agentEnv({ ctrl: {}, pluginEnv: vars, inherited: {} });
  for (const [key, value] of Object.entries(vars)) assert.equal(chosen[key], value, key);
});

test("applyAgentEnvDefaults: sets the default, keeps a set value", () => {
  const unset = {};
  applyAgentEnvDefaults(unset);
  assert.equal(unset.CLAUDE_CODE_THINKING_DISPLAY, "summarized");
  const set = { CLAUDE_CODE_THINKING_DISPLAY: "omitted" };
  applyAgentEnvDefaults(set);
  assert.equal(set.CLAUDE_CODE_THINKING_DISPLAY, "omitted");
});

test("discovery: custom agents come from the agent's `agent` option, without the `default` entry", async () => {
  const listed = [{ name: "diagnosis-analyst", description: "Finds root causes" }, { name: "pattern-analyst" }];
  const withAgents = await discoverAgent({
    command: process.execPath,
    args: [FAKE],
    claudeCode: { configDir: join(dir, "d1") },
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(listed) },
    listCustomAgents: true,
    timeoutMs: 15_000,
  });
  assert.deepEqual(withAgents.customAgents, [
    { name: "diagnosis-analyst", description: "Finds root causes" },
    { name: "pattern-analyst", description: undefined },
  ]);
  const without = await discoverAgent({
    command: process.execPath,
    args: [FAKE],
    claudeCode: { configDir: join(dir, "d2") },
    env: { FAKE_CUSTOM_AGENTS: JSON.stringify(listed) },
    timeoutMs: 15_000,
  });
  assert.deepEqual(without.customAgents, [], "listing off: the agent offers none under its default sources");
});

test("discovery: listing adds the user and project sources to the discovery session, with hooks off; the default run keeps its own", async () => {
  const meta = join(dir, "meta.json");
  const listed = [{ name: "diagnosis-analyst" }];
  const env = { FAKE_CUSTOM_AGENTS: JSON.stringify(listed), FAKE_META_OUT: meta };
  // Default settings (no sources): the agent lists the user's agents once the discovery session asks for them.
  const found = await discoverAgent({ command: process.execPath, args: [FAKE], claudeCode: { configDir: join(dir, "d3") }, env, listCustomAgents: true, timeoutMs: 15_000 });
  assert.deepEqual(found.customAgents.map((a) => a.name), ["diagnosis-analyst"]);
  const sent = JSON.parse(readFileSync(meta, "utf8"));
  assert.deepEqual([...sent.settingSources].sort(), ["project", "user"]);
  assert.equal(sent.settings.disableAllHooks, true);
  // Without listing, the session is the runtime's own: no sources, no settings added.
  const plain = await discoverAgent({ command: process.execPath, args: [FAKE], claudeCode: { configDir: join(dir, "d4") }, env, timeoutMs: 15_000 });
  assert.deepEqual(plain.customAgents, []);
  const unlisted = JSON.parse(readFileSync(meta, "utf8"));
  assert.deepEqual(unlisted.settingSources, []);
  assert.equal(unlisted.settings?.disableAllHooks, undefined);
});

test("agent env: one builder; an empty plugin value never hides the inherited one; nothing set means nothing forced", () => {
  const inherited = { CLAUDE_CONFIG_DIR: "/inherited", CLAUDE_CODE_THINKING_DISPLAY: "" };
  const emptyPlugin = agentEnv({ ctrl: {}, pluginEnv: { CLAUDE_CONFIG_DIR: "" }, inherited });
  assert.equal(emptyPlugin.CLAUDE_CONFIG_DIR, "/inherited");
  assert.equal(emptyPlugin.CLAUDE_CODE_THINKING_DISPLAY, "summarized", "an empty value counts as unset");
  assert.equal(emptyPlugin.CLAUDE_CONFIG_DIR, claudeConfigDirOf({}, { CLAUDE_CONFIG_DIR: "" }, inherited), "the reader agrees with the spawn");

  const plugin = agentEnv({ ctrl: {}, pluginEnv: { CLAUDE_CONFIG_DIR: "/plugin" }, inherited });
  assert.equal(plugin.CLAUDE_CONFIG_DIR, "/plugin");
  const option = agentEnv({ ctrl: { configDir: "/option" }, pluginEnv: { CLAUDE_CONFIG_DIR: "/plugin" }, inherited });
  assert.equal(option.CLAUDE_CONFIG_DIR, "/option");
  assert.equal(option.CLAUDE_CONFIG_DIR, claudeConfigDirOf({ configDir: "/option" }, { CLAUDE_CONFIG_DIR: "/plugin" }, inherited));

  const nothing = agentEnv({ ctrl: {}, pluginEnv: {}, inherited: {} });
  assert.equal("CLAUDE_CONFIG_DIR" in nothing, false, "not forced to ~/.claude: the agent decides");
  assert.equal(claudeConfigDirOf({}, {}, {}), join(homedir(), ".claude"), "the reader falls back to ~/.claude");

  const exec = agentEnv({ ctrl: {}, pluginEnv: {}, inherited: {}, claudeExecutable: "/bin/claude", streamCloseTimeoutMs: 1234 });
  assert.equal(exec.CLAUDE_CODE_EXECUTABLE, "/bin/claude");
  assert.equal(exec.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT, "1234");
});

test("agent env: the spawned agent gets the same value for an empty plugin value and an inherited one", async () => {
  const seen = await spawnedEnv({ env: { CLAUDE_CONFIG_DIR: "" }, inherited: { CLAUDE_CONFIG_DIR: join(dir, "inh-empty") } });
  assert.equal(seen.CLAUDE_CONFIG_DIR, join(dir, "inh-empty"));
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
