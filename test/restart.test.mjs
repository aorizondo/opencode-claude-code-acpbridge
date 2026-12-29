// `/restart-acp`: the orchestrator drops its agent process and every live session, and the
// next turn of a conversation runs on a NEW process that resumes the same Claude Code session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createFakeAgent, opts, run, sys, user, textOf } from "./helpers.mjs";

const { ACPOrchestratorModel, liveOrchestrators } = await import("../dist/provider/model.js");
const { renderRestart } = await import("../dist/plugin/restart-command.js");
const { getLink } = await import("../dist/plugin/sessions.js");

/** What the plugin's context hook injects from the registry (see plugin/index.ts). */
function registryOptions(ses) {
  const l = getLink(ses);
  return {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeCwd: l.cwd,
    resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeSysHash: l.sysHash, resumeIdPrefixes: l.idPrefixes, resumeCheckpoints: l.checkpoints,
  };
}

const SYS = sys("You are the build agent.");
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);

/** A model whose every connection gets its own fake agent, as a respawned process would. */
function setupRespawn() {
  const agents = [];
  const transport = () => { const a = createFakeAgent(); agents.push(a); return a.transport(); };
  const model = new ACPOrchestratorModel({ command: "fake", modelId: "claude-code", claudeCode: { systemPromptMode: "preset" }, transport, cwd: process.cwd() });
  return { agents, model, done: () => { model.cleanup(); for (const a of agents) a.close(); } };
}

test("restart: idle session closes, next turn resumes it on a new agent", async () => {
  const { agents, model, done } = setupRespawn();
  try {
    assert.ok(liveOrchestrators().has(model), "registered globally for the plugin command");
    const r1 = run(model, opts([SYS, user("uno")], { session: "ses_rs1" }));
    await new Promise((r) => setTimeout(r, 0));
    const a1 = agents[0];
    const ns = await a1.next("newSession");
    await a1.next("prompt");
    await a1.chunk(ns.sessionId, "hola");
    a1.endTurn(ns.sessionId);
    await within(r1.done, 2000, "first turn");

    const rep = await model.restart();
    assert.deepEqual({ hadProcess: rep.hadProcess, sessions: rep.sessions, interrupted: rep.interrupted }, { hadProcess: true, sessions: 1, interrupted: 0 });
    await a1.next("ext", (e) => e.method === "session/close" && e.params.sessionId === ns.sessionId);

    const r2 = run(model, opts([SYS, user("uno"), { role: "assistant", content: [{ type: "text", text: "hola" }] }, user("dos")], { session: "ses_rs1", extra: registryOptions("ses_rs1") }));
    await within((async () => { while (agents.length < 2) await new Promise((r) => setTimeout(r, 10)); })(), 2000, "respawn");
    const a2 = agents[1];
    const rs = await a2.next("resumeSession");
    assert.equal(rs.sessionId, ns.sessionId, "same Claude Code session");
    const p2 = await a2.next("prompt");
    assert.match(p2.text, /dos/);
    assert.doesNotMatch(p2.text, /uno/, "nothing replayed");
    await a2.chunk(ns.sessionId, "sigo");
    a2.endTurn(ns.sessionId);
    assert.equal(textOf(await within(r2.done, 2000, "second turn")), "sigo");
  } finally { done(); }
});

test("restart: a running turn fails at once, non-retryable", async () => {
  const { agents, model, done } = setupRespawn();
  try {
    const r1 = run(model, opts([SYS, user("largo")], { session: "ses_rs2" }));
    await new Promise((r) => setTimeout(r, 0));
    await agents[0].next("newSession");
    await agents[0].next("prompt");
    const rep = await model.restart();
    assert.equal(rep.interrupted, 1);
    const parts = await within(r1.done, 2000, "interrupted turn");
    const err = parts.find((p) => p.type === "error")?.error;
    assert.match(String(err?.message), /restarted/);
    assert.equal(err.isRetryable, false);
  } finally { done(); }
});

test("restart: nothing running reports so", async () => {
  const { model, done } = setupRespawn();
  try {
    const rep = await model.restart();
    assert.equal(rep.hadProcess, false);
    assert.match(renderRestart([rep]), /No Claude Code agent was running/);
    assert.match(renderRestart([{ hadProcess: true, sessions: 2, interrupted: 1, pid: 42 }]), /pid 42[\s\S]*closed: 2[\s\S]*interrupted: 1/);
  } finally { done(); }
});
