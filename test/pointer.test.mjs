// Pointer mode (`systemPromptMode: "pointer"`): one fixed system prompt for every session, the
// client's instructions in the first message and as `<system-update>` diffs after it, the
// session's working directory for Claude Code's PWD and for the prompt, and the restatement
// after the agent's context was compacted or rewound.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, call, result, callsOf, TOOLS } from "./helpers.mjs";

const { BASE_PROMPT, POINTER_PROMPT } = await import("../dist/acp/base-prompt.js");
const { hashText } = await import("../dist/provider/history.js");
const { getLink } = await import("../dist/plugin/sessions.js");
const FIXED = [BASE_PROMPT, POINTER_PROMPT].map((s) => s.trim()).join("\n\n");
const TRIGGER = "Here is some useful information about the environment you are running in:";
const POINTER = { systemPromptMode: "pointer" };

/** First turn: the run, the ACP session id, and the newSession and prompt events. */
async function first(agent, model, prompt, o) {
  const r = run(model, opts(prompt, o));
  const ns = await agent.next("newSession");
  const p = await agent.next("prompt", (e) => e.sessionId === ns.sessionId);
  return { r, sid: ns.sessionId, ns, p };
}

/** Provider options the plugin builds from the registry on a fresh process. */
function fromLink(ocSession) {
  const l = getLink(ocSession);
  return {
    resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeIdPrefixes: l.idPrefixes,
    resumeCwd: l.cwd, resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd, resumeCheckpoints: l.checkpoints, resumeSysHash: l.sysHash,
  };
}

/** Plain text reply + end of turn. */
async function reply(agent, sid, r, text = "ok") {
  await agent.chunk(sid, text);
  agent.endTurn(sid, { stopReason: "end_turn" });
  return r.done;
}

test("pointer: the session's system prompt is base + pointer, the same for any OpenCode system prompt", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const a = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p1" });
    assert.equal(a.ns.meta.systemPrompt, FIXED);
    await reply(agent, a.sid, a.r);
    const b = await first(agent, model, [sys("You are a different agent, with other rules."), user("hola")], { session: "ses_p2" });
    assert.equal(b.ns.meta.systemPrompt, FIXED);
    await reply(agent, b.sid, b.r);
  } finally { done(); }
});

test("default: without systemPromptMode a new session is pointer (fixed prompt, <operator_instructions>)", async () => {
  // `systemPromptMode: null`: no mode from the helper, so the provider's own default applies.
  const { agent, model, done } = setup({ systemPromptMode: null });
  try {
    const a = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p15" });
    assert.equal(a.ns.meta.systemPrompt, FIXED);
    assert.match(a.p.text, /^<operator_instructions>\n/);
    await reply(agent, a.sid, a.r);
  } finally { done(); }
});

test("pointer: the first prompt opens with <operator_instructions> carrying the system text", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const SYSTEXT = "You are the build agent.\n<env>\n  Working directory: /proj\n</env>";
    const a = await first(agent, model, [sys(SYSTEXT), user("hola")], { session: "ses_p3" });
    assert.match(a.p.text, /^<operator_instructions>\n/);
    assert.ok(a.p.text.includes(SYSTEXT));
    await reply(agent, a.sid, a.r);
  } finally { done(); }
});

test("pointer: a changed system prompt keeps the session; the next prompt opens with <system-update>", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p4" });
    await reply(agent, t1.sid, t1.r);
    const r2 = run(model, opts([sys("You are the build agent. Be brief."), user("hola"), asst("ok"), user("dos")], { session: "ses_p4" }));
    const p2 = await agent.next("prompt");
    assert.equal(p2.sessionId, t1.sid);
    assert.match(p2.text, /^<system-update>\n/);
    assert.equal(await agent.none("newSession"), null);
    await reply(agent, t1.sid, r2);
  } finally { done(); }
});

test("pointer: a /btw has the instructions from the session it forks; with none to fork, they go along", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const hist = [sys("You are the build agent."), user("hola")];
    const a = await first(agent, model, hist, { session: "ses_p20" });
    await reply(agent, a.sid, a.r);
    const ask = (session) => run(model, opts([...hist, asst("ok"), user("¿y?")], { session, extra: { requestKind: "generate" } }));
    const r1 = ask("ses_p20");
    const fork = await agent.next("forkSession");
    assert.equal(fork.meta.systemPrompt, FIXED);
    const p1 = await agent.next("prompt");
    assert.equal(p1.text, "¿y?");
    await reply(agent, p1.sessionId, r1);
    const r2 = ask("ses_p21");
    const ns = await agent.next("newSession");
    assert.equal(ns.meta.systemPrompt, FIXED);
    const p2 = await agent.next("prompt");
    assert.match(p2.text, /^<operator_instructions>\n[\s\S]*You are the build agent\.[\s\S]*¿y\?$/);
    await reply(agent, p2.sessionId, r2);
  } finally { done(); }
});

test("pointer: Claude Code's PWD is the session's working directory", async () => {
  const { agent, model, done } = setup({ cwd: null, claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p5", extra: { ocDirectory: "/srv/proj" } });
    assert.equal(t1.ns.params.cwd, "/srv/proj");
    assert.equal(t1.ns.meta.claudeCode.options.env.PWD, "/srv/proj");
    await reply(agent, t1.sid, t1.r);
  } finally { done(); }
});

test("pointer: when OpenCode's directory moves, the live session keeps its cwd and the prompt names the new one", async () => {
  const { agent, model, done } = setup({ cwd: null, claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p6", extra: { ocDirectory: "/srv/a" } });
    await reply(agent, t1.sid, t1.r);
    const r2 = run(model, opts([sys("You are the build agent."), user("hola"), asst("ok"), user("dos")], { session: "ses_p6", extra: { ocDirectory: "/srv/b" } }));
    const p2 = await agent.next("prompt");
    assert.equal(p2.sessionId, t1.sid);
    assert.ok(p2.text.endsWith('(The working directory for this session is now /srv/b. Use it for paths and commands, not the one in the "# Environment" note.)'));
    assert.equal(await agent.none("newSession"), null);
    assert.equal(await agent.none("forkSession"), null);
    await reply(agent, t1.sid, r2);
  } finally { done(); }
});

test("replace: OpenCode's system prompt is sanitized (the <env> trigger sentence is rewritten)", async () => {
  const { agent, model, done } = setup({ claudeCode: { systemPromptMode: "replace" } });
  try {
    const SYSTEXT = `You are the build agent.\n${TRIGGER}\n<env>\n  Working directory: /proj\n</env>`;
    const a = await first(agent, model, [sys(SYSTEXT), user("hola")], { session: "ses_p7" });
    const sp = a.ns.meta.systemPrompt;
    assert.equal(typeof sp, "string");
    assert.ok(!sp.includes(TRIGGER));
    assert.ok(sp.includes("The user's environment (where tools run):"));
    await reply(agent, a.sid, a.r);
  } finally { done(); }
});

test("pointer: basePrompt \"\" sends the pointer alone", async () => {
  const { agent, model, done } = setup({ claudeCode: { systemPromptMode: "pointer", basePrompt: "" } });
  try {
    const a = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p8" });
    assert.equal(a.ns.meta.systemPrompt, POINTER_PROMPT.trim());
    await reply(agent, a.sid, a.r);
  } finally { done(); }
});

test("pointer: after a compaction of the agent the next prompt restates the instructions in full", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("uno")], { session: "ses_p9" });
    // 190 000 of 200 000 is past the 75 % threshold: the bridge compacts the session after the turn.
    await agent.usage(t1.sid, 190000, 200000);
    await reply(agent, t1.sid, t1.r);
    const c = await agent.next("prompt", (e) => e.text === "/compact");
    assert.equal(c.sessionId, t1.sid);
    agent.endTurn(t1.sid, { stopReason: "end_turn" });
    const r2 = run(model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos")], { session: "ses_p9" }));
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p2.sessionId, t1.sid);
    assert.match(p2.text, /^<system-update>\nThe operator's instructions for this session, restated/);
    assert.ok(p2.text.includes("You are the build agent."));
    await reply(agent, t1.sid, r2);
  } finally { done(); }
});

test("pointer: a drop in the context occupancy restates the instructions; growth does not", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("uno")], { session: "ses_p10" });
    await agent.usage(t1.sid, 9000, 200000);
    await agent.usage(t1.sid, 120000, 200000);
    await reply(agent, t1.sid, t1.r);
    // growth: nothing restated
    const r2 = run(model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos")], { session: "ses_p10" }));
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    assert.doesNotMatch(p2.text, /system-update|operator_instructions/);
    // Claude Code's own compaction: the occupancy falls at once
    await agent.usage(t1.sid, 3000, 200000);
    await reply(agent, t1.sid, r2);
    const r3 = run(model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos"), asst("ok"), user("tres")], { session: "ses_p10" }));
    const p3 = await agent.next("prompt", (e) => /tres/.test(e.text));
    assert.match(p3.text, /^<system-update>\nThe operator's instructions for this session, restated/);
    await reply(agent, t1.sid, r3);
  } finally { done(); }
});

/** Two turns on a v2 pointer session whose transcript is written the way Claude Code does
 *  (as in revert.test.mjs), so a revert can fork back to the first turn. */
async function twoTurns(session) {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-"));
  const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
  const dir = join(configDir, "projects", slug);
  mkdirSync(dir, { recursive: true });
  const line = (o) => JSON.stringify(o) + "\n";
  const s = setup({
    agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } },
    claudeCode: { configDir, historyMode: "v2", systemPromptMode: "pointer" },
  });
  const t1 = await first(s.agent, s.model, [sys("You are the build agent."), user("uno")], { session });
  await reply(s.agent, t1.sid, t1.r, "R1");
  const file = join(dir, `${t1.sid}.jsonl`);
  writeFileSync(file, line({ type: "user", uuid: "u-0", message: { role: "user", content: [{ type: "text", text: "uno" }] } })
    + line({ type: "assistant", uuid: "a-1" }));
  const r2 = run(s.model, opts([sys("You are the build agent."), user("uno"), asst("R1"), user("dos")], { session }));
  await s.agent.next("prompt", (e) => /dos/.test(e.text));
  appendFileSync(file, line({ type: "attachment", uuid: "att-1" })
    + line({ type: "user", uuid: "u-1", message: { role: "user", content: [{ type: "text", text: "dos" }] } })
    + line({ type: "assistant", uuid: "a-2" }));
  await reply(s.agent, t1.sid, r2, "R2");
  return { ...s, configDir };
}

test("pointer: after a live revert fork the next prompt restates the instructions", async () => {
  const s = await twoTurns("ses_p11");
  try {
    const r3 = run(s.model, opts([sys("You are the build agent."), user("uno"), asst("R1"), user("tres")], { session: "ses_p11" }));
    const fk = await s.agent.next("forked");
    const p3 = await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.match(p3.text, /^<system-update>\nThe operator's instructions for this session, restated/);
    assert.ok(p3.text.includes("tres"));
    await reply(s.agent, fk.sessionId, r3, "R3");
  } finally { s.done(); }
});

test("pointer: another basePrompt is another session, not a silent swap", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("hola")], { session: "ses_p12" });
    await reply(agent, t1.sid, t1.r);
    const r2 = run(model, opts([sys("You are the build agent."), user("hola"), asst("ok"), user("dos")], { session: "ses_p12", extra: { basePrompt: "Other base." } }));
    const ns2 = await agent.next("newSession");
    assert.notEqual(ns2.sessionId, t1.sid);
    assert.equal(ns2.meta.systemPrompt, `Other base.\n\n${POINTER_PROMPT.trim()}`);
    // the turn only exists once its prompt has arrived
    await agent.next("prompt", (e) => e.sessionId === ns2.sessionId);
    await reply(agent, ns2.sessionId, r2);
  } finally { done(); }
});

test("registry: a pointer turn records the hash of the instructions the transcript holds", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("uno")], { session: "ses_p16" });
    await reply(agent, t1.sid, t1.r);
    assert.equal(getLink("ses_p16").sysHash, hashText("You are the build agent."));
  } finally { done(); }
});

/** One turn on a pointer session, then the process goes away: the registry and the transcript stay. */
async function firstThenRestart(session, system) {
  const s1 = setup({ claudeCode: POINTER });
  const t1 = await first(s1.agent, s1.model, [sys(system), user("uno")], { session });
  await reply(s1.agent, t1.sid, t1.r);
  s1.done();
}

test("resume: unchanged instructions are not sent again (the transcript already holds them)", async () => {
  await firstThenRestart("ses_p17", "You are the build agent.");
  const n = setup({ claudeCode: POINTER });
  try {
    const r2 = run(n.model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos")], { session: "ses_p17", extra: fromLink("ses_p17") }));
    const rs = await n.agent.next("resumeSession");
    const p2 = await n.agent.next("prompt", (e) => e.sessionId === rs.sessionId);
    assert.doesNotMatch(p2.text, /<system-update>|<operator_instructions>/);
    assert.match(p2.text, /dos/);
    await reply(n.agent, rs.sessionId, r2);
  } finally { n.done(); }
});

test("resume: changed instructions are restated in full", async () => {
  await firstThenRestart("ses_p19", "You are the build agent.");
  const n = setup({ claudeCode: POINTER });
  try {
    const r2 = run(n.model, opts([sys("You are the build agent. Be brief."), user("uno"), asst("ok"), user("dos")], { session: "ses_p19", extra: fromLink("ses_p19") }));
    const rs = await n.agent.next("resumeSession");
    const p2 = await n.agent.next("prompt", (e) => e.sessionId === rs.sessionId);
    assert.match(p2.text, /^<system-update>\nThe operator's instructions for this session, restated/);
    assert.ok(p2.text.includes("Be brief."));
    await reply(n.agent, rs.sessionId, r2);
  } finally { n.done(); }
});

test("registry fork: a revert after a restart restates the instructions, even when unchanged", async () => {
  const s = await twoTurns("ses_p18");
  const extra = fromLink("ses_p18");
  s.done(); // the process is gone; the registry and the transcript remain
  const n = setup({
    agent: { agentInfo: { name: "claude-agent-acp", version: "0.112.0" } },
    claudeCode: { configDir: s.configDir, historyMode: "v2", systemPromptMode: "pointer" },
  });
  try {
    const r = run(n.model, opts([sys("You are the build agent."), user("uno"), asst("R1"), user("tres")], { session: "ses_p18", extra }));
    const fk = await n.agent.next("forked");
    const p = await n.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.match(p.text, /^<system-update>\nThe operator's instructions for this session, restated/);
    await reply(n.agent, fk.sessionId, r, "R3");
  } finally { n.done(); }
});

test("pointer: a cancel while the agent re-fetches the tools sends nothing; the instructions still reach the next turn", async () => {
  const { agent, model, done } = setup({ agent: { lazyTools: true }, claudeCode: POINTER });
  try {
    const TOOLS_EXTRA = [...TOOLS, { type: "function", name: "webfetch", description: "Fetch a URL", inputSchema: { type: "object", properties: {} } }];
    const hist = [sys("Base rules."), user("tarea")];
    const t1 = await first(agent, model, hist, { session: "ses_p24" });
    const tool = agent.callTool(t1.sid, "bash", { command: "make" });
    tool.catch(() => {}); // the cancel rejects the pending call
    const [c] = callsOf(await t1.r.done);
    const cont = [sys("Base rules.\n\nNew MCP guidance."), user("tarea"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")];
    const { stream } = await model.doStream(opts(cont, { session: "ses_p24", tools: TOOLS_EXTRA }));
    const reader = stream.getReader();
    await agent.next("mcp-notification", (e) => e.sessionId === t1.sid);
    await reader.cancel(); // the agent has not called tools/list yet
    await agent.listTools(t1.sid);
    assert.equal(await agent.none("prompt"), null);
    const r3 = run(model, opts([...cont, user("siguiente")], { session: "ses_p24", tools: TOOLS_EXTRA }));
    const p3 = await agent.next("prompt", (e) => /siguiente/.test(e.text));
    assert.equal(p3.sessionId, t1.sid);
    assert.match(p3.text, /^<system-update>\n/);
    assert.ok(p3.text.includes("New MCP guidance."));
    await reply(agent, t1.sid, r3, "R");
  } finally { done(); }
});

test("pointer: a trailing slash or a `..` on OpenCode's directory is the same directory: no note", async () => {
  const { agent, model, done } = setup({ cwd: null, claudeCode: POINTER });
  try {
    const t1 = await first(agent, model, [sys("You are the build agent."), user("uno")], { session: "ses_p13", extra: { ocDirectory: "/srv/a" } });
    await reply(agent, t1.sid, t1.r);
    const r2 = run(model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos")], { session: "ses_p13", extra: { ocDirectory: "/srv/a/" } }));
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    assert.doesNotMatch(p2.text, /working directory for this session is now/);
    await reply(agent, t1.sid, r2);
    const r3 = run(model, opts([sys("You are the build agent."), user("uno"), asst("ok"), user("dos"), asst("ok"), user("tres")], { session: "ses_p13", extra: { ocDirectory: "/srv/x/../a" } }));
    const p3 = await agent.next("prompt", (e) => /tres/.test(e.text));
    assert.doesNotMatch(p3.text, /working directory for this session is now/);
    assert.equal(await agent.none("newSession"), null);
    await reply(agent, t1.sid, r3);
  } finally { done(); }
});

test("pointer: instructions changed mid-turn reach the agent in the same turn, as a <system-update>", async () => {
  const { agent, model, done } = setup({ claudeCode: POINTER });
  try {
    const hist = [sys("Base rules."), user("tarea")];
    const t1 = await first(agent, model, hist, { session: "ses_p20" });
    const tool = agent.callTool(t1.sid, "bash", { command: "make" });
    const [c] = callsOf(await t1.r.done);
    const cont = (system) => [sys(system), user("tarea"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")];
    const r2 = run(model, opts(cont("Base rules.\n\nNew MCP guidance."), { session: "ses_p20" }));
    const p2 = await agent.next("prompt", (e) => e.sessionId === t1.sid);
    assert.match(p2.text, /^<system-update>\n/);
    assert.ok(p2.text.includes("New MCP guidance."));
    assert.equal((await tool).content[0].text, "ok");
    assert.equal(await agent.none("newSession"), null);
    assert.equal(getLink("ses_p20").sysHash, hashText("Base rules.\n\nNew MCP guidance."));
    agent.endTurn(t1.sid);
    await reply(agent, t1.sid, r2, "R");
    // the next user turn, same instructions: nothing is restated
    const r3 = run(model, opts([...cont("Base rules.\n\nNew MCP guidance."), asst("R"), user("siguiente")], { session: "ses_p20" }));
    const p3 = await agent.next("prompt", (e) => /siguiente/.test(e.text));
    assert.doesNotMatch(p3.text, /<system-update>|<operator_instructions>/);
    await reply(agent, t1.sid, r3, "R2");
  } finally { done(); }
});

test("pointer: without prompt queueing the instructions change rides on the tool result", async () => {
  const { agent, model, done } = setup({ agent: { promptQueueing: false }, claudeCode: POINTER });
  try {
    const hist = [sys("Base rules."), user("tarea")];
    const t1 = await first(agent, model, hist, { session: "ses_p21" });
    const tool = agent.callTool(t1.sid, "bash", { command: "make" });
    const [c] = callsOf(await t1.r.done);
    const r2 = run(model, opts([sys("Base rules.\n\nNew MCP guidance."), user("tarea"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")], { session: "ses_p21" }));
    const res = await tool;
    const texts = res.content.map((x) => x.text).join("\n");
    assert.match(texts, /^ok/);
    assert.match(texts, /<user_message_during_turn>\n<system-update>\n/);
    assert.ok(texts.includes("New MCP guidance."));
    assert.equal(await agent.none("prompt"), null);
    await reply(agent, t1.sid, r2, "R");
  } finally { done(); }
});

test("preset: instructions changed mid-turn are not sent mid-turn; they apply from the next turn", async () => {
  const { agent, model, done } = setup();
  try {
    const hist = [sys("Base rules."), user("tarea")];
    const t1 = await first(agent, model, hist, { session: "ses_p22" });
    const tool = agent.callTool(t1.sid, "bash", { command: "make" });
    const [c] = callsOf(await t1.r.done);
    const r2 = run(model, opts([sys("Base rules.\n\nNew MCP guidance."), user("tarea"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")], { session: "ses_p22" }));
    const res = await tool;
    assert.equal(res.content[0].text, "ok");
    assert.equal(await agent.none("prompt"), null);
    await reply(agent, t1.sid, r2, "R");
  } finally { done(); }
});

test("pointer: a directory change mid-turn is not sent mid-turn (the live session keeps its cwd)", async () => {
  const { agent, model, done } = setup({ cwd: null, claudeCode: POINTER });
  try {
    const hist = [sys("You are the build agent."), user("tarea")];
    const t1 = await first(agent, model, hist, { session: "ses_p23", extra: { ocDirectory: "/srv/a" } });
    const tool = agent.callTool(t1.sid, "bash", { command: "make" });
    const [c] = callsOf(await t1.r.done);
    const r2 = run(model, opts([sys("You are the build agent."), user("tarea"), asst(call(c.toolCallId, "bash")), result(c.toolCallId, "bash", "ok")], { session: "ses_p23", extra: { ocDirectory: "/srv/b" } }));
    await tool;
    assert.equal(await agent.none("prompt"), null);
    assert.equal(await agent.none("newSession"), null);
    assert.equal(await agent.none("forkSession"), null);
    await reply(agent, t1.sid, r2, "R");
  } finally { done(); }
});
