// A turn that arrives while the session runs its native /compact: it shows progress instead of a
// silent wait, goes on once the compaction ends, and past `compactWaitMs` cancels the compaction so
// its own output (tool calls included) is never hidden. Cancelling the waiting turn leaves the
// compaction alone and sends nothing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, textOf, callsOf, sleep } from "./helpers.mjs";

const SYS = sys("You are the build agent.");
const within = (p, ms, what) => Promise.race([p, new Promise((_, r) => setTimeout(() => r(new Error(`timeout: ${what}`)), ms))]);
const reasoningText = (parts) => parts.filter((p) => p.type === "reasoning-delta").map((p) => p.delta).join("");

/** First turn past the compaction threshold: the bridge then runs a hidden /compact. */
async function turnThatCompacts(agent, model, session) {
  const r = run(model, opts([SYS, user("uno")], { session }));
  const ns = await agent.next("newSession");
  await agent.next("prompt");
  await agent.usage(ns.sessionId, 600, 1000);
  await agent.chunk(ns.sessionId, "ok");
  agent.endTurn(ns.sessionId);
  await within(r.done, 2000, "first turn");
  await agent.next("prompt", (e) => e.text === "/compact");
  return ns.sessionId;
}

test("a turn waiting for the native /compact shows progress and goes on when it ends", async () => {
  const { agent, model, done } = setup({ claudeCode: { autoCompactPct: 50 } });
  try {
    const sid = await turnThatCompacts(agent, model, "ses_cw1");
    const r2 = run(model, opts([SYS, user("uno"), asst("ok"), user("dos")], { session: "ses_cw1" }));
    await sleep(150);
    assert.match(reasoningText(r2.parts), /compacting/, "progress shown at once");
    assert.equal(await agent.none("prompt", 100), null, "the turn waits for the compaction");
    agent.endTurn(sid); // the /compact finishes
    const p2 = await agent.next("prompt", (e) => /dos/.test(e.text));
    assert.equal(p2.sessionId, sid);
    await agent.chunk(sid, "sigo");
    agent.endTurn(sid);
    const parts = await within(r2.done, 2000, "second turn");
    assert.equal(textOf(parts), "sigo");
    assert.match(reasoningText(parts), /done/);
  } finally { done(); }
});

test("past compactWaitMs the /compact is cancelled and the turn's tool calls reach OpenCode", async () => {
  const { agent, model, done } = setup({ claudeCode: { autoCompactPct: 50, compactWaitMs: 200 } });
  try {
    const sid = await turnThatCompacts(agent, model, "ses_cw2");
    const r2 = run(model, opts([SYS, user("uno"), asst("ok"), user("lee x")], { session: "ses_cw2" }));
    await agent.next("cancel", (e) => e.sessionId === sid, 2000); // the stuck /compact is cancelled
    await agent.next("prompt", (e) => /lee x/.test(e.text));
    agent.callTool(sid, "read", { path: "x" }).catch(() => {});
    const parts = await within(r2.done, 3000, "tool step");
    const [tc] = callsOf(parts);
    assert.equal(tc?.toolName, "read", "the tool call is not hidden");
    assert.match(reasoningText(parts), /cancelled/);
  } finally { done(); }
});

test("cancelling the waiting turn sends nothing and leaves the compaction running", async () => {
  const { agent, model, done } = setup({ claudeCode: { autoCompactPct: 50 } });
  try {
    const sid = await turnThatCompacts(agent, model, "ses_cw3");
    const { stream } = await model.doStream(opts([SYS, user("uno"), asst("ok"), user("dos")], { session: "ses_cw3" }));
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    assert.equal(await agent.none("cancel", 200), null, "the /compact goes on");
    assert.equal(await agent.none("prompt", 100), null, "no prompt for a cancelled turn");
    agent.endTurn(sid);
    await sleep(30);
    // The next turn finds the compacted session and goes straight on.
    const r3 = run(model, opts([SYS, user("uno"), asst("ok"), user("tres")], { session: "ses_cw3" }));
    await agent.next("prompt", (e) => /tres/.test(e.text));
    await agent.chunk(sid, "listo");
    agent.endTurn(sid);
    assert.equal(textOf(await within(r3.done, 2000, "third turn")), "listo");
  } finally { done(); }
});
