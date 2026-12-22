import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user } from "./helpers.mjs";

const { effectiveWindows } = await import("../dist/plugin/context-windows.js");
const { contextWindowListeners } = await import("../dist/provider/model.js");

test("effectiveWindows: user overrides win, junk ignored", () => {
  assert.deepEqual(effectiveWindows({ sonnet: 1_000_000, opus: 1_000_000, bad: -1 }, { sonnet: 200_000, x: "y", neg: -1 }), { sonnet: 200_000, opus: 1_000_000 });
  assert.deepEqual(effectiveWindows(null, true), {});
});

test("provider: a finished turn reports the agent's window for the OpenCode model", async () => {
  const { agent, model, done } = setup({ modelId: "haiku" });
  const seen = [];
  const fn = (id, size) => seen.push([id, size]);
  contextWindowListeners().add(fn);
  try {
    const r = run(model, opts([sys("S"), user("hola")], { session: "ses_cw" }));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    await agent.usage(ns.sessionId, 1234, 1_000_000);
    await agent.chunk(ns.sessionId, "ok");
    agent.endTurn(ns.sessionId);
    await r.done;
    assert.deepEqual(seen, [["haiku", 1_000_000]]);
    // A turn whose prompt got no size update reports nothing (a seed/placeholder is not a figure).
    const r2 = run(model, opts([sys("S"), user("hola"), { role: "assistant", content: [{ type: "text", text: "ok" }] }, user("otra")], { session: "ses_cw" }));
    await agent.next("prompt", (e) => /otra/.test(e.text));
    await agent.chunk(ns.sessionId, "vale");
    agent.endTurn(ns.sessionId);
    await r2.done;
    assert.equal(seen.length, 1);
  } finally { contextWindowListeners().delete(fn); done(); }
});
