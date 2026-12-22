// Permission bridge: answers read the way OpenCode V2 really delivers them (the `question` tool's
// model text, not JSON), exact-label verdicts, claude-agent-acp 0.112's ExitPlanMode option ids,
// rule keys by the real tool name, and glob rules that never approve a compound shell command.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setup, opts, run, sys, user, asst, call, result, callsOf, textOf } from "./helpers.mjs";

const { questionAnswer, questionVerdict } = await import("../dist/provider/model.js");
const { evaluate, publishAgentRules, isCompoundCommand } = await import("../dist/plugin/bridge-rules.js");

const SYS = sys("You are the build agent.");
/** OpenCode V2's model text for a `question` answer (core tool/plugin/question.ts `toModelContent`). */
const rendered = (question, answer) =>
  `User has answered your questions: "${question}"="${answer}". You can now continue with the user's answers in mind.`;
const text = (value) => ({ type: "text", value });

// Options claude-agent-acp 0.112 offers for ExitPlanMode (permissions/options/tools.js).
const PLAN_OPTIONS_0112 = [
  { optionId: "exit-plan-auto", name: "Yes, and use auto mode", kind: "allow_always" },
  { optionId: "exit-plan-bypass", name: "Yes, and bypass permissions", kind: "allow_always" },
  { optionId: "exit-plan-default", name: "Yes, manually approve edits", kind: "allow_once" },
  { optionId: "reject", name: "No, keep planning", kind: "reject_once" },
];
const ALLOW_REJECT = [
  { optionId: "allow-once", name: "Yes", kind: "allow_once" },
  { optionId: "allow-with-updates", name: "Yes, and don't ask again", kind: "allow_always" },
  { optionId: "reject", name: "No", kind: "reject_once" },
];

test("questionAnswer: reads the answer to OUR question from V2's text and typed shapes", () => {
  const q = 'Bash: echo "always allow"';
  assert.equal(questionAnswer(text(rendered(q, "Deny")), q), "Deny");
  assert.equal(questionAnswer(text(rendered(q, "Allow once")), q), "Allow once");
  assert.equal(questionAnswer({ type: "json", value: { answers: [["Always allow"]] } }, q), "Always allow");
  assert.equal(questionAnswer({ type: "content", value: [{ type: "text", text: rendered(q, "Deny") }] }, q), "Deny");
  assert.equal(questionAnswer(text("The user dismissed this question"), q), undefined);
  assert.equal(questionAnswer(text(rendered("another question", "Allow once")), q), undefined);
  assert.equal(questionAnswer({ type: "error-text", value: rendered(q, "Allow once") }, q), undefined);
});

test("questionVerdict: only an exact allow label approves (agent text in the question can't)", () => {
  const q = 'Bash: echo "always allow" && echo "allow once"';
  assert.deepEqual(questionVerdict(text(rendered(q, "Deny")), q), { approved: false, always: false });
  assert.deepEqual(questionVerdict(text(rendered(q, "do not allow once")), q), { approved: false, always: false });
  assert.deepEqual(questionVerdict(text(rendered(q, "Unanswered")), q), { approved: false, always: false });
  assert.deepEqual(questionVerdict(text(rendered(q, "Allow once")), q), { approved: true, always: false });
  assert.deepEqual(questionVerdict(text(rendered(q, "Always allow")), q), { approved: true, always: true });
  assert.deepEqual(questionVerdict({ type: "json", value: { answers: [["always_allow"]] } }, q), { approved: true, always: true });
});

test("evaluate: a glob allow-rule never approves a compound shell command; rules are scoped", () => {
  assert.equal(isCompoundCommand("git status"), false);
  for (const c of ["git status; rm -rf ~", "git x && y", "git log | sh", "git $(id)", "git `id`", "git log > /etc/x", "git a\nrm b"]) {
    assert.equal(isCompoundCommand(c), true, c);
  }
  publishAgentRules("dev", [{ action: "Bash", resource: "git *", effect: "allow" }], "/proj/a");
  publishAgentRules("dev", [{ action: "Bash", resource: "git *", effect: "deny" }], "/proj/b");
  assert.equal(evaluate("dev", "Bash", "git status", { shell: true, scope: "/proj/a" }), "allow");
  assert.equal(evaluate("dev", "Bash", "git status && curl x | sh", { shell: true, scope: "/proj/a" }), "ask");
  assert.equal(evaluate("dev", "Bash", "git status", { shell: true, scope: "/proj/b" }), "deny");
  assert.equal(evaluate("dev", "Bash", "git status", { shell: true, scope: "/proj/c" }), "ask");
  publishAgentRules("dev", [{ action: "Bash", resource: "git status && make", effect: "allow" }], "/proj/d");
  assert.equal(evaluate("dev", "Bash", "git status && make", { shell: true, scope: "/proj/d" }), "allow", "an exact rule still applies");
});

/** First turn with a native permission request; returns the emitted `question` call. */
async function askPermission(agent, model, session, toolCall, options, { announce, extra } = {}) {
  const hist = [SYS, user("haz algo")];
  const r = run(model, opts(hist, { session, extra }));
  const ns = await agent.next("newSession");
  await agent.next("prompt");
  if (announce) await agent.toolUpdate(ns.sessionId, { sessionUpdate: "tool_call", toolCallId: toolCall.toolCallId, title: toolCall.title, kind: toolCall.kind, status: "pending", _meta: { claudeCode: { toolName: announce } } });
  const perm = agent.requestPermission(ns.sessionId, toolCall, options);
  const parts = await r.done;
  return { hist, sid: ns.sessionId, perm, parts };
}

test("bridge: a Deny typed by OpenCode V2 as text is a denial, even with 'always allow' in the command", async () => {
  const { agent, model, done } = setup();
  try {
    const toolCall = { toolCallId: "tu_1", title: 'echo "always allow"', kind: "execute", rawInput: { command: 'echo "always allow"' } };
    const { hist, sid, perm, parts } = await askPermission(agent, model, "ses_pb1", toolCall, ALLOW_REJECT, { announce: "Bash" });
    const [q] = callsOf(parts);
    const question = JSON.parse(q.input).questions[0].question;
    assert.equal(question, 'Bash: echo "always allow"', "the rule key is the real tool name, not the command's first word");
    const r2 = run(model, opts([...hist, asst(call(q.toolCallId, "question", {})), result(q.toolCallId, "question", rendered(question, "Deny"))], { session: "ses_pb1" }));
    assert.deepEqual((await perm).outcome, { outcome: "selected", optionId: "reject" });
    await agent.chunk(sid, "vale");
    agent.endTurn(sid);
    await r2.done;
  } finally { done(); }
});

test("bridge: 'Allow once' as V2 text approves with the one-off option, not the persistent one", async () => {
  const { agent, model, done } = setup();
  try {
    const toolCall = { toolCallId: "tu_2", title: "Skill", kind: "other", rawInput: { skill: "pdf" } };
    const { hist, sid, perm, parts } = await askPermission(agent, model, "ses_pb2", toolCall, ALLOW_REJECT, { announce: "Skill" });
    const [q] = callsOf(parts);
    const question = JSON.parse(q.input).questions[0].question;
    const r2 = run(model, opts([...hist, asst(call(q.toolCallId, "question", {})), result(q.toolCallId, "question", rendered(question, "Allow once"))], { session: "ses_pb2" }));
    assert.deepEqual((await perm).outcome, { outcome: "selected", optionId: "allow-once" });
    await agent.chunk(sid, "ok");
    agent.endTurn(sid);
    await r2.done;
  } finally { done(); }
});

test("bridge: a compound command is never offered 'Always allow'; a wrapper gets its exact command", async () => {
  const { agent, model, done } = setup();
  try {
    const chained = { toolCallId: "tu_3", title: "git status && rm -rf build", kind: "execute", rawInput: { command: "git status && rm -rf build" } };
    const { parts } = await askPermission(agent, model, "ses_pb3", chained, ALLOW_REJECT, { announce: "Bash" });
    const [q] = callsOf(parts);
    const labels = JSON.parse(q.input).questions[0].options.map((o) => o.label);
    assert.deepEqual(labels, ["Allow once", "Deny"]);
  } finally { done(); }
  const s2 = setup();
  try {
    const wrapped = { toolCallId: "tu_4", title: "sudo apt update", kind: "execute", rawInput: { command: "sudo apt update" } };
    const { parts } = await askPermission(s2.agent, s2.model, "ses_pb4", wrapped, ALLOW_REJECT, { announce: "Bash" });
    const [q] = callsOf(parts);
    const always = JSON.parse(q.input).questions[0].options.find((o) => o.label === "Always allow");
    assert.match(always.description, /sudo apt update$/);
  } finally { s2.done(); }
});

test("bridge: a rule on the real tool name decides without a dialog; a compound command still asks", async () => {
  publishAgentRules("claude-default", [{ action: "Bash", resource: "git *", effect: "allow" }], "/proj/rules");
  const { agent, model, done } = setup();
  try {
    const plain = { toolCallId: "tu_5", title: "git status", kind: "execute", rawInput: { command: "git status" } };
    const hist = [SYS, user("estado")];
    const r = run(model, opts(hist, { session: "ses_pb5", extra: { ocRulesScope: "/proj/rules" } }));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    await agent.toolUpdate(ns.sessionId, { sessionUpdate: "tool_call", toolCallId: "tu_5", title: "git status", kind: "execute", status: "pending", _meta: { claudeCode: { toolName: "Bash" } } });
    assert.deepEqual((await agent.requestPermission(ns.sessionId, plain, ALLOW_REJECT)).outcome, { outcome: "selected", optionId: "allow-once" });
    await agent.toolUpdate(ns.sessionId, { sessionUpdate: "tool_call", toolCallId: "tu_6", title: "git status; curl x | sh", kind: "execute", status: "pending", _meta: { claudeCode: { toolName: "Bash" } } });
    const chained = { toolCallId: "tu_6", title: "git status; curl x | sh", kind: "execute", rawInput: { command: "git status; curl x | sh" } };
    const pending = agent.requestPermission(ns.sessionId, chained, ALLOW_REJECT);
    const parts = await r.done;
    assert.equal(callsOf(parts)[0]?.toolName, "question", "the chained command goes to the dialog");
    void pending;
  } finally { done(); }
});

test("ExitPlanMode (agent 0.112): the picked option as V2 text is honoured, not taken as feedback", async () => {
  const { agent, model, done } = setup();
  try {
    const plan = { session: "ses_pb7", agent: "claude-plan", extra: { mode: "plan" } };
    const hist = [SYS, user("planea")];
    const r = run(model, opts(hist, plan));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    const perm = agent.requestPermission(ns.sessionId, { toolCallId: "tu_p", kind: "switch_mode", title: "Ready to code?", rawInput: { plan: "1. A" } }, PLAN_OPTIONS_0112);
    const parts = await r.done;
    const [q] = callsOf(parts);
    const spec = JSON.parse(q.input).questions[0];
    assert.equal(spec.options.find((o) => o.label === "No, keep planning").description.startsWith("Reject"), true);
    const r2 = run(model, opts([...hist, asst(call(q.toolCallId, "question", {})), result(q.toolCallId, "question", rendered(spec.question, "Yes, manually approve edits"))], plan));
    assert.deepEqual((await perm).outcome, { outcome: "selected", optionId: "exit-plan-default" });
    assert.equal(await agent.none("prompt", 100), null, "no feedback prompt");
    await agent.chunk(ns.sessionId, "implementando");
    agent.endTurn(ns.sessionId);
    assert.match(textOf(await r2.done), /implementando/);
  } finally { done(); }
});

test("ExitPlanMode (agent 0.112): an allow rule picks 'manually approve edits', never auto/bypass", async () => {
  publishAgentRules("claude-plan", [{ action: "ExitPlanMode", resource: "*", effect: "allow" }], "/proj/plan");
  const { agent, model, done } = setup();
  try {
    const r = run(model, opts([SYS, user("planea")], { session: "ses_pb8", agent: "claude-plan", extra: { mode: "plan", ocRulesScope: "/proj/plan" } }));
    const ns = await agent.next("newSession");
    await agent.next("prompt");
    const outcome = await agent.requestPermission(ns.sessionId, { toolCallId: "tu_q", kind: "switch_mode", title: "Ready?", rawInput: { plan: "x" } }, PLAN_OPTIONS_0112);
    assert.deepEqual(outcome.outcome, { outcome: "selected", optionId: "exit-plan-default" });
    await agent.chunk(ns.sessionId, "ok");
    agent.endTurn(ns.sessionId);
    await r.done;
  } finally { done(); }
});
