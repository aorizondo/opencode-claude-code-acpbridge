// Provider lifecycle: the agent process dying mid-turn, errors the ACP SDK rejects with as plain
// objects, a stream cancelled while its turn is still being set up, tool-less side calls and the
// registry, output of an aborted turn, and `/restart-acp` racing a setup or a tool loop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, createFakeAgent, opts, run, sys, user, asst, call, result, textOf, callsOf, sleep } from "./helpers.mjs";

const { ACPOrchestratorModel } = await import("../dist/provider/model.js");
const { getLink } = await import("../dist/plugin/sessions.js");

const SYS = sys("You are the build agent.");
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);
const waitFor = async (cond, ms = 2000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("waitFor: timed out");
    await sleep(10);
  }
};
const errorOf = (parts) => parts.find((p) => p.type === "error")?.error;

/** What the plugin's context hook injects from the registry (see plugin/index.ts). */
function registryOptions(ses) {
  const l = getLink(ses);
  return {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeCwd: l.cwd,
    resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeSysHash: l.sysHash, resumeIdPrefixes: l.idPrefixes, resumeCheckpoints: l.checkpoints,
  };
}

/** Every connection gets its own fake agent, as a respawned process would; `kill(i)` ends the
 *  i-th agent's output stream the way a dying process does. */
function respawning(agentOpts = {}) {
  const agents = [];
  const kills = [];
  const transport = () => {
    const a = createFakeAgent(agentOpts);
    agents.push(a);
    const base = a.transport();
    let terminate;
    const out = new TransformStream({ start(c) { terminate = () => c.terminate(); } });
    base.output.pipeTo(out.writable).catch(() => {});
    kills.push(() => terminate());
    return { input: base.input, output: out.readable, close: base.close };
  };
  const model = new ACPOrchestratorModel({ command: "fake", modelId: "claude-code", claudeCode: { systemPromptMode: "preset" }, transport, cwd: process.cwd() });
  return { agents, kills, model, done: () => { model.cleanup(); for (const a of agents) a.close(); } };
}

test("agent death mid-turn: the turn fails at once and the next one resumes on a new agent", async () => {
  const { agents, kills, model, done } = respawning();
  try {
    const r1 = run(model, opts([SYS, user("uno")], { session: "ses_lc1" }));
    await waitFor(() => agents.length === 1);
    const ns = await agents[0].next("newSession");
    await agents[0].next("prompt");
    kills[0]();
    const parts = await within(r1.done, 2000, "the dead agent's turn");
    assert.match(String(errorOf(parts)?.message), /exited unexpectedly/);

    const r2 = run(model, opts([SYS, user("uno"), user("dos")], { session: "ses_lc1", extra: registryOptions("ses_lc1") }));
    await waitFor(() => agents.length === 2);
    const rs = await agents[1].next("resumeSession");
    assert.equal(rs.sessionId, ns.sessionId, "same Claude Code session");
    const p2 = await agents[1].next("prompt");
    assert.match(p2.text, /dos/);
    await agents[1].chunk(ns.sessionId, "sigo");
    agents[1].endTurn(ns.sessionId);
    assert.equal(textOf(await within(r2.done, 2000, "second turn")), "sigo");
  } finally { done(); }
});

test("agent death while OpenCode runs a tool: the new agent gets the tool's result and goes on", async () => {
  const { agents, kills, model, done } = respawning();
  try {
    const hist = [SYS, user("lee x")];
    const r1 = run(model, opts(hist, { session: "ses_lc13" }));
    await waitFor(() => agents.length === 1);
    const ns = await agents[0].next("newSession");
    await agents[0].next("prompt");
    agents[0].callTool(ns.sessionId, "read", { path: "x" }).catch(() => {});
    const [tc] = callsOf(await within(r1.done, 2000, "tool step"));
    kills[0]();
    await waitFor(() => model.sessions.size === 0);
    const cont = [...hist, asst(call(tc.toolCallId, "read", { path: "x" })), result(tc.toolCallId, "read", "contenido")];
    const r2 = run(model, opts(cont, { session: "ses_lc13", extra: registryOptions("ses_lc13") }));
    await waitFor(() => agents.length === 2);
    assert.equal((await agents[1].next("resumeSession")).sessionId, ns.sessionId);
    const p = await agents[1].next("prompt");
    assert.match(p.text, /contenido[\s\S]*continue from where you left off/i);
    assert.doesNotMatch(p.text, /lee x/, "the question is not asked again");
    await agents[1].chunk(ns.sessionId, "leído");
    agents[1].endTurn(ns.sessionId);
    assert.equal(textOf(await within(r2.done, 2000, "the turn goes on")), "leído");
  } finally { done(); }
});

test("a JSON-RPC error object from the agent reaches OpenCode as a readable Error", async () => {
  const { model, done } = setup({ agent: { newSessionError: "session quota boom" } });
  try {
    const parts = await within(run(model, opts([SYS, user("x")], { session: "ses_lc2" })).done, 2000, "failed setup");
    const err = errorOf(parts);
    assert.ok(err instanceof Error, "an Error, not a plain object");
    assert.match(err.message, /session quota boom/);
    assert.doesNotMatch(err.message, /\[object Object\]/);
  } finally { done(); }
});

test("a session whose folder is gone fails at once and says which folder (OpenCode retried it for 85 s)", async () => {
  const { APICallError } = await import("@ai-sdk/provider");
  const { model, done } = setup({ agent: { newSessionError: "Invalid params: `cwd` does not exist on the machine running the agent: /work/gone" } });
  try {
    const parts = await run(model, opts([user("hola")], { session: "ses_gone", extra: { ocDirectory: "/work/gone" } })).done;
    const { error } = parts.find((p) => p.type === "error");
    assert.ok(APICallError.isInstance(error), String(error));
    assert.equal(error.isRetryable, false);
    assert.equal(error.responseHeaders["x-should-retry"], "false");
    assert.match(error.message, /folder.*\/work\/gone/);
  } finally { done(); }
});

test("a stream cancelled while its session is still opening sends no prompt", async () => {
  const { agent, model, done } = setup({ agent: { newSessionDelayMs: 200 } });
  try {
    const { stream } = await model.doStream(opts([SYS, user("x")], { session: "ses_lc3" }));
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    await agent.next("newSession", () => true, 2000);
    assert.equal(await agent.none("prompt", 300), null, "the agent runs no turn nobody reads");
  } finally { done(); }
});

test("a tool-less side call (title/summary) does not replace the conversation's registry link", async () => {
  const { agent, model, done } = setup();
  try {
    const r1 = run(model, opts([SYS, user("hola")], { session: "ses_lc4" }));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    await agent.chunk(ns.sessionId, "ok");
    agent.endTurn(ns.sessionId);
    await r1.done;
    const before = getLink("ses_lc4");
    assert.equal(before.acpSessionId, ns.sessionId);
    const r2 = run(model, opts([SYS, user("resume el chat")], { session: "ses_lc4", tools: [] }));
    const ns2 = await agent.next("newSession");
    await agent.next("prompt", (e) => e.sessionId === ns2.sessionId);
    await agent.chunk(ns2.sessionId, "Título");
    agent.endTurn(ns2.sessionId);
    await r2.done;
    assert.notEqual(ns2.sessionId, ns.sessionId);
    const after = getLink("ses_lc4");
    assert.equal(after.acpSessionId, ns.sessionId);
    assert.equal(after.convKey, before.convKey);
  } finally { done(); }
});

test("output an aborted turn still streams never leaks into the next turn", async () => {
  const { agent, model, done } = setup();
  try {
    const { stream } = await model.doStream(opts([SYS, user("uno")], { session: "ses_lc5" }));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    const reader = stream.getReader();
    await agent.chunk(ns.sessionId, "parcial");
    await reader.read();
    await reader.cancel();
    await agent.next("cancel");
    await agent.chunk(ns.sessionId, "TARDE");
    await sleep(30);
    const r2 = run(model, opts([SYS, user("uno"), user("dos")], { session: "ses_lc5" }));
    await agent.next("prompt", (e) => /dos/.test(e.text));
    await agent.chunk(ns.sessionId, "nuevo");
    agent.endTurn(ns.sessionId);
    const parts = await within(r2.done, 2000, "second turn");
    assert.equal(textOf(parts), "nuevo");
    const firstDelta = parts.findIndex((p) => p.type === "text-delta");
    const start = parts.findIndex((p) => p.type === "text-start" && p.id === parts[firstDelta].id);
    assert.ok(start >= 0 && start < firstDelta, "the text block is opened in this turn");
  } finally { done(); }
});

test("/restart-acp while a session is still opening fails that turn, non-retryable", async () => {
  const { agents, model, done } = respawning({ newSessionDelayMs: 300 });
  try {
    const r = run(model, opts([SYS, user("x")], { session: "ses_lc6" }));
    await waitFor(() => agents.length === 1);
    await sleep(50);
    await model.restart();
    const err = errorOf(await within(r.done, 3000, "turn in setup"));
    assert.match(String(err?.message), /restarted/);
    assert.equal(err.isRetryable, false);
  } finally { done(); }
});

test("/restart-acp while OpenCode runs a tool: the continuation with its result fails once", async () => {
  const { agents, model, done } = respawning();
  try {
    const hist = [SYS, user("lee x")];
    const r1 = run(model, opts(hist, { session: "ses_lc7" }));
    await waitFor(() => agents.length === 1);
    const ns = await agents[0].next("newSession");
    await agents[0].next("prompt");
    agents[0].callTool(ns.sessionId, "read", { path: "x" }).catch(() => {});
    const [tc] = callsOf(await within(r1.done, 2000, "tool step"));
    assert.equal(tc.toolName, "read");
    const rep = await model.restart();
    assert.equal(rep.interrupted, 1);
    const cont = [...hist, asst(call(tc.toolCallId, "read", { path: "x" })), result(tc.toolCallId, "read", "contenido")];
    await assert.rejects(run(model, opts(cont, { session: "ses_lc7" })).done, /restarted/);
    // …and the user's next message brings what the tool returned.
    const r2 = run(model, opts([...cont, user("sigue")], { session: "ses_lc7", extra: registryOptions("ses_lc7") }));
    await waitFor(() => agents.length === 2);
    assert.equal((await agents[1].next("resumeSession")).sessionId, ns.sessionId);
    assert.match((await agents[1].next("prompt")).text, /contenido[\s\S]*sigue$/);
    agents[1].endTurn(ns.sessionId);
    await within(r2.done, 2000, "the next turn");
  } finally { done(); }
});

test("/restart-acp while OpenCode runs a tool: a /btw in between does not use up the continuation's error", async () => {
  const { agents, model, done } = respawning();
  try {
    const hist = [SYS, user("lee x")];
    const r1 = run(model, opts(hist, { session: "ses_lc8" }));
    await waitFor(() => agents.length === 1);
    const ns = await agents[0].next("newSession");
    await agents[0].next("prompt");
    agents[0].callTool(ns.sessionId, "read", { path: "x" }).catch(() => {});
    const [tc] = callsOf(await within(r1.done, 2000, "tool step"));
    await model.restart();
    const cont = [...hist, asst(call(tc.toolCallId, "read", { path: "x" })), result(tc.toolCallId, "read", "contenido")];
    const b = run(model, opts([...cont, user("¿qué ha pasado?")], { session: "ses_lc8", extra: { requestKind: "generate" } }));
    await waitFor(() => agents.length === 2);
    const side = await agents[1].next("newSession");
    await agents[1].next("prompt");
    await agents[1].chunk(side.sessionId, "se reinició");
    agents[1].endTurn(side.sessionId);
    assert.equal(textOf(await within(b.done, 2000, "side question")), "se reinició");
    await assert.rejects(run(model, opts(cont, { session: "ses_lc8" })).done, /restarted/);
  } finally { done(); }
});

test("/restart-acp while the agent hangs in initialize: bounded, and the waiting turn fails", async () => {
  // An agent that reads nothing and answers nothing.
  const transport = () => {
    const c2a = new TransformStream();
    const a2c = new TransformStream();
    return { input: c2a.writable, output: a2c.readable };
  };
  const model = new ACPOrchestratorModel({ command: "fake", claudeCode: { systemPromptMode: "preset" }, transport, cwd: process.cwd() });
  try {
    const r = run(model, opts([SYS, user("x")], { session: "ses_lc8" }));
    await sleep(50);
    const t0 = Date.now();
    await within(model.restart(), 4000, "restart");
    assert.ok(Date.now() - t0 < 3500);
    assert.match(String(errorOf(await within(r.done, 2000, "stuck turn"))?.message), /restarted/);
  } finally { model.cleanup(); }
});
