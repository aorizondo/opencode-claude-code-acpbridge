// A tool that ends when nobody is left to take its result back to the agent: OpenCode reloaded its plugins (another
// instance of the provider answers from then on), the agent process died, or the wait ran out after two hours.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, callsOf, textOf, sleep } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");
const { liveOrchestrators } = await import("../dist/provider/model.js");

const SYS = sys("You are the build agent.");
const NOTE = "<plan>\n1. leer x\n</plan>";
const GO_ON = /continue from where you left off/i;
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);
const instance = (agent) => setup({ claudeCode: { historyMode: "v2" }, agent });

/** What the plugin adds to every request, from the registry. */
function link(session) {
  const l = getLink(session);
  return l ? {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeIdPrefixes: l.idPrefixes, resumeCwd: l.cwd,
    resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeSysHash: l.sysHash, resumeCheckpoints: l.checkpoints,
  } : {};
}
const main = (hist, session, extra = {}) => opts(hist, { session, extra: { ...link(session), requestKind: "primary", ...extra } });

/** A step of the agent's turn: it calls `read` on each path, and OpenCode runs them. Resolves to the calls OpenCode
 *  got, and `pending`: what comes back to the agent for each. */
async function step(s, sid, r, ...paths) {
  const pending = paths.map((path) => s.agent.callTool(sid, "read", { path }));
  for (const p of pending) p.catch(() => {});
  const calls = callsOf(await within(r.done, 2000, "tool step"));
  assert.equal(calls.length, paths.length, "one step with all the calls");
  return { pending, calls, asst: asst(...calls.map((c) => call(c.toolCallId, "read", JSON.parse(c.input)))) };
}
/** A conversation whose first turn waits for `read` on each of `paths`. */
async function waiting(s, session, ...paths) {
  const hist = [SYS, user("haz el trabajo")];
  const r = run(s.model, main(hist, session));
  const { sessionId: sid } = await s.agent.next("newSession");
  await s.agent.next("prompt");
  return { sid, hist, ...(await step(s, sid, r, ...paths)) };
}
/** The request answered by an instance that has no session: the prompt its agent gets for the one it reopens. */
async function reopened(s, hist, session, sid, extra) {
  const r = run(s.model, main(hist, session, extra));
  const rs = await within(s.agent.next("resumeSession"), 2500, "the session reopened");
  assert.equal(rs.sessionId, sid, "the same Claude Code session");
  const p = await s.agent.next("prompt");
  await s.agent.chunk(sid, "sigo");
  s.agent.endTurn(sid);
  assert.equal(textOf(await within(r.done, 2000, "the turn of the reopened session")), "sigo");
  return p;
}
/** Two instances with an agent process each, `b` the one OpenCode uses from the reload on. */
async function pair(fn, agent) {
  const a = instance(agent), b = instance(agent);
  try { await fn(a, b); } finally { a.done(); b.done(); }
}

test("what a tool returned after a reload reaches the agent", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl1", "x");
  const p = await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417")], "ses_rl1", w.sid);
  assert.match(p.text, /<tool_call name="mcp__host__read">\{"path":"x"\}<\/tool_call>\s*<tool_result name="mcp__host__read">código 4417<\/tool_result>/);
  assert.doesNotMatch(p.text, /haz el trabajo|other_model_turn/, "nothing it already had, and its own call");
}));

test("…before what the user or a plugin wrote meanwhile", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl2", "x");
  const p = await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417"), user("date prisa"), user(NOTE)], "ses_rl2", w.sid);
  assert.match(p.text, /código 4417[\s\S]*date prisa[\s\S]*leer x/);
}));

test("…whole, images included", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl3", "x");
  const long = "z".repeat(30_000);
  const p = await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", [{ type: "text", text: long }, { type: "media", data: "aW1n", mediaType: "image/png" }], "content")], "ses_rl3", w.sid);
  assert.ok(p.text.includes(long), "not cut as another model's results are");
  assert.deepEqual(p.blocks.find((x) => x.type === "image"), { type: "image", data: "aW1n", mimeType: "image/png" });
}));

test("only the last step's results: the agent made it with those of the steps before", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl4", "x");
  const early = link("ses_rl4"); // a registry that lags behind: it only knows of the first prompt
  const h2 = [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "PRIMERO")];
  const s2 = await step(a, w.sid, run(a.model, main(h2, "ses_rl4")), "y", "z");
  const h3 = [...h2, s2.asst, result(s2.calls[0].toolCallId, "read", "SEGUNDO"), result(s2.calls[1].toolCallId, "read", "no existe z", "error-text")];
  const p = await reopened(b, h3, "ses_rl4", w.sid, early);
  assert.match(p.text, /SEGUNDO[\s\S]*no existe z/);
  assert.doesNotMatch(p.text, /PRIMERO/);
}));

test("…once, when the session can't be reopened and everything is replayed", async () => {
  const a = instance(), b = instance({ resumeFails: true });
  try {
    const w = await waiting(a, "ses_rl15", "x");
    const r = run(b.model, main([...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417"), user("sigue")], "ses_rl15"));
    const { sessionId } = await b.agent.next("newSession");
    const p = await b.agent.next("prompt");
    assert.equal(p.text.split("código 4417").length - 1, 1);
    b.agent.endTurn(sessionId);
    await within(r.done, 2000, "the replayed turn");
  } finally { a.done(); b.done(); }
});

test("…also when another model went on from there", async () => {
  const other = [asst(call("call_gpt_1", "read", { path: "y" })), result("call_gpt_1", "read", "código 5528")];
  const meanwhile = { ses_rl16: [...other, asst("hecho por otro")], ses_rl17: [user("espera"), asst("dicho por otro")] };
  for (const [session, turns] of Object.entries(meanwhile)) await pair(async (a, b) => {
    const w = await waiting(a, session, "x");
    const p = await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417"), ...turns, user("sigue")], session, w.sid);
    const [, own, rest] = p.text.match(/<latest_tool_calls>([\s\S]*)<\/latest_tool_calls>([\s\S]*)/) ?? [];
    assert.match(own, /código 4417/);
    assert.doesNotMatch(own, /5528/, "the other model's calls are not its own");
    assert.match(rest, /<other_model_turn>[\s\S]*por otro[\s\S]*sigue$/);
  });
});

test("…also in a conversation opened many times before", () => pair(async (a, b) => {
  const hist = [SYS, user("uno"), asst("hola"), user("haz el trabajo")];
  const prefixes = Array.from({ length: 8 }, (_, i) => `acp_0${i}_`);
  const r = run(a.model, main(hist, "ses_rl18", { resumeId: "many", resumeLen: 2, resumeIdPrefixes: prefixes }));
  await a.agent.next("resumeSession");
  await a.agent.next("prompt");
  const w = await step(a, "many", r, "x");
  const p = await reopened(b, [...hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417")], "ses_rl18", "many");
  assert.match(p.text, /<latest_tool_calls>[\s\S]*código 4417/);
}));

test("a tool that was cancelled, declined or dismissed says so: the session only knows it was interrupted", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl5", "x");
  const cancelled = JSON.stringify({ error: { type: "aborted", message: "Interaction cancelled because the location shut down" }, content: [] });
  const p = await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", cancelled)], "ses_rl5", w.sid);
  assert.match(p.text, /<latest_tool_calls>[\s\S]*the location shut down[\s\S]*continue from where you left off/i);
}));

test("a question answered the next morning: the turn that waited is gone, the answer is not", async () => {
  const s = instance();
  try {
    const w = await waiting(s, "ses_rl13", "x");
    s.model.sessions.get("ses_rl13").lastActive = 0;
    s.model.sweepIdle();
    assert.equal(s.model.sessions.size, 0, "given up");
    const p = await reopened(s, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "la opción B")], "ses_rl13", w.sid);
    assert.match(p.text, /la opción B[\s\S]*continue from where you left off/i);
  } finally { s.done(); }
});

test("/btw about a tool that ended after the reload: the fork gets its result", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl6", "x");
  const r = run(b.model, main([...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417"), user("¿qué código era?")], "ses_rl6", { requestKind: "generate" }));
  const f = await b.agent.next("forked");
  assert.equal(f.from, w.sid);
  const p = await b.agent.next("prompt");
  assert.match(p.text, /código 4417[\s\S]*¿qué código era\?/);
  await b.agent.chunk(f.sessionId, "4417");
  b.agent.endTurn(f.sessionId);
  assert.equal(textOf(await within(r.done, 2000, "side answer")), "4417");
  assert.deepEqual(a.agent.log.filter((e) => e.type === "cancel"), [], "a side question takes no session from anybody");
}));

test("the instance a reload left behind lets go of the session before the new one opens it", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl7", "x");
  const hist = [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417")];
  const r = run(b.model, main(hist, "ses_rl7"));
  await within(b.agent.next("resumeSession"), 2500, "the session reopened");
  assert.deepEqual(a.agent.log.filter((e) => e.type === "cancel" || e.type === "ext").map((e) => e.method ?? e.type).slice(0, 1), ["cancel"], "the turn that waited is stopped");
  assert.ok(a.agent.log.some((e) => e.type === "ext" && e.method === "session/close" && e.params.sessionId === w.sid), "and its session closed");
  assert.ok(!a.agent.sessions.has(w.sid), "for good: the new one waited until it was");
  assert.equal((await within(w.pending[0], 500, "the old call answered")).isError, true);
  assert.equal(a.model.sessions.size, 0, "nothing left to give up hours later, writing over what came after");
  await b.agent.next("prompt");
  await b.agent.chunk(w.sid, "sigo");
  b.agent.endTurn(w.sid);
  await within(r.done, 2000, "the turn goes on in the new instance");
}, { closeDelayMs: 200 }));

test("a session at rest goes along too, back and forth: it is open in one instance at a time", () => pair(async (a, b) => {
  const hist = [SYS, user("uno")];
  const r = run(a.model, main(hist, "ses_rl8"));
  const { sessionId } = await a.agent.next("newSession");
  await a.agent.next("prompt");
  await a.agent.chunk(sessionId, "hola");
  a.agent.endTurn(sessionId);
  await within(r.done, 2000, "first turn");
  hist.push(asst("hola"), user("dos"));
  await reopened(b, hist, "ses_rl8", sessionId);
  assert.equal(a.model.sessions.size, 0);
  // The user undoes the change that brought `b`: the first instance knows nothing of what went on in it.
  hist.push(asst("sigo"), user("tres"));
  const p = await reopened(a, hist, "ses_rl8", sessionId);
  assert.equal(p.text.trim(), "tres");
  assert.equal(b.model.sessions.size, 0);
}));

test("a wait the conversation has already left behind is left alone", () => pair(async (a, b) => {
  // What an older version did: it went on with the session, the turn still waiting here. Stopped now, its
  // interruption would come after everything said since.
  const w = await waiting(a, "ses_rl9", "x");
  const since = [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417"), asst("listo")];
  const went = { resumeLen: since.length - 1, resumeSentHash: undefined, resumeSentEnd: undefined };
  const p = await reopened(b, [...since, user("dos")], "ses_rl9", w.sid, went);
  assert.equal(p.text.trim(), "dos");
  assert.deepEqual(a.agent.log.filter((e) => e.type === "cancel" || (e.type === "ext" && e.method === "session/close")), []);
}));

test("a request the other instance is still answering ends there with an error, not in silence", () => pair(async (a, b) => {
  // Two providers serve one conversation: OpenCode compacts it with one, and the user's next turn comes to the other.
  const hist = [SYS, user("uno")];
  const r = run(a.model, main(hist, "ses_rl14"));
  const { sessionId } = await a.agent.next("newSession");
  await a.agent.next("prompt");
  await a.agent.chunk(sessionId, "hola");
  a.agent.endTurn(sessionId);
  await within(r.done, 2000, "first turn");
  hist.push(asst("hola"));
  const c = run(a.model, main([...hist, user("Create a new summary of the conversation.")], "ses_rl14", { requestKind: "compaction" }));
  await a.agent.next("prompt");
  await reopened(b, [...hist, user("dos")], "ses_rl14", sessionId);
  const parts = await within(c.done, 2000, "the summary under way");
  assert.ok(parts.some((x) => x.type === "error"), "OpenCode knows it was cut short");
}));

test("an older version left behind: it has no say, only what it always had", () => pair(async (a, b) => {
  const w = await waiting(a, "ses_rl10", "x");
  const t = a.model.sessions.get("ses_rl10");
  liveOrchestrators().delete(a.model);
  const did = [];
  const old = { byAcpSession: new Map([[w.sid, t]]), abortTurn: () => { did.push("abort"); }, endTurn: () => { did.push("end"); } }; // 0.20: `endTurn` may return nothing
  const older = {}; // nothing we know
  liveOrchestrators().add(old).add(older);
  try {
    await reopened(b, [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417")], "ses_rl10", w.sid);
    assert.deepEqual(did, ["abort", "end"]);
  } finally { liveOrchestrators().delete(old); liveOrchestrators().delete(older); }
}));

test("the same request again in the middle of the work: the agent goes on, the question is not asked twice", async () => {
  const s = instance();
  try {
    const w = await waiting(s, "ses_rl11", "x");
    const hist = [...w.hist, w.asst, result(w.calls[0].toolCallId, "read", "código 4417")];
    const again = async (h, model = s.model, agent = s.agent) => {
      const r = run(model, main(h, "ses_rl11"));
      const p = await agent.next("prompt");
      return { r, p };
    };
    const r2 = run(s.model, main(hist, "ses_rl11"));
    await w.pending[0];
    s.agent.failTurn(w.sid, "API Error: 529 Overloaded");
    await within(r2.done, 2000, "the failed turn");
    s.agent.sessions.get(w.sid).staleIdle = false;
    const live = await again(hist);
    assert.match(live.p.text, GO_ON);
    assert.doesNotMatch(live.p.text, /haz el trabajo/);
    s.agent.failTurn(w.sid, "API Error: 529 Overloaded");
    await within(live.r.done, 2000, "failed again");
    s.agent.sessions.get(w.sid).staleIdle = false;
    // With a plugin's note at the end: it goes again, but it is no question to answer by itself.
    const noted = await again([...hist, user(NOTE)]);
    s.agent.failTurn(w.sid, "API Error: 529 Overloaded");
    await within(noted.r.done, 2000, "failed with the note");
    s.agent.sessions.get(w.sid).staleIdle = false;
    const twice = await again([...hist, user(NOTE)]);
    assert.match(twice.p.text, /leer x[\s\S]*continue from where you left off/i);
    s.agent.endTurn(w.sid);
    await within(twice.r.done, 2000, "last turn");
    await sleep(20);
    const b = instance();
    try {
      const p = await reopened(b, [...hist, user(NOTE)], "ses_rl11", w.sid);
      assert.match(p.text, /leer x[\s\S]*continue from where you left off/i);
      assert.doesNotMatch(p.text, /haz el trabajo/);
    } finally { b.done(); }
  } finally { s.done(); }
});
