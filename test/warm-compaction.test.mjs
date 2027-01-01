// OpenCode's `compaction` agent can have a model of its own. Each model has its own prompt cache, so on that one the
// summary of a running conversation wrote all of it again (28 of 39 compactions, 300K tokens each). A copy of the session
// on the conversation's own model and effort reads what is already cached.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, call, callsOf, textOf, ACPModelView } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");
const S = sys("You are the build agent.");
const SUMMARY = user("You MUST summarize the conversation above into a structured summary.");
const EXACT = "claude-opus-5-6"; // what `opus` meant when the conversation was written
const on = (p) => `${p.model} ${p.effort}`;
let seq = 0;

/** What Claude Code writes for an answer: the model that gave it, its effort, when, and how long its cache lives. */
const answered = (minutesAgo, { hour = true, model = EXACT, effort = "high" } = {}) => JSON.stringify({
  type: "assistant", uuid: `a${++seq}`, effort, timestamp: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
  message: { role: "assistant", model, content: [{ type: "text", text: "x" }], usage: { cache_creation: { [hour ? "ephemeral_1h_input_tokens" : "ephemeral_5m_input_tokens"]: 900 } } },
}) + "\n";

/** A conversation on `opus` at `high` whose tool is running: OpenCode asks `haiku` at `xhigh` to summarize it meanwhile. */
async function running(transcript, claudeCode = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-")), dir = join(configDir, "projects", realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const open = () => setup({ claudeCode: { configDir, historyMode: "v2", ...claudeCode }, agent: { efforts: ["opus", "haiku"] } });
  const s = open(), session = `ses_warm${++seq}`;
  const r = run(new ACPModelView(s.model, "opus"), opts([S, user("lee x")], { session, extra: { requestKind: "primary", effort: "high" } }));
  const { sessionId: sid } = await s.agent.next("prompt");
  await s.agent.toolUpdate(sid, { sessionUpdate: "tool_call", toolCallId: "toolu_1", title: "read", status: "pending", _meta: { claudeCode: { toolName: "mcp__host__read" } } });
  s.agent.callTool(sid, "read", { path: "x" }).catch(() => {});
  const [c] = callsOf(await r.done);
  appendFileSync(join(dir, `${sid}.jsonl`), transcript);
  const hist = [S, user("lee x"), asst(call(c.toolCallId, "read", { path: "x" }))];
  /** The summary OpenCode asks for; resolves to the prompt its copy of the session got. */
  const summarize = async (from = s, link = {}) => {
    const k = run(new ACPModelView(from.model, "haiku"), opts([...hist, SUMMARY], { session, extra: { requestKind: "compaction", effort: "xhigh", ...link } }));
    const p = await from.agent.next("prompt", (e) => /MUST summarize/.test(e.text));
    assert.ok(from.agent.log.some((e) => e.type === "forked" && e.from === sid && e.sessionId === p.sessionId), "answered in a copy of the conversation");
    await from.agent.chunk(p.sessionId, "RESUMEN");
    from.agent.endTurn(p.sessionId);
    assert.equal(textOf(await k.done), "RESUMEN");
    return p;
  };
  return { ...s, open, sid, session, hist, summarize };
}

test("a compaction runs on the conversation's own model and effort while its cache is alive", async () => {
  for (const [label, transcript] of [["one hour", answered(54)], ["five minutes", answered(3, { hour: false })], ["the latest one counts", answered(300) + answered(1)]]) {
    const s = await running(transcript);
    try {
      const p = await s.summarize();
      assert.equal(on(p), `${EXACT} high`, label);
      assert.ok(!s.agent.log.some((e) => e.type === "setConfig" && e.sessionId === p.sessionId && /model|effort/.test(e.configId)), "opened on them, nothing switched");
    } finally { s.done(); }
  }
});

test("once the cache is gone, or when asked to, the model OpenCode asks for writes it", async () => {
  for (const [label, transcript, claudeCode] of [
    ["one hour over", answered(61)], ["five minutes over", answered(6, { hour: false })], ["nothing known", ""],
    ["compactionModel: requested", answered(1), { compactionModel: "requested" }],
  ]) {
    const s = await running(transcript, claudeCode);
    try { assert.equal(on(await s.summarize()), "haiku xhigh", label); } finally { s.done(); }
  }
});

test("a conversation this process doesn't have open: its transcript says what it ran on", async () => {
  const s = await running(answered(2));
  try {
    const l = getLink(s.session), other = s.open();
    try {
      const p = await s.summarize(other, { resumeId: l.acpSessionId, resumeLen: l.sentHistoryLen, resumeConvKey: l.convKey, resumeIdPrefixes: l.idPrefixes, resumeCwd: l.cwd, resumeSentHash: l.sentHash, resumeSentEnd: l.sentEnd });
      assert.equal(on(p), `${EXACT} high`);
    } finally { other.done(); }
  } finally { s.done(); }
});

test("a model that ran out of usage is not asked for the summary", async () => {
  const s = await running(answered(1));
  try {
    const next = run(new ACPModelView(s.model, "opus"), opts([...s.hist, user("dos")], { session: s.session, extra: { requestKind: "primary", effort: "high" } }));
    const p = await s.agent.next("prompt", (e) => /dos/.test(e.text));
    s.agent.failTurn(p.sessionId, "You've hit your weekly limit");
    assert.ok((await next.done).some((x) => x.type === "error"));
    assert.equal(on(await s.summarize()), "haiku xhigh");
  } finally { s.done(); }
});
