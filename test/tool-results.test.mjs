// OpenCode's tools as Claude Code gets them: their results whole, their pictures as theirs, their failures as failures,
// and under the names it may call them by.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, callsOf, textOf } from "./helpers.mjs";

const S = sys("You are the build agent.");
const PNG = "iVBORw0KGgo=", file = (mediaType, filename) => ({ type: "file", mediaType, data: PNG, filename });
/** How OpenCode sends the files a tool returned to this kind of provider. */
const MEDIA = "Attached media from tool result:", ASIDE = "Media attached in the following user message.";
let seq = 0;

/** A turn that calls `read`; `after(...)`: what OpenCode sends once it ran. Resolves to what Claude Code gets as its result. */
async function calling({ agent, claudeCode = { historyMode: "v2" } } = {}) {
  const s = setup({ claudeCode, agent }), session = `ses_tr${++seq}`, hist = [S, user("lee x")];
  const r = run(s.model, opts(hist, { session, extra: { requestKind: "primary" } }));
  const { sessionId: sid } = await s.agent.next("prompt");
  const pending = s.agent.callTool(sid, "read", { path: "x" });
  const [c] = callsOf(await r.done);
  hist.push(asst(call(c.toolCallId, "read", { path: "x" })));
  const after = async (output, ...messages) => {
    const next = run(s.model, opts([...hist, result(c.toolCallId, "read", output), ...messages], { session, extra: { requestKind: "primary" } }));
    return { got: await pending, next };
  };
  return { ...s, sid, session, after };
}

test("every tool is announced so that its result arrives whole and it is never left for later", async () => {
  const s = await calling();
  try {
    const { tools } = await s.agent.listTools(s.sid);
    assert.ok(tools.length > 1);
    for (const t of tools) assert.deepEqual(t._meta, { "anthropic/maxResultSizeChars": 500_000, "anthropic/alwaysLoad": true });
  } finally { s.done(); }
});

test("a failed tool is a failure for Claude too; one that prints the like is not", async () => {
  const failed = JSON.stringify({ error: { type: "tool.execution", message: "boom" }, content: [] });
  for (const [output, isError] of [[failed, true], [`${failed}\n`, true], ["all fine", undefined], [JSON.stringify({ error: { type: "x", message: "y" } }), undefined], [JSON.stringify({ error: { type: "x", message: "y" }, content: [], more: 1 }), undefined]]) {
    const s = await calling();
    try {
      const { got } = await s.after(output);
      assert.equal(got.isError, isError, output);
      assert.equal(got.content[0].text, output, "told as OpenCode tells it");
    } finally { s.done(); }
  }
});

test("a picture a tool returned is in its result, not in a message from the user", async () => {
  const s = await calling();
  try {
    const { got } = await s.after(ASIDE, user(MEDIA, file("image/png", "a.png"), file("image/jpeg", "b.jpg")));
    assert.deepEqual(got.content, [{ type: "image", data: PNG, mimeType: "image/png" }, { type: "image", data: PNG, mimeType: "image/jpeg" }]);
    assert.equal(await s.agent.none("prompt", 100), null, "nothing else is said");
  } finally { s.done(); }
});

test("what a result can't carry still goes in a message, and so does what the user says", async () => {
  const s = await calling();
  try {
    const { got } = await s.after(ASIDE, user(MEDIA, file("image/png", "a.png"), file("application/pdf", "b.pdf")), user("y otra cosa"));
    assert.deepEqual(got.content, [{ type: "text", text: ASIDE }, { type: "image", data: PNG, mimeType: "image/png" }]);
    const p = await s.agent.next("prompt");
    assert.deepEqual(p.blocks.map((b) => b.type), ["text", "resource", "text"]);
    assert.match(p.text, /y otra cosa/);
  } finally { s.done(); }
});

test("a message of the user's that only looks like one stays the user's", async () => {
  const s = await calling();
  try {
    const { got } = await s.after("texto", user("mira", file("image/png", "a.png")));
    assert.deepEqual(got.content, [{ type: "text", text: "texto" }]);
    assert.match((await s.agent.next("prompt")).text, /mira/);
  } finally { s.done(); }
});

test("a file inside a result is named, not dropped", async () => {
  const s = setup({ claudeCode: { historyMode: "v2" } });
  try {
    const out = s.model.toMcpResult({ type: "content", value: [{ type: "text", text: "hecho" }, { type: "image-data", data: PNG, mediaType: "image/png" }, { type: "file-data", data: PNG, mediaType: "text/csv", filename: "a.csv" }] });
    assert.deepEqual(out.content.map((c) => c.type), ["text", "image", "text"]);
    assert.match(out.content[2].text, /a\.csv, text\/csv/);
  } finally { s.done(); }
});

test("OpenCode's tools can be called by their bare names, and such a call shows as theirs", async () => {
  const s = await calling({ claudeCode: { historyMode: "v2", tools: ["bash"], options: { toolAliases: { mine: "mcp__x__y" } } } });
  try {
    const { toolAliases } = s.agent.log.find((e) => e.type === "newSession").meta.claudeCode.options;
    assert.equal(toolAliases.read, "mcp__host__read");
    assert.equal(toolAliases["tools.read"], "mcp__host__read");
    assert.equal(toolAliases.mine, "mcp__x__y", "the user's own stay");
    assert.equal(toolAliases.bash, undefined, "a native tool of that name is the one meant");
    const { next } = await s.after("CONTENIDO");
    await s.agent.toolUpdate(s.sid, { sessionUpdate: "tool_call_update", toolCallId: "toolu_1", title: "read", status: "completed", _meta: { claudeCode: { toolName: "read" } } });
    await s.agent.chunk(s.sid, "leído");
    s.agent.endTurn(s.sid);
    assert.equal(textOf(await next.done), "leído", "no line of its own, as for a native tool");
  } finally { s.done(); }
});
