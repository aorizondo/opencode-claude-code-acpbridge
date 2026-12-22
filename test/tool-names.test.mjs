// OpenCode's tools reach Claude as mcp__host__<tool>: what Claude reads names them that way too,
// whatever the prompt says — the system prompt, the tool descriptions and other models' calls in the
// history. A model that copied a bare name got "No such tool available" ("⚙ shell — failed").
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result } from "./helpers.mjs";

const { prefixToolNames, hostToolName } = await import("../dist/provider/tool-names.js");
const NAMES = ["shell", "read", "question", "hindsight_search_pages", "read_file"];
const schema = { type: "object", properties: {} };
const TOOLS = [
  { type: "function", name: "shell", description: "Run a command. Prefer the read tool over `cat`.", inputSchema: schema },
  { type: "function", name: "read", description: "Read a file.", inputSchema: schema },
  { type: "function", name: "hindsight_search_pages", description: "Search the pages.", inputSchema: schema },
];

async function reply(agent, sid, r, text = "ok") {
  await agent.chunk(sid, text);
  agent.endTurn(sid, { stopReason: "end_turn" });
  return r.done;
}

test("tool names: a distinctive name anywhere, a plain word only where it is plainly the tool", () => {
  const text = [
    "Call hindsight_search_pages(query) first; hindsight_search_pages again after.",
    "Use the shell tool to run commands and `read` before editing. The Read tool reads files.",
    "Run read(path) to open it; read_file is the other one.",
    "They read: shell commands are fine, and a question for you.",
    "In apex: tools.hindsight_search_pages(q) and fs.read(fd) stay; mcp__host__shell stays.",
    "```python\ndef read(self):\n    hindsight_search_pages(q)\n```",
  ].join("\n");
  const out = prefixToolNames(text, NAMES);
  assert.match(out, /Call mcp__host__hindsight_search_pages\(query\) first; mcp__host__hindsight_search_pages again after\./);
  assert.match(out, /Use the mcp__host__shell tool to run commands and `mcp__host__read` before editing\. The mcp__host__read tool reads files\./);
  assert.match(out, /Run mcp__host__read\(path\) to open it; mcp__host__read_file is the other one\./);
  assert.match(out, /They read: shell commands are fine, and a question for you\./, "prose is left as it is");
  assert.match(out, /tools\.hindsight_search_pages\(q\) and fs\.read\(fd\) stay; mcp__host__shell stays\./, "members and prefixed names stay");
  assert.match(out, /def read\(self\):\n {4}mcp__host__hindsight_search_pages\(q\)/, "fenced code: only distinctive names");
  assert.equal(prefixToolNames(out, NAMES), out, "idempotent");
  assert.equal(prefixToolNames("Use the edit tool.", NAMES), "Use the edit tool.", "only the request's tools");
  assert.equal(prefixToolNames("Use the shell tool.", []), "Use the shell tool.");
  assert.equal(hostToolName("apex.plan"), "mcp__host__apex_plan", "Claude Code's normalisation");
  assert.equal(prefixToolNames("call apex.plan now", ["apex.plan"]), "call mcp__host__apex_plan now");
});

test("replace: the system prompt and the tool descriptions name OpenCode's tools as Claude has them", async () => {
  const { agent, model, done } = setup({ claudeCode: { systemPromptMode: "replace" } });
  try {
    const system = "Use the shell tool; call hindsight_search_pages(query) first. They read: fine.";
    const r = run(model, opts([sys(system), user("hola")], { session: "ses_tn1", tools: TOOLS }));
    const ns = await agent.next("newSession");
    assert.equal(ns.meta.systemPrompt, "Use the mcp__host__shell tool; call mcp__host__hindsight_search_pages(query) first. They read: fine.");
    await agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    const listed = await agent.listTools(ns.sessionId);
    const shell = listed.tools.find((x) => x.name === "shell");
    assert.equal(shell.description, "Run a command. Prefer the mcp__host__read tool over `cat`.");
    await reply(agent, ns.sessionId, r);
  } finally { done(); }
});

test("pointer: the operator instructions name the tools as Claude has them", async () => {
  const { agent, model, done } = setup({ claudeCode: { systemPromptMode: "pointer" } });
  try {
    const r = run(model, opts([sys("Prefer the read tool."), user("hola")], { session: "ses_tn2", tools: TOOLS }));
    const ns = await agent.next("newSession");
    const p = await agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /<operator_instructions>\nPrefer the mcp__host__read tool\.\n<\/operator_instructions>/);
    await reply(agent, ns.sessionId, r);
  } finally { done(); }
});

test("history: another model's calls are replayed under the names Claude has", async () => {
  const { agent, model, done } = setup({ claudeCode: { systemPromptMode: "replace" } });
  try {
    const prompt = [
      sys("You are the build agent."),
      user("lista los ficheros"),
      asst(call("c1", "shell", { command: "ls" })),
      result("c1", "shell", "a.txt"),
      asst(call("c2", "grep", { pattern: "x" })),
      result("c2", "grep", "none"),
      asst("Hay un fichero."),
      user("sigue"),
    ];
    const r = run(model, opts(prompt, { session: "ses_tn3", tools: TOOLS }));
    const ns = await agent.next("newSession");
    const p = await agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /<tool_call name="mcp__host__shell">\{"command":"ls"\}<\/tool_call>/);
    assert.match(p.text, /<tool_result name="mcp__host__shell">a\.txt<\/tool_result>/);
    assert.match(p.text, /<tool_call name="grep">/, "a tool Claude doesn't have keeps its name");
    await reply(agent, ns.sessionId, r);
  } finally { done(); }
});
