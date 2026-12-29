// Side calls: requests OpenCode sends with the conversation's session id that are no turn of it —
// `/btw` (`session.generate`), the compaction it runs in the background of a turn, a call without
// tools. Each one is answered in a fork of the conversation's Claude Code session, thrown away
// afterwards: the conversation's own session is never written to, cancelled, closed or re-linked.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, textOf, callsOf, finishOf, sleep, decisions, TOOLS } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");
const { modelSwitchListeners } = await import("../dist/provider/model.js");

const SYS = sys("You are the build agent.");
const V2 = { claudeCode: { historyMode: "v2" } };
const REPLACE = { systemPromptMode: "replace", claudeCode: { historyMode: "v2" } };
const SUMMARY_REQ = "You MUST summarize the conversation above into a structured summary.";
/** How OpenCode opens the history after a compaction whose summary was `text`; `recent`: the messages it kept word for word. */
const checkpoint = (text, recent) => `<conversation-checkpoint>\nThe following is a summary and serialized record […].\n\n<summary>\n${text}\n</summary>${
  recent ? `\n\n<recent-context>\n${recent}\n</recent-context>` : ""}\n</conversation-checkpoint>`;
const CKPT = checkpoint("Resumen: hay que leer x.");
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);

/** What the plugin's hook adds to a call from the registry. */
function link(session) {
  const l = getLink(session);
  if (!l) return {};
  return {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeCwd: l.cwd,
    resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeSysHash: l.sysHash, resumeIdPrefixes: l.idPrefixes, resumeCheckpoints: l.checkpoints,
  };
}
const question = (q) => user(`The user is asking a quick side question about the conversation so far. Do not call any tools and do not take any actions.\n\n${q}`);
/** `/btw <q>` as OpenCode sends it: the history so far, the same tools, the question last. */
const btw = (hist, q, session, o = {}) => opts([...hist, question(q)], { session, ...o, extra: { ...link(session), requestKind: "generate", ...o.extra } });
const main = (hist, session, o = {}) => opts(hist, { session, ...o, extra: { ...link(session), requestKind: "primary", ...o.extra } });
const compaction = (hist, session) => opts([...hist, user(SUMMARY_REQ)], { session, extra: { ...link(session), requestKind: "compaction" } });

async function start(s, hist, session, o) {
  const r = run(s.model, main(hist, session, o));
  const ns = await s.agent.next("newSession");
  await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
  return { r, sid: ns.sessionId };
}
async function reply(s, sid, r, text) {
  await s.agent.chunk(sid, text);
  s.agent.endTurn(sid);
  return within(r.done, 2000, `turn of ${sid}`);
}
/** Everything that reached session `sid` after log position `from`, except its MCP traffic. */
const touched = (s, sid, from) => s.agent.log.slice(from)
  .filter((e) => (e.sessionId ?? e.params?.sessionId) === sid && !["mcp-notification", "forkSession", "forked", "forkRaw"].includes(e.type))
  .map((e) => (e.type === "ext" ? e.method : e.type));
/** The agent announces every tool call on the session before it makes it over MCP. */
const announce = (s, sid, name) => s.agent.toolUpdate(sid, { sessionUpdate: "tool_call", toolCallId: `toolu_${name}`, title: name, status: "pending", _meta: { claudeCode: { toolName: `mcp__host__${name}` } } });
/** A turn up to its first tool call, which waits for its result (`pending`). `hist`: what OpenCode has once the tool ran. */
async function toolStep(s, session, output = "CONTENIDO") {
  const t1 = await start(s, [SYS, user("lee x")], session);
  await announce(s, t1.sid, "read");
  const pending = s.agent.callTool(t1.sid, "read", { path: "x" });
  pending.catch(() => {});
  const [c] = callsOf(await within(t1.r.done, 2000, "tool step"));
  const hist = [SYS, user("lee x"), asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", output)];
  return { sid: t1.sid, pending, hist };
}
/** The compaction `k` answered in a fork; resolves to the prompt the fork got. */
async function summarizedAside(s, k) {
  const fork = await within(s.agent.next("forked"), 2000, "fork for the compaction");
  const p = await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
  assert.equal(textOf(await reply(s, fork.sessionId, k, "RESUMEN")), "RESUMEN");
  return p;
}
const gone = (s, sid) => s.agent.log.some((e) => e.type === "ext" && /^session\/(close|delete)$/.test(e.method) && e.params.sessionId === sid);

// ---------------------------------------------------------------- /btw

test("/btw on an idle conversation is answered in a fork; the conversation goes on as if it never happened", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc1");
    await reply(s, t1.sid, t1.r, "R1");
    const before = getLink("ses_sc1");
    const at = s.agent.log.length;

    const hist = [SYS, user("uno"), asst("R1")];
    const b = run(s.model, btw(hist, "¿qué dije?", "ses_sc1"));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    assert.match(p.text, /¿qué dije\?$/);
    assert.doesNotMatch(p.text, /\buno\b|R1|conversation_history|<context>/, "the fork already holds the conversation");
    assert.equal(textOf(await reply(s, fork.sessionId, b, "dijiste uno")), "dijiste uno");
    assert.equal(finishOf(b.parts).finishReason.unified, "stop");
    await sleep(20);
    assert.ok(gone(s, fork.sessionId), "the fork is closed once it answered");
    assert.deepEqual(touched(s, t1.sid, at), [], "nothing reached the conversation's session");
    assert.deepEqual(getLink("ses_sc1"), before, "its registry entry is untouched");

    const r2 = run(s.model, main([...hist, user("dos")], "ses_sc1"));
    const p2 = await s.agent.next("prompt");
    assert.equal(p2.sessionId, t1.sid, "same session");
    assert.equal(p2.text, "dos", "the question is not part of the conversation");
    await reply(s, t1.sid, r2, "R2");
    assert.deepEqual((await decisions("ses_sc1")).map((d) => d.decision), ["new", "side", "reuse"]);
  } finally { s.done(); }
});

test("/btw while the turn runs: the turn is not cancelled and each answer goes to its own stream", async () => {
  const s = setup(REPLACE);
  try {
    const t1 = await start(s, [SYS, user("tarea larga")], "ses_sc2");
    await s.agent.chunk(t1.sid, "trabajando ");
    const at = s.agent.log.length;
    // OpenCode's history stops before the answer still being written; a plugin that only edits the
    // turn's own requests makes the system prompt of this one differ.
    const b = run(s.model, btw([sys("You are the build agent. (without the plugin's lines)"), user("tarea larga")], "¿por dónde vas?", "ses_sc2"));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    assert.match(p.text, /¿por dónde vas\?$/);
    assert.doesNotMatch(p.text, /tarea larga/);
    await s.agent.chunk(t1.sid, "sin parar");
    assert.equal(textOf(await reply(s, fork.sessionId, b, "por la mitad")), "por la mitad");
    assert.deepEqual(touched(s, t1.sid, at), [], "the running turn never noticed");
    const parts = await reply(s, t1.sid, t1.r, ", listo");
    assert.equal(textOf(parts), "trabajando sin parar, listo");
    assert.equal(finishOf(parts).finishReason.raw, "end_turn");
  } finally { s.done(); }
});

test("/btw in a tool loop does not hand over the results the turn waits for", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("lee x e y")], "ses_sc3");
    await announce(s, t1.sid, "read");
    await announce(s, t1.sid, "read");
    const pending = s.agent.callTool(t1.sid, "read", { path: "x" });
    const pending2 = s.agent.callTool(t1.sid, "read", { path: "y" });
    const [c, d] = callsOf(await within(t1.r.done, 2000, "tool step"));
    const step = [SYS, user("lee x e y"), asst(call(c.toolCallId, "read", { path: "x" }), call(d.toolCallId, "read", { path: "y" })), result(c.toolCallId, "read", "CONTENIDO")];
    // The first tool finished in OpenCode, the second one still runs.
    const b = run(s.model, btw(step, "¿qué lees?", "ses_sc3"));
    const fork = await s.agent.next("forked");
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    // The transcript the fork copies has neither call, so they go along; that is all it is told.
    const [calls, question] = p.text.split("</latest_tool_calls>\n");
    assert.match(calls, /^<latest_tool_calls>\n[^\n]*still running[^\n]*\n<tool_call name="mcp__host__read">{"path":"x"}<\/tool_call>\n<tool_result name="mcp__host__read">CONTENIDO<\/tool_result>\n<tool_call name="mcp__host__read">{"path":"y"}<\/tool_call>\n$/);
    assert.match(question, /^The user is asking a quick side question[\s\S]*¿qué lees\?$/);
    assert.equal(textOf(await reply(s, fork.sessionId, b, "x")), "x");

    const hist = [...step, result(d.toolCallId, "read", "OTRO")];
    const r2 = run(s.model, main(hist, "ses_sc3"));
    assert.match(JSON.stringify(await within(pending, 2000, "tool result")), /CONTENIDO/);
    assert.match(JSON.stringify(await within(pending2, 2000, "tool result")), /OTRO/);
    assert.equal(textOf(await reply(s, t1.sid, r2, "leído")), "leído");
    assert.equal(s.agent.log.filter((e) => e.type === "prompt" && e.sessionId === t1.sid).length, 1);
    assert.equal(s.agent.log.some((e) => e.type === "cancel" && e.sessionId === t1.sid), false);
  } finally { s.done(); }
});

test("/btw reads the conversation's prompt cache: the fork is opened with its system prompt and tools", async () => {
  const s = setup(REPLACE);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc4");
    await reply(s, t1.sid, t1.r, "R1");
    const opened = s.agent.log.find((e) => e.type === "newSession");
    const b = run(s.model, btw([sys("Another text"), user("uno"), asst("R1")], "¿y?", "ses_sc4", { tools: TOOLS.slice(0, 1) }));
    const fork = await s.agent.next("forkSession");
    assert.equal(fork.meta.systemPrompt, opened.meta.systemPrompt);
    assert.deepEqual(fork.meta.claudeCode, opened.meta.claudeCode);
    assert.deepEqual((await s.agent.listTools(fork.sessionId)).tools, (await s.agent.listTools(t1.sid)).tools);
    await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    await reply(s, fork.sessionId, b, "ok");
  } finally { s.done(); }
});

test("/btw can't run anything: tool calls and permission requests are refused, never shown", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc5");
    await reply(s, t1.sid, t1.r, "R1");
    const b = run(s.model, btw([SYS, user("uno"), asst("R1")], "¿y?", "ses_sc5", { extra: { hasQuestion: true } }));
    const fork = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    const refused = await within(s.agent.callTool(fork.sessionId, "bash", { command: "ls" }).catch((e) => e.message), 2000, "tool call");
    assert.match(JSON.stringify(refused), /no tools/i);
    const verdict = await within(s.agent.requestPermission(fork.sessionId, { toolCallId: "tu", title: "Write /x", kind: "edit", rawInput: {} }, [
      { optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" },
    ]), 2000, "permission");
    assert.deepEqual(verdict.outcome, { outcome: "selected", optionId: "reject" });
    const parts = await reply(s, fork.sessionId, b, "sin herramientas");
    assert.equal(textOf(parts), "sin herramientas");
    assert.equal(callsOf(parts).length, 0);
  } finally { s.done(); }
});

test("two /btw at once: each one has its own fork and its own answer", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc6");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("uno"), asst("R1")];
    const a = run(s.model, btw(hist, "pregunta A", "ses_sc6"));
    const b = run(s.model, btw(hist, "pregunta B", "ses_sc6"));
    const pa = await s.agent.next("prompt", (e) => /pregunta A/.test(e.text));
    const pb = await s.agent.next("prompt", (e) => /pregunta B/.test(e.text));
    assert.equal(new Set([t1.sid, pa.sessionId, pb.sessionId]).size, 3);
    assert.equal(textOf(await reply(s, pb.sessionId, b, "resp B")), "resp B");
    assert.equal(textOf(await reply(s, pa.sessionId, a, "resp A")), "resp A");
    await sleep(20);
    assert.deepEqual([...s.model["sessions"].keys()], ["ses_sc6"], "only the conversation stays");
  } finally { s.done(); }
});

test("/btw closed before it answers, or that fails, leaves nothing behind", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc7");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("uno"), asst("R1")];
    const at = s.agent.log.length;

    const { stream } = await s.model.doStream(btw(hist, "me arrepiento", "ses_sc7"));
    const reader = stream.getReader();
    await reader.read();
    const f1 = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === f1.sessionId);
    await reader.cancel();
    await s.agent.next("cancel", (e) => e.sessionId === f1.sessionId);
    await sleep(20);
    assert.ok(gone(s, f1.sessionId), "cancelled: closed");

    const b = run(s.model, btw(hist, "falla", "ses_sc7"));
    const f2 = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === f2.sessionId);
    s.agent.failTurn(f2.sessionId, "API Error: overloaded");
    const failed = await within(b.done, 2000, "failed question");
    assert.match(String(failed.find((p) => p.type === "error")?.error), /overloaded/);
    await sleep(20);
    assert.ok(gone(s, f2.sessionId), "failed: closed");
    assert.deepEqual(touched(s, t1.sid, at), []);
    assert.deepEqual([...s.model["sessions"].keys()], ["ses_sc7"]);
  } finally { s.done(); }
});

test("/btw closed while its fork is being opened: no prompt goes out and the fork is closed", async () => {
  const s = setup({ ...V2, agent: { forkDelayMs: 80 } });
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc8");
    await reply(s, t1.sid, t1.r, "R1");
    const { stream } = await s.model.doStream(btw([SYS, user("uno"), asst("R1")], "nada", "ses_sc8"));
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    const fork = await s.agent.next("forked");
    assert.equal(await s.agent.none("prompt", 100), null);
    assert.ok(gone(s, fork.sessionId));
    assert.deepEqual([...s.model["sessions"].keys()], ["ses_sc8"]);
  } finally { s.done(); }
});

test("/btw does not wait for the conversation, nor the conversation for it", async () => {
  const s = setup({ claudeCode: { historyMode: "v2", autoCompactPct: 50 }, agent: { forkDelayMs: 150 } });
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc9");
    await s.agent.usage(t1.sid, 600, 1000);
    await reply(s, t1.sid, t1.r, "R1");
    await s.agent.next("prompt", (e) => e.text === "/compact"); // the native compaction runs…
    const hist = [SYS, user("uno"), asst("R1")];
    const r2 = run(s.model, main([...hist, user("dos")], "ses_sc9")); // …and the next turn waits for it
    await sleep(30);
    const b = run(s.model, btw([...hist, user("dos")], "¿qué pasa?", "ses_sc9"));
    const fork = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    assert.equal(textOf(await reply(s, fork.sessionId, b, "compactando")), "compactando");
    s.agent.endTurn(t1.sid);
    // A turn sent while a fork is being opened goes straight on.
    await s.agent.next("prompt", (e) => e.sessionId === t1.sid && /dos/.test(e.text));
    await reply(s, t1.sid, r2, "R2");
    await s.agent.none("prompt", 50);
    s.agent.endTurn(t1.sid);
    await sleep(20);
    const b2 = run(s.model, btw([...hist, user("dos"), asst("R2")], "otra", "ses_sc9"));
    const r3 = run(s.model, main([...hist, user("dos"), asst("R2"), user("tres")], "ses_sc9"));
    const first = await s.agent.next("prompt", (e) => /otra|tres/.test(e.text));
    assert.match(first.text, /tres/, "the turn goes out before the slow fork is ready");
    await reply(s, t1.sid, r3, "R3");
    const p = await s.agent.next("prompt", (e) => /otra/.test(e.text));
    await reply(s, p.sessionId, b2, "ok");
  } finally { s.done(); }
});

test("/btw with no live session forks the registered one; it neither resumes it nor takes its place", async () => {
  const s1 = setup(V2);
  const t1 = await start(s1, [SYS, user("uno")], "ses_sc10");
  await reply(s1, t1.sid, t1.r, "R1");
  s1.done();
  const before = getLink("ses_sc10");
  const s = setup(V2); // OpenCode restarted
  try {
    const b = run(s.model, btw([SYS, user("uno"), asst("R1")], "¿qué dije?", "ses_sc10"));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.match(p.text, /¿qué dije\?$/);
    assert.doesNotMatch(p.text, /\buno\b|R1/);
    await reply(s, p.sessionId, b, "uno");
    await sleep(20);
    assert.equal(s.agent.log.some((e) => e.type === "resumeSession"), false);
    assert.equal(s.model["sessions"].size, 0);
    assert.deepEqual(getLink("ses_sc10"), before);
  } finally { s.done(); }
});

test("/btw with no live session tells the fork what another model did, also after a plugin hid old messages", async () => {
  const s1 = setup(V2);
  const old = [SYS, user("uno"), asst("R0"), user("apunta esto"), asst("apuntado"), user("lee x")];
  const t1 = await start(s1, old, "ses_sc43");
  const pending = s1.agent.callTool(t1.sid, "read", { path: "x" });
  const [c] = callsOf(await t1.r.done);
  const hist = [...old, asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", "CONTENIDO")];
  const r2 = run(s1.model, main(hist, "ses_sc43"));
  await pending;
  await reply(s1, t1.sid, r2, "leído");
  s1.done();
  const s = setup(V2); // OpenCode restarted
  try {
    const now = [...hist.filter((m) => !/"uno"|R0|apunta/.test(JSON.stringify(m))), asst("leído"), user("borra el índice"), asst("borrado")];
    const b = run(s.model, btw(now, "¿qué se borró?", "ses_sc43"));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.match(p.text, /borra el índice[\s\S]*borrado[\s\S]*¿qué se borró\?$/);
    assert.doesNotMatch(p.text, /lee x|CONTENIDO|leído/);
    await reply(s, p.sessionId, b, "el índice");
  } finally { s.done(); }
});

test("/btw with nothing to fork gets the history replayed into a session of its own", async () => {
  const s = setup(V2);
  try {
    const b = run(s.model, btw([SYS, user("lo hizo otro modelo"), asst("hecho por otro")], "¿qué hizo?", "ses_sc11"));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt");
    assert.match(p.text, /conversation_history[\s\S]*hecho por otro[\s\S]*¿qué hizo\?$/);
    await reply(s, ns.sessionId, b, "eso");
    await sleep(20);
    assert.ok(gone(s, ns.sessionId));
    assert.equal(getLink("ses_sc11"), undefined, "a side call never registers the conversation");
  } finally { s.done(); }
});

test("a side session's transcript is deleted when the agent can; the conversation's never is", async () => {
  const s = setup({ ...V2, agent: { sessionDelete: true } });
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc12");
    await reply(s, t1.sid, t1.r, "R1");
    const b = run(s.model, btw([SYS, user("uno"), asst("R1")], "¿y?", "ses_sc12"));
    const fork = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    await reply(s, fork.sessionId, b, "ok");
    await sleep(20);
    // Answered or cut short by a restart.
    run(s.model, btw([SYS, user("uno"), asst("R1")], "¿y ahora?", "ses_sc12"));
    const fork2 = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === fork2.sessionId);
    await s.model.restart();
    const deleted = s.agent.log.filter((e) => e.type === "ext" && e.method === "session/delete").map((e) => e.params.sessionId);
    assert.deepEqual(deleted, [fork.sessionId, fork2.sessionId]);
    assert.ok(s.agent.log.some((e) => e.type === "ext" && e.method === "session/close" && e.params.sessionId === t1.sid));
  } finally { s.done(); }
});

test("Claude Code switching models inside a side call does not move OpenCode's session", async () => {
  const s = setup({ ...V2, modelId: "sonnet", agent: { modelOption: true } });
  const changes = [];
  const listener = async (change) => { changes.push(change); return true; };
  modelSwitchListeners().add(listener);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc13");
    await reply(s, t1.sid, t1.r, "R1");
    const b = run(s.model, btw([SYS, user("uno"), asst("R1")], "¿y?", "ses_sc13"));
    const fork = await s.agent.next("forked");
    await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    await s.agent.modelSwitch(fork.sessionId, "haiku");
    await reply(s, fork.sessionId, b, "ok");
    await sleep(20);
    assert.deepEqual(changes, []);
  } finally { modelSwitchListeners().delete(listener); s.done(); }
});

test("/btw before the agent has started on the turn takes the turn's message along", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc14");
    // The very first turn: there is nothing in the transcript to fork yet.
    const a = run(s.model, btw([SYS, user("uno")], "¿qué te pedí?", "ses_sc14"));
    const ns = await s.agent.next("newSession");
    const pa = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(pa.text, /uno[\s\S]*¿qué te pedí\?$/);
    await reply(s, ns.sessionId, a, "uno");
    await reply(s, t1.sid, t1.r, "R1");

    // A later one: the fork may not have the message the turn has just been given.
    const hist = [SYS, user("uno"), asst("R1"), user("dos")];
    const r2 = run(s.model, main(hist, "ses_sc14"));
    await s.agent.next("prompt", (e) => e.sessionId === t1.sid);
    const b = run(s.model, btw(hist, "¿y ahora?", "ses_sc14"));
    const fork = await s.agent.next("forked");
    const pb = await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    assert.match(pb.text, /^dos[\s\S]*¿y ahora\?$/);
    await reply(s, fork.sessionId, b, "dos");
    await reply(s, t1.sid, r2, "R2");
  } finally { s.done(); }
});

test("/btw with a message in its history that a plugin hides from the turns sends only the question", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc15");
    await reply(s, t1.sid, t1.r, "R1");
    const b = run(s.model, btw([SYS, user("<note>only here</note>"), user("uno"), asst("R1")], "¿y?", "ses_sc15"));
    const fork = await s.agent.next("forked");
    const p = await s.agent.next("prompt", (e) => e.sessionId === fork.sessionId);
    assert.match(p.text, /¿y\?$/);
    assert.doesNotMatch(p.text, /\buno\b|R1|only here/);
    await reply(s, fork.sessionId, b, "ok");
  } finally { s.done(); }
});

// ---------------------------------------------------------------- other side calls

test("/btw tells the fork what another model did, even when the user repeated an earlier message there", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("sigue")], "ses_sc31");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("sigue"), asst("R1"), user("borra el índice"), asst("borrado"), user("sigue"), asst("seguido")];
    const b = run(s.model, btw(hist, "¿qué se borró?", "ses_sc31"));
    const fork = await s.agent.next("forked");
    const p = await s.agent.next("prompt");
    assert.match(p.text, /borra el índice[\s\S]*borrado[\s\S]*sigue[\s\S]*seguido[\s\S]*¿qué se borró\?$/);
    assert.doesNotMatch(p.text, /R1/);
    await reply(s, fork.sessionId, b, "el índice");
  } finally { s.done(); }
});

test("a background compaction leaves the running turn alone", async () => {
  const s = setup(REPLACE);
  try {
    const t1 = await start(s, [SYS, user("lee x")], "ses_sc20");
    await announce(s, t1.sid, "read");
    const pending = s.agent.callTool(t1.sid, "read", { path: "x" });
    const [c] = callsOf(await within(t1.r.done, 2000, "tool step"));
    const step = [user("lee x"), asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", "CONTENIDO")];
    const r2 = run(s.model, main([SYS, ...step], "ses_sc20"));
    await within(pending, 2000, "tool result");
    const at = s.agent.log.length;
    // Its history stops before the last assistant message; its system prompt may differ.
    const o = { session: "ses_sc20", extra: { ...link("ses_sc20"), requestKind: "compaction" } };
    const k = run(s.model, opts([sys("Another text"), user("lee x"), user(SUMMARY_REQ)], o));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    assert.equal(p.text, SUMMARY_REQ);
    assert.equal(textOf(await reply(s, fork.sessionId, k, "RESUMEN")), "RESUMEN");
    await sleep(20);
    assert.deepEqual(touched(s, t1.sid, at), []);
    const parts = await reply(s, t1.sid, r2, "leído");
    assert.equal(textOf(parts), "leído");
    assert.equal(finishOf(parts).finishReason.raw, "end_turn");
  } finally { s.done(); }
});

test("a compaction the user's turn overtakes ends its stream, and does not compact the session later", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc21");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("uno"), asst("R1")];
    const k = run(s.model, opts([SYS, user("uno"), user(SUMMARY_REQ)], { session: "ses_sc21", extra: { ...link("ses_sc21"), requestKind: "compaction" } }));
    const pk = await s.agent.next("prompt", (e) => /MUST summarize/.test(e.text));
    assert.equal(pk.sessionId, t1.sid, "idle: served by the live session, warm");
    const r2 = run(s.model, main([...hist, user("dos")], "ses_sc21"));
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    const parts = await within(k.done, 2000, "the overtaken compaction");
    const { error } = parts.find((p) => p.type === "error") ?? {};
    assert.ok(error, "OpenCode is told it got no summary");
    assert.notEqual(error.isRetryable, false, "and asks for it again");
    assert.equal(textOf(await reply(s, t1.sid, r2, "R2")), "R2");
    assert.equal(await s.agent.none("prompt", 100), null, "no /compact: OpenCode compacted nothing");
  } finally { s.done(); }
});

test("a turn the conversation's next one overtakes ends for good: retried, it would take the session back", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc37");
    const r2 = run(s.model, main([SYS, user("uno"), user("dos")], "ses_sc37"));
    const { error } = (await within(t1.r.done, 2000, "the overtaken turn")).find((p) => p.type === "error") ?? {};
    assert.equal(error?.isRetryable, false);
    assert.equal(error.responseHeaders["x-should-retry"], "false");
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(textOf(await reply(s, t1.sid, r2, "R2")), "R2");
  } finally { s.done(); }
});

test("a compaction the live session answers also covers the turns another model ran", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc24");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("uno"), asst("R1"), user("dos"), asst("hecho por otro")];
    const k = run(s.model, opts([...hist, user(SUMMARY_REQ)], { session: "ses_sc24", extra: { ...link("ses_sc24"), requestKind: "compaction" } }));
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, t1.sid);
    assert.match(p.text, /dos[\s\S]*hecho por otro[\s\S]*MUST summarize/);
    assert.doesNotMatch(p.text, /\buno\b|R1/);
    await reply(s, t1.sid, k, "RESUMEN");
  } finally { s.done(); }
});

test("a compaction between two steps is answered next to the turn, which still gets its tool's result", async () => {
  const s = setup(V2);
  try {
    const t = await toolStep(s, "ses_sc32");
    const at = s.agent.log.length;
    // OpenCode compacts before the turn's next step, with the finished tool in the history.
    const p = await summarizedAside(s, run(s.model, compaction(t.hist, "ses_sc32")));
    assert.match(p.text, /read[\s\S]*CONTENIDO[\s\S]*MUST summarize/, "the result the transcript lacks goes along");
    assert.doesNotMatch(p.text, /lee x|[Aa]nother model/);
    // OpenCode refused that summary and asks again; the user has written meanwhile.
    const p2 = await summarizedAside(s, run(s.model, compaction([...t.hist, user("ahora y")], "ses_sc32")));
    assert.match(p2.text, /CONTENIDO[\s\S]*ahora y[\s\S]*MUST summarize/);
    await sleep(20);
    assert.deepEqual(touched(s, t.sid, at), [], "the waiting turn never noticed");
    // It gave up on compacting: the turn goes on where it was.
    const r2 = run(s.model, main(t.hist, "ses_sc32"));
    assert.match(JSON.stringify(await within(t.pending, 2000, "tool result")), /CONTENIDO/);
    assert.equal(textOf(await reply(s, t.sid, r2, "leído")), "leído");
  } finally { s.done(); }
});

test("OpenCode's checkpoint opens a new session when the conversation's was left whole", async () => {
  const s = setup(V2);
  try {
    const t = await toolStep(s, "ses_sc33");
    await summarizedAside(s, run(s.model, compaction(t.hist, "ses_sc33")));
    // The turn's next step: the checkpoint alone, which says what the tool returned.
    const r2 = run(s.model, main([SYS, user(CKPT)], "ses_sc33"));
    const ns = await within(s.agent.next("newSession"), 2000, "a session of its own for the checkpoint");
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, ns.sessionId);
    assert.match(p.text, /conversation-checkpoint[\s\S]*Resumen/);
    assert.doesNotMatch(p.text, /another model|conversation_history/);
    assert.ok(gone(s, t.sid), "kept, it would have OpenCode compact again at every step");
    assert.equal(textOf(await reply(s, ns.sessionId, r2, "sigo")), "sigo");
    assert.equal(getLink("ses_sc33").acpSessionId, ns.sessionId);
    const r3 = run(s.model, main([SYS, user(CKPT), asst("sigo"), user("dos")], "ses_sc33"));
    const p3 = await s.agent.next("prompt");
    assert.equal(p3.sessionId, ns.sessionId);
    assert.equal(p3.text, "dos");
    await reply(s, ns.sessionId, r3, "R3");
  } finally { s.done(); }
});

test("…also when the checkpoint leaves the last tool call in the history", async () => {
  const s = setup(V2);
  try {
    const t = await toolStep(s, "ses_sc45");
    const r1 = run(s.model, main(t.hist, "ses_sc45"));
    await t.pending;
    await summarizedAside(s, run(s.model, compaction(t.hist, "ses_sc45"))); // in the background of the turn
    await reply(s, t.sid, r1, "leído");
    const r2 = run(s.model, main([SYS, user(CKPT), ...t.hist.slice(2), asst("leído"), user("dos")], "ses_sc45"));
    const ns = await within(s.agent.next("newSession"), 2000, "a session of its own for the checkpoint");
    const p = await s.agent.next("prompt", (e) => /dos$/.test(e.text));
    assert.equal(p.sessionId, ns.sessionId);
    assert.match(p.text, /conversation-checkpoint[\s\S]*Resumen/);
    await reply(s, ns.sessionId, r2, "sigo");
    assert.equal(s.agent.log.some((e) => e.type === "resumeSession"), false, "nor is the whole session taken back from the registry");
  } finally { s.done(); }
});

test("…and does not wait for a /compact the session started on its own", async () => {
  const s = setup({ claudeCode: { historyMode: "v2", autoCompactPct: 50 } });
  try {
    const t = await toolStep(s, "ses_sc34");
    const r2 = run(s.model, main(t.hist, "ses_sc34"));
    await within(t.pending, 2000, "tool result");
    await summarizedAside(s, run(s.model, compaction(t.hist, "ses_sc34"))); // in the background of the turn
    await s.agent.usage(t.sid, 600, 1000);
    await reply(s, t.sid, r2, "leído");
    await s.agent.next("prompt", (e) => e.text === "/compact"); // still running when the user writes
    const r3 = run(s.model, main([SYS, user(CKPT), user("dos")], "ses_sc34"));
    const ns = await within(s.agent.next("newSession"), 2000, "a new session at once");
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, ns.sessionId);
    assert.match(p.text, /Resumen[\s\S]*dos$/);
    await reply(s, ns.sessionId, r3, "R3");
  } finally { s.done(); }
});

test("…and when the /compact that follows OpenCode's compaction fails or takes too long", async () => {
  for (const how of ["fails", "takes too long"]) {
    const session = `ses_sc35_${how.length}`;
    const s = setup({ claudeCode: { historyMode: "v2", compactWaitMs: 150 } });
    try {
      const t1 = await start(s, [SYS, user("uno")], session);
      await reply(s, t1.sid, t1.r, "R1");
      const k = run(s.model, compaction([SYS, user("uno"), asst("R1")], session));
      const pk = await s.agent.next("prompt");
      assert.equal(pk.sessionId, t1.sid, "idle: the live session answers");
      await reply(s, t1.sid, k, "RESUMEN");
      await s.agent.next("prompt", (e) => e.text === "/compact");
      if (how === "fails") { s.agent.failTurn(t1.sid, "Error during compaction"); await sleep(30); }
      const r2 = run(s.model, main([SYS, user(CKPT), user("dos")], session));
      const ns = await within(s.agent.next("newSession"), 2000, `a new session when it ${how}`);
      const p = await s.agent.next("prompt");
      assert.equal(p.sessionId, ns.sessionId);
      assert.match(p.text, /Resumen[\s\S]*dos$/);
      await reply(s, ns.sessionId, r2, "R2");
    } finally { s.done(); }
  }
});

test("another model's checkpoint reaches a session that had compacted before, by itself or with OpenCode", async () => {
  for (const how of ["by itself", "with OpenCode"]) {
    const session = `ses_sc36_${how.length}`;
    const s = setup({ claudeCode: { historyMode: "v2", autoCompactPct: 50 } });
    try {
      const t1 = await start(s, [SYS, user("uno")], session);
      if (how === "by itself") await s.agent.usage(t1.sid, 600, 1000);
      await reply(s, t1.sid, t1.r, "R1");
      if (how === "with OpenCode") {
        const k = run(s.model, compaction([SYS, user("uno"), asst("R1")], session));
        await s.agent.next("prompt", (e) => /MUST summarize/.test(e.text));
        await reply(s, t1.sid, k, "RESUMEN");
      }
      await s.agent.next("prompt", (e) => e.text === "/compact");
      s.agent.endTurn(t1.sid);
      await sleep(20);
      // The user went on with another model, whose session OpenCode compacted, and comes back.
      const r2 = run(s.model, main([SYS, user(CKPT), user("dos")], session));
      const p = await s.agent.next("prompt");
      assert.equal(p.sessionId, t1.sid);
      assert.match(p.text, /Resumen[\s\S]*dos$/, `compacted ${how}, the session knows nothing of what that summary tells`);
      await reply(s, t1.sid, r2, "R2");
    } finally { s.done(); }
  }
});

test("the messages OpenCode keeps out of the summary reach the session that wrote it", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc40");
    await reply(s, t1.sid, t1.r, "R1");
    // The user writes "dos" and OpenCode compacts first: its request leaves "dos" out, the checkpoint has it.
    const k = run(s.model, compaction([SYS, user("uno"), asst("R1")], "ses_sc40"));
    await s.agent.next("prompt", (e) => /MUST summarize/.test(e.text));
    await reply(s, t1.sid, k, "RESUMEN");
    await s.agent.next("prompt", (e) => e.text === "/compact");
    s.agent.endTurn(t1.sid);
    await sleep(20);
    // The user interrupts there and writes again.
    const r2 = run(s.model, main([SYS, user(checkpoint("RESUMEN", "[Assistant]: R1\n\n[User]: dos")), user("tres")], "ses_sc40"));
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, t1.sid);
    assert.match(p.text, /\[User\]: dos[\s\S]*tres$/);
    await reply(s, t1.sid, r2, "R2");
  } finally { s.done(); }
});

test("a checkpoint that leaves the agent's last tool call in the history tells its session nothing new", async () => {
  const s = setup(V2);
  try {
    const t = await toolStep(s, "ses_sc44");
    const r1 = run(s.model, main(t.hist, "ses_sc44"));
    await t.pending;
    await reply(s, t.sid, r1, "leído");
    const r2 = run(s.model, main([SYS, user(CKPT), ...t.hist.slice(2), asst("leído"), user("dos")], "ses_sc44"));
    const p = await s.agent.next("prompt", (e) => /dos$/.test(e.text));
    assert.equal(p.sessionId, t.sid);
    assert.equal(p.text, "dos", "it holds all that the checkpoint sums up");
    await reply(s, p.sessionId, r2, "R2");
  } finally { s.done(); }
});

test("a compaction OpenCode gave up on doesn't count against the next one", async () => {
  const s = setup(V2);
  try {
    const t = await toolStep(s, "ses_sc38");
    await summarizedAside(s, run(s.model, compaction(t.hist, "ses_sc38")));
    const r2 = run(s.model, main(t.hist, "ses_sc38")); // on with the old history
    await within(t.pending, 2000, "tool result");
    await reply(s, t.sid, r2, "leído");
    const k = run(s.model, compaction([...t.hist, asst("leído")], "ses_sc38"));
    assert.equal((await s.agent.next("prompt", (e) => /MUST summarize/.test(e.text))).sessionId, t.sid, "idle: the live session answers");
    await reply(s, t.sid, k, "RESUMEN");
    await s.agent.next("prompt", (e) => e.text === "/compact"); // still running when the user writes
    const r3 = run(s.model, main([SYS, user(checkpoint("RESUMEN")), user("dos")], "ses_sc38"));
    assert.equal(await s.agent.none("newSession", 150), null, "it is compacting too: worth the wait");
    s.agent.endTurn(t.sid);
    const p = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p.sessionId, t.sid);
    await reply(s, t.sid, r3, "R3");
  } finally { s.done(); }
});

test("a compaction that fails doesn't compact the session after a later turn", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc39");
    await reply(s, t1.sid, t1.r, "R1");
    const hist = [SYS, user("uno"), asst("R1")];
    const k = run(s.model, compaction(hist, "ses_sc39"));
    await s.agent.next("prompt", (e) => /MUST summarize/.test(e.text));
    s.agent.failTurn(t1.sid, "overloaded");
    assert.ok((await within(k.done, 2000, "the failed compaction")).some((p) => p.type === "error"));
    const r2 = run(s.model, main([...hist, user("dos")], "ses_sc39"));
    const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    await reply(s, p2.sessionId, r2, "R2");
    assert.equal(await s.agent.none("prompt", 150), null, "OpenCode compacted nothing");
  } finally { s.done(); }
});

test("a compaction with no live session leaves the registered one as it was", async () => {
  const s1 = setup(V2);
  const t1 = await start(s1, [SYS, user("uno")], "ses_sc25");
  await reply(s1, t1.sid, t1.r, "R1");
  s1.done();
  const before = getLink("ses_sc25");
  const s = setup(V2); // OpenCode restarted
  try {
    const hist = [SYS, user("uno"), asst("R1")];
    const k = run(s.model, opts([...hist, user(SUMMARY_REQ)], { session: "ses_sc25", extra: { ...link("ses_sc25"), requestKind: "compaction" } }));
    const fork = await s.agent.next("forked");
    assert.equal(fork.from, t1.sid);
    const p = await s.agent.next("prompt");
    assert.equal(p.text, SUMMARY_REQ);
    await reply(s, p.sessionId, k, "RESUMEN");
    await sleep(20);
    assert.deepEqual(getLink("ses_sc25"), before);
    assert.equal(s.model["sessions"].size, 0);

    const r2 = run(s.model, main([...hist, user("dos")], "ses_sc25"));
    assert.equal((await s.agent.next("resumeSession")).sessionId, t1.sid, "the turn resumes the conversation's own session");
    const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.doesNotMatch(p2.text, /MUST summarize/);
    await reply(s, p2.sessionId, r2, "R2");
  } finally { s.done(); }
});

test("a compaction of the conversation reduced to one text gets a session of its own", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc26");
    await reply(s, t1.sid, t1.r, "R1");
    const at = s.agent.log.length;
    // What OpenCode sends when the history doesn't fit: no tools, the exchanges as plain text.
    const text = "[1 older exchange omitted]\n\n[User]: uno\n[Assistant]: R1";
    const k = run(s.model, opts([SYS, user(text), user(SUMMARY_REQ)], { session: "ses_sc26", tools: [], extra: { ...link("ses_sc26"), requestKind: "compaction" } }));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, ns.sessionId);
    assert.match(p.text, /\[Assistant\]: R1[\s\S]*MUST summarize/);
    assert.equal(textOf(await reply(s, ns.sessionId, k, "RESUMEN")), "RESUMEN");
    await sleep(20);
    assert.ok(gone(s, ns.sessionId));
    assert.deepEqual(touched(s, t1.sid, at), []);
  } finally { s.done(); }
});

test("a call without tools from a caller that doesn't say what it is gets a session of its own", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc22");
    await reply(s, t1.sid, t1.r, "R1");
    const at = s.agent.log.length;
    const hist = [user("uno"), asst("R1")];
    const x = run(s.model, opts([sys("You write titles."), ...hist, user("Generate a title")], { session: "ses_sc22", tools: [], extra: link("ses_sc22") }));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, ns.sessionId);
    assert.match(p.text, /uno[\s\S]*R1[\s\S]*Generate a title$/);
    assert.equal(textOf(await reply(s, ns.sessionId, x, "Título")), "Título");
    await sleep(20);
    assert.ok(gone(s, ns.sessionId));
    assert.deepEqual(touched(s, t1.sid, at), []);
    assert.equal(s.agent.log.some((e) => e.type === "resumeSession" || e.type === "forked"), false);

    const r2 = run(s.model, main([SYS, ...hist, user("dos")], "ses_sc22"));
    const p2 = await s.agent.next("prompt");
    assert.equal(p2.sessionId, t1.sid);
    assert.equal(p2.text, "dos");
    await reply(s, t1.sid, r2, "R2");
  } finally { s.done(); }
});

test("a turn of an agent without tools is a turn like any other: same session, no tools", async () => {
  const s = setup(V2);
  try {
    const t1 = await start(s, [SYS, user("uno")], "ses_sc23");
    await reply(s, t1.sid, t1.r, "R1");
    const r2 = run(s.model, main([SYS, user("uno"), asst("R1"), user("dos")], "ses_sc23", { tools: [] }));
    const p2 = await s.agent.next("prompt");
    assert.equal(p2.sessionId, t1.sid);
    assert.equal(p2.text, "dos");
    assert.deepEqual((await s.agent.listTools(t1.sid)).tools, []);
    await reply(s, t1.sid, r2, "R2");
  } finally { s.done(); }
});
