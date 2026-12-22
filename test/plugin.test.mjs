import { test } from "node:test";
import assert from "node:assert/strict";
import "./helpers.mjs";

const { titleFrom, ACPPlugin } = await import("../dist/plugin/index.js");

test("title: first meaningful line of the first user message, never model output", () => {
  assert.equal(titleFrom([{ role: "user", content: [{ type: "text", text: '"Lee el fichero a.txt y dime su primera línea."' }] }]), "Lee el fichero a.txt y dime su primera línea.");
  assert.equal(titleFrom([{ role: "user", content: "\n\n# Arregla el login\nmás detalle" }]), "Arregla el login");
  const long = titleFrom([{ role: "user", content: "Necesito que revises el plugin que está en acp-model-provider para poder usar claude-code desde opencode" }]);
  assert.ok(long.length <= 61 && long.endsWith("…"), long);
  assert.equal(titleFrom([{ role: "user", content: "<system-reminder>x</system-reminder>\nhola mundo" }]), "hola mundo");
  assert.equal(titleFrom([]), undefined);
});

test("environment: the unfiltered hook runs before inject and hands the env cwd to the session", async () => {
  const hooks = [];
  const disposable = () => ({ dispose: async () => {} });
  const ctx = {
    session: {
      hook: async (name, cb, opts) => {
        hooks.push({ name, cb, providerID: opts?.providerID });
        return disposable();
      },
      get: async () => ({ location: { directory: "/home/u/other" } }),
    },
    event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    permission: { hook: async () => disposable() },
    tool: { hook: async () => disposable() },
  };
  const cleanup = await ACPPlugin.setup(ctx);
  try {
    const contexts = hooks.filter((h) => h.name === "context");
    assert.equal(contexts.length, 2);
    assert.equal(contexts[0].providerID, undefined, "environment hook is unfiltered");
    assert.equal(contexts[1].providerID, "acp", "inject stays provider-filtered");
    assert.ok(hooks.filter((h) => h.name === "compaction" || h.name === "generate").some((h) => h.providerID === undefined));

    const env = "Here is some useful information about the environment you are running in:\n<env>\n  Working directory: /work/app\n  Platform: linux\n</env>";
    const event = {
      sessionID: "ses_env",
      model: { providerID: "anthropic" },
      agent: "build",
      tools: {},
      options: {},
      system: [{ text: `Rules.\n${env}`, metadata: { experimental: { instructions: [{ key: "core/environment", text: env }] } } }],
      messages: [],
    };
    await contexts[0].cb(event);
    assert.ok(!event.system[0].text.includes("Working directory"));

    const acp = { sessionID: "ses_env", model: { providerID: "acp" }, agent: "claude-default", tools: {}, options: {}, system: [], messages: [] };
    await contexts[1].cb(acp);
    assert.equal(acp.options.ocDirectory, "/work/app");

    const plain = { sessionID: "ses_plain", model: { providerID: "acp" }, agent: "claude-default", tools: {}, options: {}, system: [], messages: [] };
    await contexts[1].cb(plain);
    assert.equal(plain.options.ocDirectory, "/home/u/other");

    // a request without an environment block keeps the stored cwd
    await contexts[0].cb({ sessionID: "ses_env", model: { providerID: "anthropic" }, agent: "build", tools: {}, options: {}, system: [], messages: [] });
    const kept = { sessionID: "ses_env", model: { providerID: "acp" }, agent: "claude-default", tools: {}, options: {}, system: [], messages: [] };
    await contexts[1].cb(kept);
    assert.equal(kept.options.ocDirectory, "/work/app");

    // a paired machine replaces it: no usable directory, so the session's own applies again
    const machine = "Here is some useful information about the environment you are running in:\n<env>\n  Working directory: machine:/srv/app\n  Machine: laptop\n</env>";
    await contexts[0].cb({
      sessionID: "ses_env",
      model: { providerID: "anthropic" },
      agent: "build",
      tools: {},
      options: {},
      system: [{ text: machine, metadata: { experimental: { instructions: [{ key: "core/environment", text: machine }] } } }],
      messages: [],
    });
    const remote = { sessionID: "ses_env", model: { providerID: "acp" }, agent: "claude-default", tools: {}, options: {}, system: [], messages: [] };
    await contexts[1].cb(remote);
    assert.equal(remote.options.ocDirectory, "/home/u/other");
  } finally {
    await cleanup();
  }
});

test("memory access: the evaluate hook exists only while Claude Code's auto memory is on", async () => {
  const evaluateHooks = async (options) => {
    let count = 0;
    const disposable = () => ({ dispose: async () => {} });
    const ctx = {
      options,
      session: { hook: async () => disposable(), get: async () => ({ location: { directory: "/tmp" } }) },
      event: { subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
      permission: { hook: async (name) => { if (name === "evaluate") count++; return disposable(); } },
      tool: { hook: async () => disposable() },
    };
    const cleanup = await ACPPlugin.setup(ctx);
    await cleanup();
    return count;
  };
  assert.equal(await evaluateHooks({}), 0, "off by default, like the memory itself");
  assert.equal(await evaluateHooks({ claudeCode: { autoMemory: true } }), 1);
  assert.equal(await evaluateHooks({ memoryAccess: true }), 1);
  assert.equal(await evaluateHooks({ claudeCode: { autoMemory: true }, memoryAccess: false }), 0);
});
