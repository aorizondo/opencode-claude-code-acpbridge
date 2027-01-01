// A request fails (the network, mostly) and OpenCode sends it again, several times over while it is down. Claude Code
// writes a message down before it asks for the answer, so each try left one more copy of it in the session: ten in a row,
// seen 2026-12-25.
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, decisions } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");
const S = sys("You are the build agent.");
const DOWN = "API Error: Connection dropped (ECONNRESET)";

/** A provider whose agent writes transcripts, cuts copies by cursor and can delete them, as claude-agent-acp does today. */
function start() {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-")), dir = join(configDir, "projects", realpathSync(process.cwd()).replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(dir, { recursive: true });
  const s = setup({ claudeCode: { configDir, historyMode: "v2" }, agent: { sessionDelete: true, agentInfo: { name: "claude-agent-acp", version: "0.120.1" } } });
  let n = 0;
  // A copy has the transcript of its original, which this agent doesn't write: every answer goes in all of them.
  const write = (e, ...sids) => { for (const sid of sids) appendFileSync(join(dir, `${sid}.jsonl`), JSON.stringify({ uuid: `${sid}-${++n}`, ...e }) + "\n"); };
  const all = ["s1", "s2", "s3", "s4", "s5"];
  /** One request; `fails`: the API is down. Resolves to the prompt the agent got. */
  const ask = async (hist, session, fails) => {
    const r = run(s.model, opts([S, ...hist], { session, extra: { requestKind: "primary" } }));
    const p = await s.agent.next("prompt");
    write({ type: "user", message: { role: "user", content: p.blocks } }, p.sessionId);
    if (fails) s.agent.failTurn(p.sessionId, DOWN);
    else {
      await s.agent.chunk(p.sessionId, "ok");
      write({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "ok" }] } }, ...all);
      s.agent.endTurn(p.sessionId);
    }
    await r.done;
    return p;
  };
  return { ...s, ask, count: (type, pred = () => true) => s.agent.log.filter((e) => e.type === type && pred(e)).length };
}

test("a message that failed is asked again in a session that doesn't have it yet", async () => {
  const s = start();
  try {
    const one = await s.ask([user("uno")], "ses_rt1");
    const hist = [user("uno"), asst("ok"), user("dos")];
    const failed = await s.ask(hist, "ses_rt1", true);
    assert.equal(failed.sessionId, one.sessionId);
    const tries = [await s.ask(hist, "ses_rt1", true), await s.ask(hist, "ses_rt1", true), await s.ask(hist, "ses_rt1")];
    for (const p of tries) assert.equal(p.text, "dos", "the message, and nothing else");
    assert.equal(new Set([one, ...tries].map((p) => p.sessionId)).size, 4, "a session per try");
    const cuts = s.agent.log.filter((e) => e.type === "forkRaw").map((e) => e.params.cursorId);
    assert.equal(cuts.length, 3);
    assert.ok(cuts.every((c) => /^before:/.test(c)), "cut before the message that failed");
    await new Promise((r) => setTimeout(r, 30));
    const deleted = s.agent.log.filter((e) => e.type === "ext" && e.method === "session/delete").map((e) => e.params.sessionId);
    assert.deepEqual(deleted, [tries[0].sessionId, tries[1].sessionId], "the copies that failed too; never the conversation's own session");
    assert.equal(getLink("ses_rt1").acpSessionId, tries[2].sessionId);

    const next = await s.ask([...hist, asst("ok"), user("tres")], "ses_rt1");
    assert.equal(next.sessionId, tries[2].sessionId);
    assert.equal(next.text, "tres");
    assert.deepEqual((await decisions("ses_rt1")).map((d) => d.decision), ["new", "reuse", "reuse", "reuse", "reuse", "reuse"]);
  } finally { s.done(); }
});

test("the first message of a conversation, asked again, starts a new session", async () => {
  const s = start();
  try {
    await s.ask([user("uno")], "ses_rt2", true);
    await s.ask([user("uno")], "ses_rt2", true);
    const p = await s.ask([user("uno")], "ses_rt2");
    assert.match(p.text, /uno$/);
    assert.equal(p.text.match(/uno/g).length, 1);
    assert.equal(s.count("newSession"), 3);
    assert.equal(s.count("resumeSession") + s.count("forked"), 0);
  } finally { s.done(); }
});

test("the first message after a compaction, asked again: the session keeps what it had", async () => {
  const s = start();
  try {
    const one = await s.ask([user("uno")], "ses_rt4");
    const hist = [user("<conversation-checkpoint>\n<summary>\nhubo un uno\n</summary>\n</conversation-checkpoint>"), user("dos")];
    const failed = await s.ask(hist, "ses_rt4", true);
    assert.equal(failed.sessionId, one.sessionId, "kept, and told the checkpoint");
    const p = await s.ask(hist, "ses_rt4");
    assert.equal(s.count("newSession"), 1);
    assert.deepEqual(s.agent.log.filter((e) => e.type === "forked").map((e) => [e.from, e.sessionId]), [[one.sessionId, p.sessionId]]);
    assert.equal(p.text, failed.text, "the very same prompt");
  } finally { s.done(); }
});

test("after a failure, a new message goes on in the same session", async () => {
  const s = start();
  try {
    const one = await s.ask([user("uno")], "ses_rt3");
    await s.ask([user("uno"), asst("ok"), user("dos")], "ses_rt3", true);
    const p = await s.ask([user("uno"), asst("ok"), user("dos"), user("tres")], "ses_rt3");
    assert.equal(p.sessionId, one.sessionId);
    assert.equal(p.text, "tres", "it already has the one that failed");
  } finally { s.done(); }
});
