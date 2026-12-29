// The effort a turn asks for is the one it runs on. claude-agent-acp offers its `effort` option only
// for the models in Claude Code's own list; one newer than the installed version comes and goes from
// it (seen 2026-12-26…29: Opus 5.6 on Claude Code 2.1.352). Switched to such a model, a session loses
// the effort it had and refuses to take one ("Unknown config option: effort"), so Opus 5.6 `xhigh`
// ran at `medium`. The model and effort a process is started with hold on any model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, ACPModelView } from "./helpers.mjs";

const S = sys("S");
const NEW = "claude-opus-5-6"; // not in the list of this Claude Code
let seq = 0;

/** A conversation whose turns pick their model and effort (`undefined`: no variant). */
function conversation({ efforts = ["opus", "sonnet"], ...rest } = {}) {
  const { agent, model: core, done } = setup({ agent: { efforts }, ...rest });
  const session = `ses_effort_${++seq}`;
  const said = [];
  const ask = (text, model, effort) => {
    const prompt = [S, ...said, user(text)];
    said.push(user(text), asst("ok"));
    return run(new ACPModelView(core, model), opts(prompt, { session, extra: effort ? { effort } : {} }));
  };
  /** One whole turn → the prompt the agent got: `model`/`effort` it ran on, `text`, `sessionId`. */
  const turn = async (text, model, effort) => {
    const r = ask(text, model, effort);
    const p = await agent.next("prompt", (e) => e.text.includes(text));
    await agent.chunk(p.sessionId, "ok");
    agent.endTurn(p.sessionId);
    await r.done;
    return p;
  };
  const count = (type, pred = () => true) => agent.log.filter((e) => e.type === type && pred(e)).length;
  return { agent, core, session, ask, turn, count, done };
}
const on = (p) => `${p.model} ${p.effort}`;
const setsEffort = (e) => e.configId === "effort";

test("effort: a live session switched to a model Claude Code doesn't list runs at the effort asked for", async () => {
  for (const [before, after] of [["xhigh", "xhigh"], ["low", "xhigh"], [undefined, "high"]]) {
    const c = conversation();
    try {
      const first = await c.turn("uno", "opus", before);
      const second = await c.turn("dos", NEW, after);
      assert.equal(on(second), `${NEW} ${after}`, `${before} → ${after}`);
      assert.equal(second.sessionId, first.sessionId, "the same session, with its context");
      assert.doesNotMatch(second.text, /uno/, "nothing is replayed");
      assert.equal(on(await c.turn("tres", NEW, after)), `${NEW} ${after}`);
      assert.equal(c.count("resumeSession"), 1, "re-opened once, not every turn");
    } finally { c.done(); }
  }
});

test("effort: a session opened on an unlisted model already has it; nothing is re-opened or retried", async () => {
  const c = conversation();
  try {
    for (const text of ["uno", "dos", "tres"]) assert.equal(on(await c.turn(text, NEW, "xhigh")), `${NEW} xhigh`);
    assert.equal(c.count("newSession"), 1);
    assert.equal(c.count("resumeSession"), 0);
    assert.ok(c.count("setConfig", setsEffort) <= 1, "a refused option is not asked for on every turn");
  } finally { c.done(); }
});

test("effort: on an unlisted model it can be changed, and left", async () => {
  const c = conversation();
  try {
    assert.equal(on(await c.turn("uno", NEW, "xhigh")), `${NEW} xhigh`);
    assert.equal(on(await c.turn("dos", NEW, "low")), `${NEW} low`);
    assert.equal(on(await c.turn("tres", NEW)), `${NEW} medium`, "no variant: Claude Code's own effort");
    assert.equal(on(await c.turn("cuatro", "opus", "high")), "opus high", "back on a listed one");
    assert.equal(c.count("newSession"), 1);
  } finally { c.done(); }
});

test("effort: no variant means Claude Code's own effort, also in a session opened with one", async () => {
  const c = conversation();
  try {
    assert.equal(on(await c.turn("uno", "opus", "xhigh")), "opus xhigh");
    assert.equal(on(await c.turn("dos", "opus")), "opus medium");
    assert.equal(on(await c.turn("tres", "opus", "xhigh")), "opus xhigh");
    assert.equal(c.count("resumeSession"), 0, "a listed model takes it live");
  } finally { c.done(); }
});

test("effort: after Claude Code goes on with an unlisted model by itself, the next turn has its effort again", async () => {
  const c = conversation();
  try {
    const r = c.ask("uno", "opus", "max");
    const first = await c.agent.next("prompt");
    assert.equal(on(first), "opus max");
    await c.agent.modelSwitch(first.sessionId, "claude-opus-4-8"); // safeguards fallback
    await c.agent.chunk(first.sessionId, "ok");
    c.agent.endTurn(first.sessionId);
    await r.done;
    // OpenCode wasn't told (no listener here): it still asks for `opus`, and the session stays put.
    assert.equal(on(await c.turn("dos", "opus", "max")), "claude-opus-4-8 max");
    assert.equal(on(await c.turn("tres", "opus", "max")), "claude-opus-4-8 max");
    assert.equal(c.count("resumeSession"), 1);
    assert.equal(c.count("newSession"), 1);
  } finally { c.done(); }
});

test("effort: a model with no effort levels at all costs one re-opening, not one per turn", async () => {
  const c = conversation();
  try {
    await c.turn("uno", "opus", "xhigh");
    for (const text of ["dos", "tres", "cuatro"]) assert.equal((await c.turn(text, "claude-haiku-4-5", "xhigh")).model, "claude-haiku-4-5");
    assert.equal(c.count("resumeSession"), 1);
  } finally { c.done(); }
});

test("effort: a raw `options.effort` that wins over the variant doesn't re-open the session every turn", async () => {
  const c = conversation({ claudeCode: { options: { effort: "low" } } });
  try {
    await c.turn("uno", "opus", "xhigh");
    for (const text of ["dos", "tres"]) await c.turn(text, NEW, "xhigh");
    assert.ok(c.count("resumeSession") <= 1, `${c.count("resumeSession")} re-openings`);
  } finally { c.done(); }
});

test("effort: a side question runs on the model and effort it asks for", async () => {
  const c = conversation();
  try {
    await c.turn("uno", "opus", "low");
    const r = run(new ACPModelView(c.core, NEW), opts([S, user("uno"), asst("ok"), user("aparte")], {
      session: c.session, extra: { effort: "xhigh", requestKind: "generate" },
    }));
    const p = await c.agent.next("prompt", (e) => /aparte/.test(e.text));
    assert.equal(on(p), `${NEW} xhigh`);
    await c.agent.chunk(p.sessionId, "ok");
    c.agent.endTurn(p.sessionId);
    await r.done;
    assert.equal(on(await c.turn("dos", "opus", "low")), "opus low", "the conversation keeps its own");
  } finally { c.done(); }
});
