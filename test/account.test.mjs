// The Claude account changes under a conversation (`/login`, an account switcher). The API ties Claude's thinking to the
// account that produced it, so the new one can't read it: its readable summaries go along, once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, call, result, callsOf, textOf } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");

const SYS = sys("You are the build agent.");
const A = "org-a", B = "org-b", C = "org-c";
const NOTES = /<your_earlier_thinking>[\s\S]*<\/your_earlier_thinking>/;
/** What Claude Code says inside the answer when it drops the thinking (claude-agent-acp's text and label). */
const WARNING = "\n\n> **Warning:** Claude can't use thinking from another organization\n> Claude's earlier thinking was written while you were signed in to another organization, so Claude can't use it now.\n\n";
const notice = (agent, sid, text = WARNING, _meta = { claudeCode: { kind: "informational", level: "warning" } }) =>
  agent.toolUpdate(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text }, _meta });
const reasoningOf = (parts) => parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("");

// ---- entries as Claude Code writes them
const line = (o) => JSON.stringify(o) + "\n";
const org = (id) => line({ type: "attachment", uuid: `o-${id}`, attachment: { type: "credential_org", organizationUuid: id } });
const asked = (text) => line({ type: "user", uuid: `u-${text}`, message: { role: "user", content: [{ type: "text", text }] } });
/** A prompt of the bridge, stored whole. */
const prompted = (p) => line({ type: "user", uuid: `u-${p.text.length}`, message: { role: "user", content: p.blocks } });
const thought = (thinking, model = "claude-opus-5-6", extra = {}) =>
  line({ type: "assistant", uuid: `a-${thinking}`, message: { role: "assistant", model, content: [{ type: "thinking", thinking, signature: "sig" }] }, ...extra });

/** A provider with a config directory of its own, signed in to A. */
function account(claudeCode = {}, agent) {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-"));
  const dir = join(configDir, "projects", realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  let n = 0;
  const signIn = (id) => writeFileSync(join(configDir, ".claude.json"), JSON.stringify({ numStartups: ++n, projects: { "/x": {} }, oauthAccount: { accountUuid: "acc", displayName: "Ana {dev", flags: {}, organizationUuid: id } }, null, 2));
  signIn(A);
  const open = () => setup({ claudeCode: { configDir, historyMode: "v2", ...claudeCode }, agent });
  return { ...open(), open, signIn, file: (sid) => join(dir, `${sid}.jsonl`) };
}
/** One turn; `write`: what Claude Code adds to its transcript meanwhile, if it depends on the prompt a function of it.
 *  Resolves to the prompt the agent got. */
async function turn(s, hist, session, { answer = "ok", write = "", before, extra = {} } = {}) {
  const r = run(s.model, opts(hist, { session, extra: { requestKind: "primary", ...extra } }));
  const p = await s.agent.next("prompt");
  await before?.(p.sessionId);
  if (write) appendFileSync(s.file(p.sessionId), typeof write === "function" ? write(p) : write);
  await s.agent.chunk(p.sessionId, answer);
  s.agent.endTurn(p.sessionId);
  return { p, sid: p.sessionId, parts: await r.done };
}
/** A conversation whose first turn ran on account A, thinking `thoughts`. */
async function started(s, session, ...thoughts) {
  const hist = [SYS, user("uno")];
  const { sid } = await turn(s, hist, session, { write: asked("uno") + org(A) + (thoughts.length ? thoughts : ["plan de A"]).map((t) => thought(t)).join("") });
  return { sid, hist: [...hist, asst("ok"), user("dos")] };
}
const resumeOf = (session) => { const l = getLink(session); return {
  resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeIdPrefixes: l.idPrefixes, resumeCwd: l.cwd,
  resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeCheckpoints: l.checkpoints,
}; };

// ---------------------------------------------------------------- what the user reads

test("Claude Code's warning about the other account's thinking is not part of the answer", async () => {
  const s = account();
  try {
    const { parts } = await turn(s, [SYS, user("uno")], "ses_ac1", { answer: "790", before: (sid) => notice(s.agent, sid) });
    assert.equal(textOf(parts), "790");
    assert.match(reasoningOf(parts), /account/i, "the user is still told, next to the answer");
    assert.doesNotMatch(reasoningOf(parts), /summaries/i, "and nothing that didn't happen");
    const open = parts.filter((p) => /^(text|reasoning)-(start|end)$/.test(p.type)).map((p) => p.type);
    assert.deepEqual(open, ["reasoning-start", "reasoning-end", "text-start", "text-end"], "in a block of its own");
  } finally { s.done(); }
});

test("…while Claude quoting it, and any other notice, stay where they were", async () => {
  const s = account();
  try {
    const quoted = await turn(s, [SYS, user("uno")], "ses_ac2", { answer: "eso dijo", before: (sid) => notice(s.agent, sid, WARNING, {}) });
    assert.equal(textOf(quoted.parts), `${WARNING}eso dijo`);
    const other = "\n\n> **Note:** something else\n\n";
    const { parts } = await turn(s, [SYS, user("uno"), asst(`${WARNING}eso dijo`), user("dos")], "ses_ac2", { answer: "sí", before: (sid) => notice(s.agent, sid, other) });
    assert.equal(textOf(parts), `${other}sí`);
  } finally { s.done(); }
});

// ---------------------------------------------------------------- what Claude reads

test("the first prompt after the change carries the summaries of the other account's thinking, once", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac3", "el fallo está en el parser", "queda probar con acentos");
    s.signIn(B);
    const second = await turn(s, hist, "ses_ac3", { before: (id) => notice(s.agent, id), write: (p) => prompted(p) + org(B) + thought("plan de B") });
    assert.equal(second.sid, sid, "the same session");
    assert.match(second.p.text, /<your_earlier_thinking>[\s\S]*el fallo está en el parser\s+queda probar con acentos\s+<\/your_earlier_thinking>\s*dos$/, "oldest first, before what the user says");
    assert.match(reasoningOf(second.parts), /summaries/i, "and the user is told so");
    const third = await turn(s, [...hist, asst("ok"), user("tres")], "ses_ac3");
    assert.equal(third.p.text.trim(), "tres");
  } finally { s.done(); }
});

test("nothing goes along while the account is the same", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac4");
    s.signIn(A); // the file changes all the time
    assert.equal((await turn(s, hist, "ses_ac4")).p.text.trim(), "dos");
  } finally { s.done(); }
});

test("…nor when any account can read what the model thought", async () => {
  const s = account();
  try {
    const hist = [SYS, user("uno")];
    const models = ["claude-opus-5-5", "claude-opus-5", "claude-opus-4-8", "claude-sonnet-5", "claude-haiku-4-5-20251001", "claude-fable-5-1"];
    await turn(s, hist, "ses_ac5", { write: org(A) + models.map((m) => thought(`de ${m}`, m)).join("") });
    s.signIn(B);
    assert.equal((await turn(s, [...hist, asst("ok"), user("dos")], "ses_ac5")).p.text.trim(), "dos");
  } finally { s.done(); }
});

test("a change while a tool runs: they go with its result", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac6", "leer x y comparar");
    const r = run(s.model, opts(hist, { session: "ses_ac6" }));
    assert.equal((await s.agent.next("prompt")).text.trim(), "dos");
    const pending = s.agent.callTool(sid, "read", { path: "x" });
    const [c] = callsOf(await r.done);
    s.signIn(B);
    const r2 = run(s.model, opts([...hist, asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", "código 4417")], { session: "ses_ac6" }));
    assert.match(JSON.stringify(await pending), /código 4417/);
    const p = await s.agent.next("prompt");
    assert.match(p.text, /^<your_earlier_thinking>[\s\S]*leer x y comparar[\s\S]*<\/your_earlier_thinking>$/);
    // Claude Code's warning can come a step later: they went along all the same
    const more = s.agent.callTool(sid, "read", { path: "y" });
    const [c2] = callsOf(await r2.done);
    const r3 = run(s.model, opts([...hist, asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", "código 4417"),
      asst(call(c2.toolCallId, "read", { path: "y" })), result(c2.toolCallId, "read", "nada")], { session: "ses_ac6" }));
    await more;
    notice(s.agent, sid);
    await s.agent.chunk(sid, "sigo");
    s.agent.endTurn(sid);
    const parts = await r3.done;
    assert.equal(textOf(parts), "sigo");
    assert.match(reasoningOf(parts), /summaries/i);
  } finally { s.done(); }
});

test("a session opened again under the other account", async () => {
  const s = account();
  const { sid, hist } = await started(s, "ses_ac7", "lo pensado antes de cerrar");
  s.done();
  s.signIn(B);
  const again = { ...s, ...s.open() };
  try {
    const { p } = await turn(again, hist, "ses_ac7", { extra: resumeOf("ses_ac7") });
    assert.equal(p.sessionId, sid);
    assert.match(p.text, /lo pensado antes de cerrar[\s\S]*<\/your_earlier_thinking>\s*dos$/);
  } finally { again.done(); }
});

test("…and one the other account already went on with stays as it is", async () => {
  const s = account();
  const { sid, hist } = await started(s, "ses_ac8", "lo de A");
  s.done();
  appendFileSync(s.file(sid), org(B) + thought("lo de B")); // e.g. in a terminal
  s.signIn(B);
  const again = { ...s, ...s.open() };
  try {
    assert.equal((await turn(again, hist, "ses_ac8", { extra: resumeOf("ses_ac8") })).p.text.trim(), "dos");
  } finally { again.done(); }
});

test("back and forth between accounts: only what the one signed in can't read and hasn't been given", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac9", "de A, uno");
    s.signIn(B);
    const two = await turn(s, hist, "ses_ac9");
    // what Claude Code keeps of it: the prompt with the summaries, then the account's mark
    appendFileSync(s.file(two.sid), prompted(two.p) + org(B) + thought("de B, dos")
      + line({ type: "user", uuid: "u-t", message: { role: "user", content: [] }, toolUseResult: { content: [{ type: "thinking" }] } }));
    s.signIn(A);
    const h3 = [...hist, asst("ok"), user("tres")];
    const three = await turn(s, h3, "ses_ac9");
    assert.match(three.p.text, /de B, dos/);
    assert.doesNotMatch(three.p.text, /de A, uno/, "A reads its own again");
    appendFileSync(s.file(three.sid), line({ type: "attachment", uuid: "q-3", attachment: { type: "queued_command", prompt: three.p.blocks } }) + org(A) + thought("de A, tres"));
    s.signIn(C);
    const h4 = [...h3, asst("ok"), user("cuatro")];
    const four = await turn(s, h4, "ses_ac9");
    assert.match(four.p.text, /de A, tres/);
    assert.doesNotMatch(four.p.text, /de B, dos|de A, uno/, "handed over before: Claude has those as text");
    appendFileSync(s.file(four.sid), prompted(four.p) + org(C) + thought("de C, cuatro"));
    s.signIn(B);
    const five = await turn(s, [...h4, asst("ok"), user("cinco")], "ses_ac9");
    assert.match(five.p.text, /de C, cuatro/);
    assert.doesNotMatch(five.p.text, /de A, tres/);
  } finally { s.done(); }
});

test("a change Claude Code took in on its own, before the bridge could tell", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac19", "de A, sin contar");
    s.signIn(B);
    appendFileSync(s.file(sid), org(B) + thought("de B, ya sin lo de A"));
    const { p } = await turn(s, hist, "ses_ac19");
    assert.match(p.text, /de A, sin contar/);
    assert.doesNotMatch(p.text, /de B, ya sin lo de A/);
  } finally { s.done(); }
});

test("…or a request later than the bridge: what it thought in between follows once it says so", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac21", "de A, antes", 'de A: "y"\nfin');
    s.signIn(B);
    // for Claude Code this turn was still A's: its mark, and the warning, come with the next prompt
    const two = await turn(s, hist, "ses_ac21", { write: (p) => prompted(p) + thought("justo después") });
    assert.match(two.p.text, /de A/);
    const h3 = [...hist, asst("ok"), user("tres")];
    const three = await turn(s, h3, "ses_ac21", { before: (id) => notice(s.agent, id), write: asked("tres") + org(B) + thought("ya de B") });
    assert.equal(three.p.text.trim(), "tres");
    const h4 = [...h3, asst("ok"), user("cuatro")];
    const four = await turn(s, h4, "ses_ac21", { write: prompted });
    assert.match(four.p.text, /:\n\njusto después\n<\/your_earlier_thinking>\s*cuatro$/, "only that");
    assert.equal((await turn(s, [...h4, asst("ok"), user("cinco")], "ses_ac21")).p.text.trim(), "cinco");
  } finally { s.done(); }
});

test("…and what it thought before the summaries got to it", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac20", "de A");
    // folded into the running turn one step after the change
    appendFileSync(s.file(sid), org(B) + thought("de B, sin las notas")
      + line({ type: "attachment", uuid: "q", attachment: { type: "queued_command", prompt: [{ type: "text", text: "<your_earlier_thinking>\nAdded automatically: …\n\nde A\n</your_earlier_thinking>" }] } })
      + thought("de B, con ellas"));
    s.signIn(C);
    const { p } = await turn(s, hist, "ses_ac20");
    assert.match(p.text, /:\n\nde B, sin las notas\s+de B, con ellas\s+<\/your_earlier_thinking>/, "without A's, which it has as text");
  } finally { s.done(); }
});

test("only what Claude still had: not from before a compaction, nor a subagent's", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac10", "antes de compactar");
    appendFileSync(s.file(sid), line({ type: "system", subtype: "compact_boundary", uuid: "cb" }) + asked("resumen") + org(A)
      + thought("después de compactar") + thought("de un subagente", "claude-opus-5-6", { isSidechain: true })
      // Claude Code also keeps copies of what it sent, which are not entries of the conversation
      + line({ type: "api-request-blob", hash: "h", message: { role: "assistant", content: [{ type: "thinking", thinking: "copia" }] } }));
    s.signIn(B);
    const { p } = await turn(s, hist, "ses_ac10");
    assert.match(p.text, /después de compactar/);
    assert.doesNotMatch(p.text, /antes de compactar|subagente|copia/);
  } finally { s.done(); }
});

test("a revert to before the change starts from an account that can't read the rest", async () => {
  const s = account({}, { agentInfo: { name: "claude-agent-acp", version: "0.120.1" } });
  try {
    const hist = [SYS, user("uno")];
    const one = await turn(s, hist, "ses_ac11", { write: asked("uno") + org(A) + thought("de la primera") });
    const h2 = [...hist, asst("ok"), user("dos")];
    await turn(s, h2, "ses_ac11", { write: asked("dos") + thought("de la segunda") });
    s.signIn(B);
    const h3 = [...h2, asst("ok"), user("tres")];
    await turn(s, h3, "ses_ac11", { write: asked("tres") + org(B) + thought("ya con B") });
    // the fork is cut before "dos"; claude-agent-acp writes its transcript at once
    const r = run(s.model, opts([...hist, asst("ok"), user("otra cosa")], { session: "ses_ac11" }));
    const fork = await s.agent.next("forkSession");
    assert.notEqual(fork.sessionId, one.sid);
    writeFileSync(s.file(fork.sessionId), asked("uno") + org(A) + thought("de la primera"));
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    s.agent.endTurn(p.sessionId);
    await r.done;
    assert.match(p.text, /de la primera[\s\S]*otra cosa$/);
    assert.doesNotMatch(p.text, /segunda|ya con B/);
  } finally { s.done(); }
});

test("a side question neither gets them nor uses them up", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac12", "para la conversación");
    s.signIn(B);
    const r = run(s.model, opts([...hist.slice(0, -1), user("¿qué hora es?")], { session: "ses_ac12", extra: { requestKind: "generate" } }));
    const fork = await s.agent.next("forkSession");
    writeFileSync(s.file(fork.sessionId), asked("uno") + org(A) + thought("para la conversación"));
    const side = await s.agent.next("prompt");
    assert.equal(side.sessionId, fork.sessionId);
    assert.doesNotMatch(side.text, NOTES);
    s.agent.endTurn(side.sessionId);
    await r.done;
    assert.match((await turn(s, hist, "ses_ac12")).p.text, /para la conversación/);
  } finally { s.done(); }
});

test("OpenCode's compaction summarizes them too", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac13", "la decisión tomada");
    s.signIn(B);
    const { p } = await turn(s, [...hist.slice(0, -1), user("Summarize the conversation")], "ses_ac13", { extra: { requestKind: "compaction" } });
    assert.match(p.text, /la decisión tomada[\s\S]*Summarize the conversation$/);
  } finally { s.done(); }
});

test("carryReasoning: how much of it, the latest first; false turns it off", async () => {
  const long = Array.from({ length: 30 }, (_, i) => `idea ${i} ${"x".repeat(10_000)}`);
  const carried = async (carryReasoning, session) => {
    const s = account(carryReasoning === undefined ? {} : { carryReasoning });
    try {
      const { hist } = await started(s, session, ...long);
      s.signIn(B);
      return (await turn(s, hist, session)).p.text;
    } finally { s.done(); }
  };
  const byDefault = await carried(undefined, "ses_ac14");
  assert.match(byDefault, /idea 29 /);
  assert.match(byDefault, /latest/, "Claude is told that it is not all");
  assert.doesNotMatch(byDefault, /idea 0 /);
  assert.ok(byDefault.length > 180_000 && byDefault.length < 205_000, `${byDefault.length}`);
  const few = await carried(25_000, "ses_ac15");
  assert.deepEqual(few.match(/idea \d+/g), ["idea 28", "idea 29"]);
  assert.match(await carried(100, "ses_ac16"), /idea 29/, "always at least the last one");
  assert.equal((await carried(false, "ses_ac17")).trim(), "dos");
});

test("an account that can't be told changes nothing", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac18");
    writeFileSync(join(s.file("x"), "..", "..", "..", ".claude.json"), "{ half a fi");
    assert.equal((await turn(s, hist, "ses_ac18")).p.text.trim(), "dos");
    s.signIn(B);
    assert.match((await turn(s, [...hist, asst("ok"), user("tres")], "ses_ac18")).p.text, /plan de A/, "read again once it is whole");
  } finally { s.done(); }
});

test("with an agent that takes nothing while a tool runs, they ride on its result, also once", async () => {
  const s = account({}, { promptQueueing: false });
  try {
    const { sid, hist } = await started(s, "ses_ac22", "de A, contado");
    const step = async (h, path) => {
      const r = run(s.model, opts(h, { session: "ses_ac22" }));
      await s.agent.next("prompt");
      const pending = s.agent.callTool(sid, "read", { path });
      const [c] = callsOf(await r.done);
      return { h: [...h, asst(call(c.toolCallId, "read", { path })), result(c.toolCallId, "read", "leído")], pending };
    };
    const finish = async (h) => {
      const r = run(s.model, opts(h, { session: "ses_ac22" }));
      await s.agent.chunk(sid, "ok");
      s.agent.endTurn(sid);
      await r.done;
    };
    const two = await step(hist, "x");
    s.signIn(B);
    await Promise.all([finish(two.h), two.pending]);
    const content = (await two.pending).content;
    assert.match(content.at(-1).text, /de A, contado/);
    appendFileSync(s.file(sid), line({ type: "user", uuid: "u-r", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content }] } }) + org(B) + thought("de B, nuevo"));
    const three = await step([...two.h, asst("ok"), user("tres")], "y");
    s.signIn(C);
    await Promise.all([finish(three.h), three.pending]);
    const note = (await three.pending).content.at(-1).text;
    assert.match(note, /de B, nuevo/);
    assert.doesNotMatch(note, /de A, contado/, "handed over before");
  } finally { s.done(); }
});

test("a thought is only taken for handed over when it was, whatever the messages say", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac23", "el plan completo", "Hecho.");
    s.signIn(B);
    const two = await turn(s, hist, "ses_ac23");
    // what went along was only the latest that fitted; the user's message has the words of another
    const blocks = [{ type: "text", text: "<your_earlier_thinking>\nAdded automatically: …\n\notra cosa\n</your_earlier_thinking>" }, { type: "text", text: "¿Está Hecho. o no?" }];
    appendFileSync(s.file(sid), prompted({ ...two.p, blocks }) + org(B)
      + thought('la etiqueta "<your_earlier_thinking>\nAdded automatically: así empieza') + thought("lo de B"));
    s.signIn(C);
    const { p } = await turn(s, [...hist, asst("ok"), user("tres")], "ses_ac23");
    assert.match(p.text, /el plan completo\s+Hecho\.\s+la etiqueta [\s\S]*así empieza\s+lo de B/);
  } finally { s.done(); }
});

test("a compaction leaves the last messages as they were: their thinking goes along", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac24", "resumido", "conservado, uno", "conservado, dos");
    const uuids = ["not-written", "a-conservado, uno", "a-conservado, dos"]; // Claude Code can list one it never wrote
    appendFileSync(s.file(sid), line({ type: "system", subtype: "compact_boundary", uuid: "cb", compactMetadata: {
      trigger: "auto", preservedSegment: { headUuid: uuids[0], anchorUuid: "x", tailUuid: uuids[2] }, preservedMessages: { anchorUuid: "x", uuids, allUuids: uuids } } })
      + asked("resumen") + thought("después"));
    s.signIn(B);
    const { p } = await turn(s, hist, "ses_ac24");
    assert.match(p.text, /:\n\nconservado, uno\s+conservado, dos\s+después\s+<\/your_earlier_thinking>/);
  } finally { s.done(); }
});

test("…so the bridge doesn't compact before Claude has got them", async () => {
  const s = account({ autoCompactPct: 50 });
  try {
    const { sid, hist } = await started(s, "ses_ac25", "el plan");
    // the account changes while the turn that fills the context runs
    await turn(s, hist, "ses_ac25", { before: async (id) => { s.signIn(B); await s.agent.usage(id, 600, 1000); } });
    assert.equal(await s.agent.none("prompt", 100), null, "no /compact yet");
    const three = await turn(s, [...hist, asst("ok"), user("tres")], "ses_ac25", { write: (p) => prompted(p) + org(B), before: (id) => s.agent.usage(id, 650, 1000) });
    assert.match(three.p.text, /el plan[\s\S]*tres$/);
    const c = await s.agent.next("prompt");
    assert.deepEqual([c.sessionId, c.text], [sid, "/compact"]);
    s.agent.endTurn(sid);
  } finally { s.done(); }
});

test("a turn cancelled before Claude Code took them in: they go with the next one", async () => {
  const s = account();
  try {
    const { hist } = await started(s, "ses_ac26", "lo pensado");
    s.signIn(B);
    const reader = (await s.model.doStream(opts(hist, { session: "ses_ac26" }))).stream.getReader();
    assert.match((await s.agent.next("prompt")).text, /lo pensado/);
    await reader.cancel();
    assert.match((await turn(s, [...hist, user("tres")], "ses_ac26")).p.text, /lo pensado/);
  } finally { s.done(); }
});

test("OpenCode's compaction gets them also while a tool runs, when a copy of the session writes it", async () => {
  const s = account();
  try {
    const { sid, hist } = await started(s, "ses_ac27", "lo averiguado");
    const r = run(s.model, opts(hist, { session: "ses_ac27" }));
    await s.agent.next("prompt");
    s.agent.callTool(sid, "read", { path: "x" }).catch(() => {});
    const [c] = callsOf(await r.done);
    s.signIn(B);
    const compaction = run(s.model, opts([...hist, asst(call(c.toolCallId, "read", { path: "x" })), result(c.toolCallId, "read", "código"), user("Summarize the conversation")],
      { session: "ses_ac27", extra: { requestKind: "compaction" } }));
    const fork = await s.agent.next("forkSession");
    writeFileSync(s.file(fork.sessionId), asked("uno") + org(A) + thought("lo averiguado") + org(B)); // Claude Code had noticed
    const p = await s.agent.next("prompt");
    assert.equal(p.sessionId, fork.sessionId);
    assert.match(p.text, /lo averiguado[\s\S]*Summarize the conversation$/);
    s.agent.endTurn(p.sessionId);
    await compaction.done;
  } finally { s.done(); }
});
