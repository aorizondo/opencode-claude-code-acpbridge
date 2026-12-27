// Claude Code leaves the requested model by itself: its safeguards decline a request and it goes on
// with a fallback for the rest of the session (seen live 2026-12-27: Sonnet 5.6 → Sonnet 5, in the
// middle of a turn). The agent reports it as a `config_option_update` nobody asked for; the bridge
// ignored it, so OpenCode kept showing, asking for and learning the window of the old model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, sleep, ACPModelView } from "./helpers.mjs";

const { contextWindowListeners, modelSwitchListeners } = await import("../dist/provider/model.js");
const S = sys("S");
const setsModel = (e) => e.configId === "model";

/** One session on `sonnet`, its first turn open. `follow`: what the plugin's listener answers. */
async function open({ follow, session, claudeCode, tools, slow = 0 } = {}) {
  const { agent, model: core, done } = setup({ agent: { modelOption: true }, claudeCode });
  const changes = [];
  const listener = async (change) => {
    changes.push(change);
    if (slow) await sleep(slow);
    return typeof follow === "function" ? follow(change) : follow;
  };
  modelSwitchListeners().add(listener);
  const view = (id) => new ACPModelView(core, id);
  const r = run(view("sonnet"), opts([S, user("uno")], { session, ...(tools ? { tools } : {}) }));
  const { sessionId: sid } = await agent.next("newSession");
  await agent.next("setConfig", setsModel);
  await agent.next("prompt");
  const end = async (stream, text = "ok") => { await agent.chunk(sid, text); agent.endTurn(sid); return stream.done; };
  return { agent, view, changes, sid, r, end, close: () => { modelSwitchListeners().delete(listener); done(); } };
}
/** Turn n of the conversation: everything said before, answered "ok". */
const turn = (...texts) => [S, ...texts.flatMap((t, i) => (i < texts.length - 1 ? [user(t), asst("ok")] : [user(t)]))];

test("model switch: OpenCode is told and moved; the old model again is then the user's choice", async () => {
  const s = await open({ follow: true, session: "ses_ms1" });
  try {
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    await s.end(s.r);
    assert.deepEqual(s.changes, [{ sessionID: "ses_ms1", from: "sonnet", to: "claude-sonnet-5" }]);

    const r2 = run(s.view("claude-sonnet-5"), opts(turn("uno", "dos"), { session: "ses_ms1" }));
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(await s.agent.none("setConfig"), null, "already running it");
    await s.end(r2);

    const r3 = run(s.view("sonnet"), opts(turn("uno", "dos", "tres"), { session: "ses_ms1" }));
    assert.equal((await s.agent.next("setConfig", setsModel)).value, "sonnet", "picked again: applied");
    await s.agent.next("prompt", (e) => /tres/.test(e.text));
    await s.end(r3);
    assert.equal(s.changes.length, 1, "the bridge's own model changes are not reported");
  } finally { s.close(); }
});

test("model switch: picked again before any turn ran on the fallback, the old model still applies", async () => {
  const s = await open({ follow: true, session: "ses_ms2" });
  try {
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    await s.end(s.r);
    const r2 = run(s.view("sonnet"), opts(turn("uno", "dos"), { session: "ses_ms2" }));
    assert.equal((await s.agent.next("setConfig", setsModel)).value, "sonnet");
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    await s.end(r2);
  } finally { s.close(); }
});

test("model switch: while OpenCode doesn't know, asking for the old model leaves the session on the fallback", async () => {
  const s = await open({ follow: false, session: "ses_ms3" });
  try {
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    await s.end(s.r);
    const r2 = run(s.view("sonnet"), opts(turn("uno", "dos"), { session: "ses_ms3" }));
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(await s.agent.none("setConfig"), null, "not forced back: it would be declined again every turn");
    await s.end(r2);
    // Another model is a choice, and so is the old one after it.
    for (const [texts, id] of [[["uno", "dos", "tres"], "opus"], [["uno", "dos", "tres", "cuatro"], "sonnet"]]) {
      const r = run(s.view(id), opts(turn(...texts), { session: "ses_ms3" }));
      assert.equal((await s.agent.next("setConfig", setsModel)).value, id);
      await s.agent.next("prompt", (e) => e.text.includes(texts.at(-1)));
      await s.end(r);
    }
  } finally { s.close(); }
});

test("model switch: the reported window is the fallback's, never the requested model's", async () => {
  for (const follow of [true, false]) {
    const windows = [];
    const onWindow = (id, size) => windows.push([id, size]);
    contextWindowListeners().add(onWindow);
    const s = await open({ follow, session: `ses_ms4_${follow}` });
    try {
      await s.agent.usage(s.sid, 1000, 1_000_000); // the declined model's
      await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
      await s.agent.usage(s.sid, 1200, 200_000);
      await s.end(s.r);
      assert.deepEqual(windows, [["claude-sonnet-5", 200_000]]);
    } finally { contextWindowListeners().delete(onWindow); s.close(); }
  }
});

test("model switch in the middle of a turn: the tool loop goes on in the same session", async () => {
  const s = await open({ follow: true, session: "ses_ms5" });
  try {
    const pending = s.agent.callTool(s.sid, "read", { path: "a" });
    const parts = await s.r.done;
    const toolCall = parts.find((p) => p.type === "tool-call");
    assert.ok(toolCall);
    // The next step already comes with the model OpenCode was moved to.
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    for (let i = 0; i < 100 && !s.changes.length; i++) await sleep(20);
    assert.equal(s.changes.length, 1);
    const r2 = run(s.view("claude-sonnet-5"), opts([S, user("uno"), asst(call(toolCall.toolCallId, "read", { path: "a" })), result(toolCall.toolCallId, "read", "A")], { session: "ses_ms5" }));
    assert.match(JSON.stringify(await pending), /A/);
    await s.end(r2);
    assert.equal(await s.agent.none("newSession"), null);
    assert.equal(await s.agent.none("setConfig"), null);
  } finally { s.close(); }
});

test("model switch: a second fallback, before OpenCode followed the first, starts from where it left it", async () => {
  const s = await open({ follow: true, session: "ses_ms6", slow: 80 });
  try {
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    await s.agent.modelSwitch(s.sid, "claude-opus-4-8");
    await s.end(s.r);
    for (let i = 0; i < 100 && s.changes.length < 2; i++) await sleep(20);
    assert.deepEqual(s.changes.map((c) => [c.from, c.to]), [["sonnet", "claude-sonnet-5"], ["claude-sonnet-5", "claude-opus-4-8"]]);
  } finally { s.close(); }
});

test("model switch: OpenCode followed the first fallback but can't the second: it stays on the second", async () => {
  const s = await open({ follow: (c) => c.to === "claude-sonnet-5", session: "ses_ms9", slow: 40 });
  try {
    await s.agent.modelSwitch(s.sid, "claude-sonnet-5");
    await s.agent.modelSwitch(s.sid, "claude-unlisted-1");
    await s.end(s.r);
    for (let i = 0; i < 100 && s.changes.length < 2; i++) await sleep(20);
    await sleep(80);
    const r2 = run(s.view("claude-sonnet-5"), opts(turn("uno", "dos"), { session: "ses_ms9" }));
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(await s.agent.none("setConfig"), null);
    await s.end(r2);
  } finally { s.close(); }
});

test("model switch: `claudeCode.model` decides whatever OpenCode shows, so OpenCode isn't moved", async () => {
  const pinned = await open({ follow: true, session: "ses_ms7", claudeCode: { model: "opus" } });
  try {
    await pinned.agent.modelSwitch(pinned.sid, "claude-opus-4-8");
    await pinned.end(pinned.r);
    assert.deepEqual(pinned.changes, []);
    const r2 = run(pinned.view("sonnet"), opts(turn("uno", "dos"), { session: "ses_ms7" }));
    await pinned.agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(await pinned.agent.none("setConfig"), null, "stays on the fallback");
    await pinned.end(r2);
  } finally { pinned.close(); }
});

test("model switch: a title/summary call next to the conversation doesn't move it", async () => {
  const s = await open({ follow: true, session: "ses_ms8" });
  try {
    await s.end(s.r);
    const side = run(s.view("sonnet"), opts([S, user("Generate a title")], { session: "ses_ms8", tools: [] }));
    const { sessionId } = await s.agent.next("newSession");
    await s.agent.next("prompt", (e) => e.sessionId === sessionId);
    await s.agent.modelSwitch(sessionId, "claude-sonnet-5");
    await s.agent.chunk(sessionId, "Title");
    s.agent.endTurn(sessionId);
    await side.done;
    assert.deepEqual(s.changes, []);
  } finally { s.close(); }
});
