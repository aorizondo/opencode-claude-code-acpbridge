// Reverts and unstable history: regression tests for why "drop + new session + full replay"
// kept happening instead of smartRevert (see CHANGELOG).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, call, result, callsOf, decisions } from "./helpers.mjs";

const { msgKey, userText, firstUserText, anchorsOf, sharedExtent, sentEnd, seenDespiteEdits, forkUsesCursor } = await import("../dist/provider/history.js")
  .then(async (h) => ({ ...h, forkUsesCursor: (await import("../dist/provider/model.js")).forkUsesCursor }));
const { getLink } = await import("../dist/plugin/sessions.js");

const SYS = sys("You are the build agent.\n<env>\n  Working directory: /proj\n</env>");
const PAYLOAD_A = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdEfGhIjKlMnOp";
const PAYLOAD_B = "ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210-_ZyXwVuTsRqPoNmLk";

async function first(agent, model, prompt, o) {
  const r = run(model, opts(prompt, o));
  const ns = await agent.next("newSession");
  const p = await agent.next("prompt", (e) => e.sessionId === ns.sessionId);
  return { r, sid: ns.sessionId, p };
}
async function reply(agent, sid, r, text) {
  await agent.chunk(sid, text);
  agent.endTurn(sid, { stopReason: "end_turn" });
  return r.done;
}
/** Where Claude Code writes the transcripts of the sessions of `cwd`: by the folder's real path. */
function transcriptDir(cwd = process.cwd()) {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-"));
  const dir = join(configDir, "projects", realpathSync(cwd).replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  return { configDir, dir };
}
const line = (o) => JSON.stringify(o) + "\n";

// ---------------------------------------------------------------- unstable keys

test("keys: a redaction marker re-encrypted every request is the same message", () => {
  const a = user(`mi apikey es [SECRET:jwt:${PAYLOAD_A}] ok`);
  const b = user(`mi apikey es [SECRET:jwt:${PAYLOAD_B}] ok`);
  assert.equal(msgKey(a), msgKey(b));
  assert.equal(userText(a), userText(b));
  assert.equal(firstUserText([a]), firstUserText([b]));
  assert.deepEqual(anchorsOf([a]), anchorsOf([b]));
  // a different pattern, or a different surrounding text, is still a different message
  assert.notEqual(msgKey(a), msgKey(user(`mi apikey es [SECRET:otro:${PAYLOAD_A}] ok`)));
  assert.notEqual(msgKey(a), msgKey(user(`mi apikey es [SECRET:jwt:${PAYLOAD_A}] ko`)));
  // and plain text with brackets is untouched
  assert.notEqual(msgKey(user("[SECRET:x]")), msgKey(user("[SECRET:y]")));
});

test("v2: an old user message whose secret marker changes every turn never forces a drop", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const t1 = await first(agent, model, [SYS, user(`apikey [SECRET:jwt:${PAYLOAD_A}]`)], { session: "ses_mk" });
    await reply(agent, t1.sid, t1.r, "R1");
    const r2 = run(model, opts([SYS, user(`apikey [SECRET:jwt:${PAYLOAD_B}]`), asst("R1"), user("dos")], { session: "ses_mk" }));
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    assert.doesNotMatch(p2.text, /apikey/, "the old message is not replayed");
    await reply(agent, t1.sid, r2, "R2");
    const d = await decisions("ses_mk");
    assert.deepEqual(d.map((x) => x.decision), ["new", "reuse"]);
    assert.equal(agent.log.filter((e) => e.type === "newSession").length, 1);
  } finally { done(); }
});

// ---------------------------------------------------------------- fork cut

test("forkUsesCursor: by agent version unless configured", () => {
  assert.equal(forkUsesCursor(undefined, "0.112.0"), true);
  assert.equal(forkUsesCursor("auto", "0.109.0"), true);
  assert.equal(forkUsesCursor(undefined, "0.108.2"), false);
  assert.equal(forkUsesCursor(undefined, "0.101.0"), false);
  assert.equal(forkUsesCursor(undefined, undefined), false);
  assert.equal(forkUsesCursor("cursor", "0.50.0"), true);
  assert.equal(forkUsesCursor("resumeSessionAt", "0.112.0"), false);
});

test("sharedExtent: a revert shares the whole incoming history, a rewritten turn up to it", () => {
  const sent = anchorsOf([user("uno"), asst("R1"), user("dos"), asst("R2")]).map((a) => a.key);
  assert.equal(sharedExtent(sent, [user("uno"), asst("R1")]), 2);
  assert.equal(sharedExtent(sent, [user("uno"), asst("R1"), user("tres")]), 2);
  assert.equal(sharedExtent(sent, [user("otro")]), 0);
});

/** Two turns on a v2 session whose transcript is written the way Claude Code does. */
async function twoTurns(agentInfo, session, cwd) {
  const { configDir, dir } = transcriptDir(cwd);
  const s = setup({ agent: { agentInfo }, claudeCode: { configDir, historyMode: "v2" }, cwd });
  const t1 = await first(s.agent, s.model, [SYS, user("uno")], { session });
  await reply(s.agent, t1.sid, t1.r, "R1");
  const file = join(dir, `${t1.sid}.jsonl`);
  writeFileSync(file, line({ type: "user", uuid: "u-0", message: { role: "user", content: [{ type: "text", text: "uno" }] } })
    + line({ type: "assistant", uuid: "a-1" }));
  const r2 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos")], { session }));
  await s.agent.next("prompt", (e) => /dos/.test(e.text));
  // what Claude Code wrote for turn 2 (tool results and sidechains in between are not prompts)
  appendFileSync(file, line({ type: "attachment", uuid: "att-1" })
    + line({ type: "user", uuid: "u-1", message: { role: "user", content: [{ type: "text", text: "dos" }] } })
    + line({ type: "assistant", uuid: "a-2" })
    + line({ type: "user", uuid: "tr-1", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x" }] } }));
  await reply(s.agent, t1.sid, r2, "R2");
  return { ...s, sid: t1.sid, configDir, file };
}

test("smartRevert (agent ≥ 0.109): forks by cursor before the reverted prompt, in v2, nothing replayed", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_cur");
  try {
    const r3 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("tres")], { session: "ses_cur" }));
    const fk = await s.agent.next("forked");
    const fs = s.agent.log.find((e) => e.type === "forkSession");
    const raw = s.agent.log.find((e) => e.type === "forkRaw").params;
    assert.equal(raw.sessionId, s.sid);
    assert.equal(raw.cursorId, "before:u-1", "the first prompt after the checkpoint, not the tool result");
    assert.equal(fs.meta.claudeCode.options.resumeSessionAt, undefined, "a source uuid does not exist in a fork with fresh uuids");
    const p3 = await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.equal(p3.text.trim(), "tres");
    assert.equal(s.agent.log.filter((e) => e.type === "newSession").length, 1);
    await reply(s.agent, fk.sessionId, r3, "R3");
    const d = await decisions("ses_cur");
    assert.ok(d.some((x) => x.decision === "smart-revert" && x.at === 2));
  } finally { s.done(); }
});

test("smartRevert in a folder reached through a link: its transcript is the real folder's", async () => {
  const top = mkdtempSync(join(tmpdir(), "acp-link-"));
  mkdirSync(join(top, "real"));
  symlinkSync(join(top, "real"), join(top, "link"));
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_link", join(top, "link"));
  try {
    const r3 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("tres")], { session: "ses_link" }));
    const p3 = await s.agent.next("prompt", (e) => /tres/.test(e.text));
    assert.equal(p3.text.trim(), "tres", "a fork: nothing is replayed");
    await reply(s.agent, p3.sessionId, r3, "R3");
  } finally { s.done(); }
});

test("smartRevert (older agent): still cuts with resumeSessionAt", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.101.0" }, "ses_old");
  try {
    const r3 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("tres")], { session: "ses_old" }));
    await s.agent.next("forked");
    const fs = s.agent.log.find((e) => e.type === "forkSession");
    assert.equal(fs.meta.claudeCode.options.resumeSessionAt, "a-1");
    assert.equal(s.agent.log.find((e) => e.type === "forkRaw").params.cursorId, undefined);
    const p3 = await s.agent.next("prompt", (e) => /tres/.test(e.text));
    await reply(s.agent, p3.sessionId, r3, "R3");
  } finally { s.done(); }
});

test("smartRevert: a pure revert (history shorter) rewinds to the turn that was dropped", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_pure");
  try {
    const r3 = run(s.model, opts([SYS, user("uno"), asst("R1")], { session: "ses_pure" }));
    const fk = await s.agent.next("forked");
    assert.equal(s.agent.log.find((e) => e.type === "forkRaw").params.cursorId, "before:u-1");
    assert.equal(s.agent.log.filter((e) => e.type === "newSession").length, 1);
    // nothing new to say: the turn still has to close
    await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    await reply(s.agent, fk.sessionId, r3, "ok");
  } finally { s.done(); }
});

// ---------------------------------------------------------------- across processes

test("registry: links carry the history proof and the rewind points", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_reg");
  try {
    const link = getLink("ses_reg");
    assert.match(link.sentHash, /^\d+:/);
    assert.deepEqual(link.checkpoints.map((c) => ({ at: c.at, uuid: c.uuid, sid: c.sid })), [{ at: 2, uuid: "a-1", sid: s.sid }]);
    assert.ok(link.checkpoints[0].h);
  } finally { s.done(); }
});

/** Provider options the plugin builds from the registry on a fresh process. */
function fromLink(ocSession) {
  const l = getLink(ocSession);
  return {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeIdPrefixes: l.idPrefixes, resumeCwd: l.cwd,
    resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeCheckpoints: l.checkpoints,
  };
}

test("after a restart: a revert forks the registered session at the verified rewind point", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_rs");
  const extra = fromLink("ses_rs");
  s.done(); // the process (and its live sessions) is gone; the registry and the transcript remain
  const n = setup({ agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } }, claudeCode: { configDir: s.configDir, historyMode: "v2" } });
  try {
    const r = run(n.model, opts([SYS, user("uno"), asst("R1"), user("tres")], { session: "ses_rs", extra }));
    const fk = await n.agent.next("forked");
    const raw = n.agent.log.find((e) => e.type === "forkRaw").params;
    assert.equal(raw.sessionId, s.sid);
    assert.equal(raw.cursorId, "before:u-1");
    const p = await n.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.match(p.text, /tres$/);
    assert.doesNotMatch(p.text, /uno|R1|dos/, "only the new message (plus the session context), no replay");
    assert.equal(n.agent.log.filter((e) => e.type === "newSession").length, 0);
    await reply(n.agent, fk.sessionId, r, "R3");
    const d = (await decisions("ses_rs")).filter((x) => x.decision === "smart-revert");
    assert.equal(d.at(-1).source, "registry");
    // the registry now follows the fork
    assert.equal(getLink("ses_rs").acpSessionId, fk.sessionId);
  } finally { n.done(); }
});

test("after a restart: an unrewound history still resumes without replay", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_rr");
  const extra = fromLink("ses_rr");
  s.done();
  const n = setup({ agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } }, claudeCode: { configDir: s.configDir, historyMode: "v2" } });
  try {
    const r = run(n.model, opts([SYS, user("uno"), asst("R1"), user("dos"), asst("R2"), user("tres")], { session: "ses_rr", extra }));
    const rs = await n.agent.next("resumeSession");
    assert.equal(rs.sessionId, s.sid);
    const p = await n.agent.next("prompt", (e) => e.sessionId === s.sid);
    assert.match(p.text, /tres/);
    assert.doesNotMatch(p.text, /uno|dos/);
    await reply(n.agent, s.sid, r, "R3");
    assert.equal(n.agent.log.filter((e) => e.type === "forkSession" || e.type === "newSession").length, 0);
  } finally { n.done(); }
});

test("after a restart: a rewound history with no verifiable rewind point starts a new session", async () => {
  const s = await twoTurns({ name: "claude-agent-acp", version: "0.112.0" }, "ses_rn");
  const extra = { ...fromLink("ses_rn"), resumeCheckpoints: [] };
  s.done();
  const n = setup({ agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } }, claudeCode: { configDir: s.configDir, historyMode: "v2" } });
  try {
    const r = run(n.model, opts([SYS, user("uno"), asst("R1"), user("tres")], { session: "ses_rn", extra }));
    const ns = await n.agent.next("newSession");
    const p = await n.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /uno/);
    await reply(n.agent, ns.sessionId, r, "R3");
  } finally { n.done(); }
});

// ---------------------------------------------------------------- what other plugins do to the requests

/** What a plugin adds at the end of a request without storing it (opencode-apex: the plan, on every
 *  step). The next request has another copy at its own end, and none here. */
const note = (v) => user(`[plan v${v}] step ${v} in progress`);

/** A turn whose agent ran a tool: OpenCode sends the result, whatever `extras` holds, and gets the
 *  answer. Returns the history as OpenCode has it stored: with no `extras` that is a plugin's. */
async function toolTurn(s, session, hist, extras, stored = []) {
  const t = await first(s.agent, s.model, [SYS, ...hist], { session });
  s.agent.callTool(t.sid, "bash", { command: "make" }).catch(() => {});
  const [c] = callsOf(await t.r.done);
  const loop = [...hist, asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")];
  const r = run(s.model, opts([SYS, ...loop, ...extras], { session }));
  for (const _ of extras.slice(0, 1)) await s.agent.next("prompt", (e) => e.sessionId === t.sid && e.text !== t.p.text);
  await reply(s.agent, t.sid, r, "hecho");
  return { sid: t.sid, loop, hist: [...loop, ...stored, asst("hecho")] };
}
const opened = (agent) => agent.log.filter((e) => ["newSession", "forkSession", "resumeSession"].includes(e.type)).map((e) => e.type);

for (const historyMode of ["v2", "shadow"]) {
  test(`${historyMode}: a plugin's note that is gone from the history is no revert`, async () => {
    const ses = `ses_note_${historyMode}`;
    const { agent, model, done } = setup({ claudeCode: { historyMode } });
    try {
      const t1 = await first(agent, model, [SYS, user("uno"), note(1)], { session: ses });
      await reply(agent, t1.sid, t1.r, "R1");
      const r2 = run(model, opts([SYS, user("uno"), asst("R1"), user("dos"), note(2)], { session: ses }));
      const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
      assert.equal(p2.sessionId, t1.sid);
      assert.doesNotMatch(p2.text, /uno|R1|plan v1/, "only what is new");
      assert.match(p2.text, /plan v2/);
      await reply(agent, t1.sid, r2, "R2");
      assert.deepEqual(opened(agent), ["newSession"]);
      assert.deepEqual((await decisions(ses)).map((x) => x.decision), ["new", "reuse"]);
    } finally { done(); }
  });
}

test("a plugin's note sent with a tool's result is no revert in the next turn", async () => {
  const s = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const { sid, hist } = await toolTurn(s, "ses_note_tool", [user("uno")], [note(1)]);
    const r2 = run(s.model, opts([SYS, ...hist, user("dos"), note(2)], { session: "ses_note_tool" }));
    const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p2.sessionId, sid);
    assert.doesNotMatch(p2.text, /uno|hecho|make|plan v1/, "only what is new");
    await reply(s.agent, sid, r2, "R2");
    assert.deepEqual(opened(s.agent), ["newSession"]);
  } finally { s.done(); }
});

test("a message steered in next to a plugin's note is still known", async () => {
  const s = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const steer = user("usa la rama dev");
    const { sid, hist } = await toolTurn(s, "ses_note_steer", [user("uno")], [steer, note(1)], [steer]);
    const r2 = run(s.model, opts([SYS, ...hist, user("dos"), note(2)], { session: "ses_note_steer" }));
    const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p2.sessionId, sid);
    assert.doesNotMatch(p2.text, /rama dev|hecho|plan v1/);
    await reply(s.agent, sid, r2, "R2");
    assert.deepEqual(opened(s.agent), ["newSession"]);
  } finally { s.done(); }
});

test("after a restart: a plugin's note that is gone from the history is no revert", async () => {
  const s = setup({ claudeCode: { historyMode: "v2" } });
  const { sid, hist } = await toolTurn(s, "ses_note_reg", [user("uno")], [note(1)]);
  const extra = fromLink("ses_note_reg");
  s.done();
  const n = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const r = run(n.model, opts([SYS, ...hist, user("dos"), note(2)], { session: "ses_note_reg", extra }));
    const p = await n.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p.sessionId, sid);
    assert.doesNotMatch(p.text, /uno|hecho|make|plan v1/, "only what is new");
    await reply(n.agent, sid, r, "R2");
    assert.deepEqual(opened(n.agent), ["resumeSession"]);
  } finally { n.done(); }
});

test("a message that was steered in and then undone is a revert, with or without a note next to it", async () => {
  for (const [i, extras] of [[user("usa la rama dev")], [user("usa la rama dev"), note(1)]].entries()) {
    const ses = `ses_undone_${i}`;
    const s = setup({ claudeCode: { historyMode: "v2" } });
    const { sid, loop } = await toolTurn(s, ses, [user("uno")], extras, extras.slice(0, 1));
    const extra = fromLink(ses);
    const undone = [SYS, ...loop, user("usa main"), note(2)];
    const r2 = run(s.model, opts(undone, { session: ses }));
    const p2 = await s.agent.next("prompt", (e) => /usa main/.test(e.text));
    assert.notEqual(p2.sessionId, sid, "the session that was told the undone message is not used again");
    await reply(s.agent, p2.sessionId, r2, "R2");
    s.done();
    const n = setup({ claudeCode: { historyMode: "v2" } });
    try {
      const r = run(n.model, opts(undone, { session: ses, extra }));
      const p = await n.agent.next("prompt", (e) => /usa main/.test(e.text));
      assert.ok(!opened(n.agent).includes("resumeSession"), "nor resumed");
      await reply(n.agent, p.sessionId, r, "R2");
    } finally { n.done(); }
  }
});

test("the last message undone is a revert although a note followed it", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const t1 = await first(agent, model, [SYS, user("uno"), note(1)], { session: "ses_undone_last" });
    await reply(agent, t1.sid, t1.r, "R1");
    const r2 = run(model, opts([SYS, user("uno"), asst("R1"), user("dos"), note(2)], { session: "ses_undone_last" }));
    await agent.next("prompt", (e) => /dos/.test(e.text));
    await reply(agent, t1.sid, r2, "R2");
    const r3 = run(model, opts([SYS, user("uno"), asst("R1"), user("tres"), note(3)], { session: "ses_undone_last" }));
    const p3 = await agent.next("prompt", (e) => /tres/.test(e.text));
    assert.notEqual(p3.sessionId, t1.sid);
    await reply(agent, p3.sessionId, r3, "R3");
  } finally { done(); }
});

/** opencode-apex redacts a secret in the old messages too once it is saved (and shows it again for a while
 *  after a restart), and takes away the turns that only served one of its notes. */
const OLD = [user("uno"), asst("R0"), user("la clave es hunter2"), asst("vale"), user("dos")];
const EDITS = {
  rewritten: (hist) => hist.map((m) => (/hunter2/.test(JSON.stringify(m)) ? user("la clave es [SECRET:clave]") : m)),
  hidden: (hist) => hist.filter((m) => !/hunter2|vale/.test(JSON.stringify(m))),
  "that opened the conversation, rewritten": (hist) => [user("[SECRET:nombre]"), ...hist.slice(1)],
  "that opened the conversation, hidden": (hist) => hist.slice(2),
};

for (const [edit, change] of Object.entries(EDITS)) {
  for (const historyMode of ["v2", "shadow"]) {
    test(`${historyMode}: an old message ${edit} by a plugin is no revert while the agent's last tool call is there`, async () => {
      const ses = `ses_old_${edit}_${historyMode}`;
      const s = setup({ claudeCode: { historyMode } });
      try {
        const { sid, hist } = await toolTurn(s, ses, OLD, []);
        const r2 = run(s.model, opts([SYS, ...change(hist), user("tres")], { session: ses }));
        const p2 = await s.agent.next("prompt", (e) => /tres/.test(e.text));
        assert.equal(p2.sessionId, sid);
        assert.equal(p2.text.trim(), "tres", "only what is new");
        await reply(s.agent, sid, r2, "R3");
        assert.deepEqual(opened(s.agent), ["newSession"]);
      } finally { s.done(); }
    });
  }

  test(`after a restart: an old message ${edit} by a plugin is no revert either`, async () => {
    const ses = `ses_old_${edit}_reg`;
    const s = setup({ claudeCode: { historyMode: "v2" } });
    const { sid, hist } = await toolTurn(s, ses, OLD, []);
    const extra = fromLink(ses);
    s.done();
    const n = setup({ claudeCode: { historyMode: "v2" } });
    try {
      const r = run(n.model, opts([SYS, ...change(hist), user("tres")], { session: ses, extra }));
      const p = await n.agent.next("prompt", (e) => /tres/.test(e.text));
      assert.equal(p.sessionId, sid);
      assert.doesNotMatch(p.text, /uno|R0|clave|vale|dos|hecho|make/, "only what is new");
      await reply(n.agent, sid, r, "R3");
      assert.deepEqual(opened(n.agent), ["resumeSession"]);
    } finally { n.done(); }
  });
}

test("after a plugin changed the message that opened the conversation, undoing still forks the session", async () => {
  const ses = "ses_opening_undo";
  const { configDir, dir } = transcriptDir();
  const s = setup({ claudeCode: { historyMode: "v2", configDir }, agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } } });
  try {
    const { sid, hist } = await toolTurn(s, ses, OLD, []);
    const file = join(dir, `${sid}.jsonl`);
    let known = EDITS["that opened the conversation, rewritten"](hist);
    for (const text of ["tres", "cuatro"]) {
      appendFileSync(file, line({ type: "assistant", uuid: `before-${text}` }));
      const r = run(s.model, opts([SYS, ...known, user(text)], { session: ses }));
      await s.agent.next("prompt", (e) => e.sessionId === sid && e.text.trim() === text);
      appendFileSync(file, line({ type: "user", uuid: `u-${text}`, message: { role: "user", content: [{ type: "text", text }] } }));
      await reply(s.agent, sid, r, `R-${text}`);
      known = [...known, user(text), asst(`R-${text}`)];
    }
    const r = run(s.model, opts([SYS, ...known.slice(0, -2), user("otra")], { session: ses }));
    const p = await s.agent.next("prompt", (e) => /otra/.test(e.text));
    assert.equal(p.text.trim(), "otra", "nothing is sent again");
    assert.deepEqual(opened(s.agent), ["newSession", "forkSession"]);
    await reply(s.agent, p.sessionId, r, "R5");
  } finally { s.done(); }
});

test("the checkpoint of a compaction, rewritten by a plugin, is no other compaction", async () => {
  const ses = "ses_ckpt_rewritten";
  const ckpt = (secret) => user(`<conversation-checkpoint>\n<summary>\nLa clave es ${secret}.\n</summary>\n</conversation-checkpoint>`);
  const s = setup({ claudeCode: { historyMode: "v2" } });
  const { sid, hist } = await toolTurn(s, ses, [ckpt("hunter2"), user("uno")], []);
  const next = [SYS, ckpt("[SECRET:clave]"), ...hist.slice(1), user("dos")];
  const extra = fromLink(ses);
  const r2 = run(s.model, opts(next, { session: ses }));
  const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
  assert.equal(p2.sessionId, sid);
  assert.equal(p2.text.trim(), "dos", "only what is new");
  await reply(s.agent, sid, r2, "R2");
  assert.deepEqual(opened(s.agent), ["newSession"]);
  s.done();
  const n = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const r = run(n.model, opts(next, { session: ses, extra }));
    const p = await n.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p.sessionId, sid);
    assert.doesNotMatch(p.text, /clave|uno|make|hecho/, "only what is new");
    await reply(n.agent, sid, r, "R2");
    assert.deepEqual(opened(n.agent), ["resumeSession"]);
  } finally { n.done(); }
});

test("the same request again, after a failure, sends the last messages again and nothing else", async () => {
  const ses = "ses_same_again";
  const again = [SYS, user("uno"), asst("R1"), user("dos"), note(1)];
  const s = setup({ claudeCode: { historyMode: "v2" } });
  const t1 = await first(s.agent, s.model, [SYS, user("uno")], { session: ses });
  await reply(s.agent, t1.sid, t1.r, "R1");
  const failed = run(s.model, opts(again, { session: ses }));
  await s.agent.next("prompt", (e) => /dos/.test(e.text));
  s.agent.failTurn(t1.sid, "API Error: Can't reach the API server");
  await failed.done.catch(() => {});
  const extra = fromLink(ses);
  const r2 = run(s.model, opts(again, { session: ses }));
  const p2 = await s.agent.next("prompt", (e) => /plan v1/.test(e.text));
  assert.match(p2.text, /dos[\s\S]*plan v1/, "what the user asked, not only the plugin's note");
  assert.doesNotMatch(p2.text, /uno|R1|left off/);
  await reply(s.agent, p2.sessionId, r2, "R2");
  s.done();
  const n = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const r = run(n.model, opts(again, { session: ses, extra }));
    const p = await n.agent.next("prompt", (e) => /plan v1/.test(e.text));
    assert.equal(p.sessionId, t1.sid);
    assert.match(p.text, /dos[\s\S]*plan v1/);
    assert.doesNotMatch(p.text, /uno|R1|left off/, "the registered session has the rest");
    await reply(n.agent, p.sessionId, r, "R2");
    assert.deepEqual(opened(n.agent), ["resumeSession"]);
  } finally { n.done(); }
  // An old registry entry says how long the history was, not what it held: this may be another message.
  const o = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const { resumeSentHash, resumeSentEnd, ...unproven } = extra;
    const r = run(o.model, opts(again, { session: ses, extra: unproven }));
    const p = await o.agent.next("prompt", (e) => /plan v1/.test(e.text));
    await reply(o.agent, p.sessionId, r, "R2");
    assert.deepEqual(opened(o.agent), ["newSession"]);
  } finally { o.done(); }
});

test("a turn stopped before the agent said anything is no revert: the plugin's note is further down now", async () => {
  const ses = "ses_note_stopped";
  const s = setup({ claudeCode: { historyMode: "v2" } });
  const t = await first(s.agent, s.model, [SYS, user("uno")], { session: ses });
  s.agent.callTool(t.sid, "bash", { command: "make" }).catch(() => {});
  const [c] = callsOf(await t.r.done);
  const loop = [user("uno"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")];
  const reader = (await s.model.doStream(opts([SYS, ...loop, note(1)], { session: ses }))).stream.getReader();
  await s.agent.next("prompt", (e) => /plan v1/.test(e.text));
  await reader.cancel();
  await s.agent.next("cancel");
  s.agent.endTurn(t.sid, { stopReason: "cancelled" });
  const extra = fromLink(ses);
  const next = [SYS, ...loop, user("dos"), note(1)];
  const r2 = run(s.model, opts(next, { session: ses }));
  const p2 = await s.agent.next("prompt", (e) => /dos/.test(e.text));
  assert.equal(p2.sessionId, t.sid);
  assert.doesNotMatch(p2.text, /uno|make/, "only what is new");
  await reply(s.agent, t.sid, r2, "R2");
  assert.deepEqual(opened(s.agent), ["newSession"]);
  s.done();
  const n = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const r = run(n.model, opts(next, { session: ses, extra }));
    const p = await n.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p.sessionId, t.sid);
    assert.doesNotMatch(p.text, /uno|make/, "only what is new");
    await reply(n.agent, t.sid, r, "R2");
    assert.deepEqual(opened(n.agent), ["resumeSession"]);
  } finally { n.done(); }
});

test("a message that turns up before the agent's last tool call still reaches it", async () => {
  const ses = "ses_inserted";
  const s = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const { hist } = await toolTurn(s, ses, OLD, []);
    const r2 = run(s.model, opts([SYS, ...hist.slice(0, 2), user("usa la rama dev"), ...hist.slice(2), user("tres")], { session: ses }));
    const p2 = await s.agent.next("prompt", (e) => /tres/.test(e.text));
    assert.match(p2.text, /rama dev/);
    await reply(s.agent, p2.sessionId, r2, "R3");
  } finally { s.done(); }
});

for (const restart of [false, true]) test(`after a plugin hid old messages${restart ? " and a restart" : ""}, undoing never rewinds to a point that lacks a turn`, async () => {
  const ses = `ses_shifted_${restart}`;
  const { configDir, dir } = transcriptDir();
  const open = () => setup({ claudeCode: { historyMode: "v2", configDir }, agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } } });
  let s = open();
  try {
    // OLD's hidden pair makes every later index two less than when its rewind point was taken.
    const { sid, hist } = await toolTurn(s, ses, OLD, []);
    const file = join(dir, `${sid}.jsonl`);
    let known = hist;
    const turn = async (text, prev = known) => {
      appendFileSync(file, line({ type: "assistant", uuid: `before-${text}` }));
      const r = run(s.model, opts([SYS, ...prev, user(text)], { session: ses, extra: fromLink(ses) }));
      const p = await s.agent.next("prompt", (e) => e.text.trimEnd().endsWith(text));
      appendFileSync(file, line({ type: "user", uuid: `u-${text}`, message: { role: "user", content: [{ type: "text", text }] } }));
      await reply(s.agent, p.sessionId, r, `R-${text}`);
      known = [...prev, user(text), asst(`R-${text}`)];
      return p;
    };
    await turn("tres");
    await turn("cuatro");
    if (restart) {
      s.done();
      s = open();
    }
    assert.equal((await turn("cinco", EDITS.hidden(known))).sessionId, sid, "hiding them is no revert");
    const undone = known.slice(0, known.findIndex((m) => /"cuatro"/.test(JSON.stringify(m))));
    const before = opened(s.agent).length;
    const p = await turn("otra", undone);
    assert.equal(opened(s.agent).length, before + 1, "undoing is");
    const { cursorId } = s.agent.log.filter((e) => e.type === "forkRaw").at(-1)?.params ?? {};
    const told = `${cursorId ?? ""} ${p.text}`;
    assert.ok(/before:u-cuatro/.test(told) || /tres/.test(p.text), `the fork holds "tres" or is told it (${told})`);
  } finally { s.done(); }
});

test("seenDespiteEdits: what proves that nothing was undone", () => {
  const X = [asst(call("acp_0123456789_1", "bash")), result("acp_0123456789_1", "bash", "ok")];
  const Y = [asst(call("acp_0123456789_2", "bash")), result("acp_0123456789_2", "bash", "ok")];
  const other = [asst(call("call_0", "bash")), result("call_0", "bash", "ok")];
  const seen = (sent, hist) => seenDespiteEdits(sentEnd(sent), hist);
  const [a, b, c, z] = ["a", "b", "c", "z"].map((t) => user(t));
  // the last tool call is there: what is before it is, whatever it says
  assert.equal(seen([a, asst("1"), b, ...X], [z, asst("1"), b, ...X, asst("2"), c]), 5);
  assert.equal(seen([a, asst("1"), b, ...X], [b, ...X, asst("2"), c]), 3);
  assert.equal(seen([a, asst("1"), b, ...X, c], [z, asst("1"), b, ...X, c, asst("2"), b]), 6);
  // a message further down than it was: a note after a tool's result, never what the agent was asked last
  assert.equal(seen([a, ...X, note(1)], [a, ...X, c, note(1)]), 3);
  assert.equal(seen([a, asst("1"), b], [a, asst("1"), c, b]), undefined);
  // it is not (undone with its turn), or something new came in before it
  assert.equal(seen([a, ...X, asst("1")], [z]), undefined);
  assert.equal(seen([a, ...X, asst("1"), b, ...Y], [a, ...X, asst("1"), c]), undefined);
  assert.equal(seen([a, ...X], [a, z, ...X, c]), undefined);
  // what came after it is compared
  assert.equal(seen([a, ...X, asst("1"), b, asst("2"), c], [z, ...X, asst("1"), b, asst("2"), c, asst("3"), a]), 7);
  assert.equal(seen([a, ...X, asst("1"), b, asst("2"), c], [a, ...X, asst("1"), z, asst("2"), c, asst("3"), a]), undefined);
  assert.equal(seen([a, ...X, asst("1"), b, ...other, c], [z, ...X, asst("1"), b, ...other, c, asst("3"), a]), 8);
  // another provider's ids may repeat: they prove nothing
  assert.equal(seen([a, ...other], [z, ...other, asst("1"), b]), undefined);
  // a new session: no tool call yet
  assert.equal(seen([a, note(1)], [a, asst("1"), b, note(2)]), 1);
  assert.equal(seen([a, note(1)], [b, asst("1"), c]), undefined);
  assert.equal(seen([a], [z, asst("1"), b]), undefined);
  assert.equal(seenDespiteEdits(undefined, [a]), undefined);
});

// ---------------------------------------------------------------- split replay

test("split replay: a big replay goes as a hidden context-only turn, so reverting its prompt forks", async () => {
  const { configDir, dir } = transcriptDir();
  const s = setup({ agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } }, claudeCode: { configDir, historyMode: "v2" } });
  try {
    const big = "x".repeat(30_000);
    const hist = [SYS, user(`uno ${big}`), asst("R1"), user("dos"), asst("R2")];
    const r = run(s.model, opts([...hist, user("tres")], { session: "ses_split" }));
    const ns = await s.agent.next("newSession");
    const p1 = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p1.text, /Reply with exactly: OK/);
    assert.match(p1.text, /dos/);
    assert.doesNotMatch(p1.text, /tres/, "the prompt is not part of the context-only turn");
    const file = join(dir, `${ns.sessionId}.jsonl`);
    writeFileSync(file, line({ type: "user", uuid: "u-replay", message: { role: "user", content: [{ type: "text", text: "history" }] } })
      + line({ type: "assistant", uuid: "a-ok" }));
    await s.agent.chunk(ns.sessionId, "OK");
    s.agent.endTurn(ns.sessionId, { stopReason: "end_turn" });
    const p2 = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId && /tres/.test(e.text));
    assert.doesNotMatch(p2.text, /dos|Reply with exactly/);
    appendFileSync(file, line({ type: "user", uuid: "u-tres", message: { role: "user", content: [{ type: "text", text: "tres" }] } })
      + line({ type: "assistant", uuid: "a-3" }));
    await s.agent.chunk(ns.sessionId, "R3");
    s.agent.endTurn(ns.sessionId, { stopReason: "end_turn" });
    const out = await r.done;
    assert.doesNotMatch(JSON.stringify(out), /"OK"/, "the context-only answer is hidden");
    const cps = getLink("ses_split").checkpoints;
    assert.deepEqual(cps.map((c) => ({ at: c.at, uuid: c.uuid })), [{ at: 4, uuid: "a-ok" }]);
    // the user reverts "tres" and writes something else: fork right before it, no replay
    const r2 = run(s.model, opts([...hist, user("cuatro")], { session: "ses_split" }));
    const fk = await s.agent.next("forked");
    assert.equal(s.agent.log.find((e) => e.type === "forkRaw").params.cursorId, "before:u-tres");
    const p3 = await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.equal(p3.text.trim(), "cuatro");
    assert.equal(s.agent.log.filter((e) => e.type === "newSession").length, 1);
    await reply(s.agent, fk.sessionId, r2, "R4");
    const d = await decisions("ses_split");
    assert.ok(d.some((x) => x.decision === "new" && x.split === 4));
    assert.ok(d.some((x) => x.decision === "smart-revert" && x.at === 4));
  } finally { s.done(); }
});

// ---------------------------------------------------------------- self compaction

test("selfCompact: a turn that ends past autoCompactPct gets a hidden /compact before the next one", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2", autoCompactPct: 30 } });
  try {
    const t1 = await first(agent, model, [SYS, user("uno")], { session: "ses_sc" });
    agent.usage(t1.sid, 40_000, 100_000); // 40 % > 30 % → compacts
    await reply(agent, t1.sid, t1.r, "R1");
    const c = await agent.next("prompt", (e) => e.sessionId === t1.sid && e.text.trim() === "/compact");
    assert.ok(c);
    await agent.chunk(t1.sid, "Compacted.");
    agent.usage(t1.sid, 5_000, 100_000);
    agent.endTurn(t1.sid, { stopReason: "end_turn" });
    const r2 = run(model, opts([SYS, user("uno"), asst("R1"), user("dos")], { session: "ses_sc" }));
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    await reply(agent, t1.sid, r2, "R2");
    assert.doesNotMatch(JSON.stringify(await r2.done), /Compacted/, "the /compact output is hidden");
    assert.equal(agent.log.filter((e) => e.type === "prompt" && e.text.trim() === "/compact").length, 1);
    assert.ok(p2);
  } finally { done(); }
});

test("selfCompact: under the threshold nothing happens", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2", autoCompactPct: 30 } });
  try {
    const t1 = await first(agent, model, [SYS, user("uno")], { session: "ses_sc2" });
    agent.usage(t1.sid, 20_000, 100_000);
    await reply(agent, t1.sid, t1.r, "R1");
    assert.equal(await agent.none("prompt", 400), null, "no /compact");
  } finally { done(); }
});

test("bridge notice: a turn woken only by it is answered empty, without the agent", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const notice = user("<!-- acp-notice -->\n**table**");
    const r = run(model, opts([SYS, user("uno"), asst("R1"), notice], { session: "ses_nt" }));
    await r.done;
    assert.equal(await agent.none("newSession", 300), null);
    assert.equal(agent.log.filter((e) => e.type === "prompt").length, 0);
  } finally { done(); }
});

test("bridge notice: the table comes back as the turn's text, and both messages stay out of the history", async () => {
  const { agent, model, done } = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const table = "<!-- acp-notice -->\n**table**";
    const r = run(model, opts([SYS, user("uno"), user(table)], { session: "ses_nt2" }));
    const out = await r.done;
    assert.match(JSON.stringify(out), /\*\*table\*\*/);
    const t1 = run(model, opts([SYS, user("uno"), user(table), asst(table), user("dos")], { session: "ses_nt2" }));
    const p = await agent.next("prompt");
    assert.doesNotMatch(p.text, /table/);
    await reply(agent, p.sessionId, t1, "R");
  } finally { done(); }
});
