// Verifies with the real agent that a side call (`/btw`, OpenCode's `session.generate`, or a compaction)
// is answered in a fork of the conversation's Claude Code session, whatever that session is doing:
//   1) while its turn waits for a tool of OpenCode's,
//   2) when that tool has returned and OpenCode compacts before the turn's next step, and
//   3) while it is writing its answer:
//      the fork knows the conversation, reads its prompt cache and runs nothing; the turn goes on.
//   4) Afterwards the conversation's session never saw the questions, and no copy of it is left.
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { createACPModelProvider } from "../dist/index.js";

const cwd = mkdtempSync(join(tmpdir(), "verify-side-")); // its own project directory in Claude Code
const PROJECTS = process.env.CLAUDE_PROJECTS || join(homedir(), ".claude", "projects");
const provider = createACPModelProvider({
  command: process.env.ACP_COMMAND || "claude-agent-acp",
  claudeExecutable: process.env.CLAUDE_CODE_EXECUTABLE || "claude",
  cwd,
  claudeCode: { systemPromptMode: "replace", settingSources: [], tools: [], historyMode: "v2" },
});
const model = provider.languageModel(process.env.VERIFY_MODEL || "haiku");
const OC = "verify-side-" + Date.now();
const WORD = "MANGO42";
const TOOLS = [{
  type: "function", name: "lookup", description: "Returns the value stored under a key.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
}];
// Long enough for the API to cache it (up to 4096 tokens at least, depending on the model).
const SYS = { role: "system", content: "You are a test agent. Follow the user's instructions to the letter.\n" +
  Array.from({ length: 400 }, (_, i) => `Reference line ${i + 1}: this text only fills the prompt cache.`).join("\n") };
const user = (text) => ({ role: "user", content: [{ type: "text", text }] });
const asst = (...content) => ({ role: "assistant", content });

/** One request; `onText` runs at its first text. */
async function run(requestKind, messages, onText) {
  const { stream } = await model.doStream({
    prompt: [SYS, ...messages], tools: TOOLS, providerOptions: { acp: { ocSession: OC, ocAgent: "build", requestKind } },
  });
  const r = { text: "", calls: [], cacheRead: 0, error: null };
  for await (const p of stream) {
    if (p.type === "text-delta") { r.text += p.delta; onText?.(); onText = undefined; }
    else if (p.type === "tool-call") r.calls.push(p);
    else if (p.type === "finish") r.cacheRead = p.usage?.inputTokens?.cacheRead ?? 0;
    else if (p.type === "error") r.error = String(p.error?.message ?? p.error);
  }
  return r;
}
const show = (label, r) => console.log(`--- ${label}\n${r.error ? `ERROR: ${r.error}` : r.text.trim().slice(0, 160)}${r.calls.length ? ` [calls: ${r.calls.map((c) => c.toolName)}]` : ""} (cache read: ${r.cacheRead})`);
/** Claude Code's project directory of this run's `cwd`. */
const project = () => {
  const dir = readdirSync(PROJECTS).find((d) => d.endsWith(basename(cwd).replace(/[^a-zA-Z0-9]/g, "-")));
  return dir && join(PROJECTS, dir);
};
const ASK = "SIDEQUESTION: which word did I ask you to remember? Reply with the word only.";

const checks = [];
try {
  const h1 = [user(`Remember this word: ${WORD}. Now call the lookup tool once with key "a", and then reply with exactly what it returned.`)];
  const t1 = await run("primary", h1);
  show("turn 1, up to its tool call", t1);
  const call = t1.calls[0];
  const b1 = await run("generate", [...h1, user(ASK)]);
  show("/btw while the turn waits for the tool", b1);
  checks.push(["/btw during a tool: knows the conversation", b1.text.includes(WORD) && !b1.calls.length]);
  checks.push(["/btw during a tool: reads its prompt cache", b1.cacheRead > 0]);

  const h2 = [...h1, asst({ type: "tool-call", toolCallId: call?.toolCallId, toolName: "lookup", input: { key: "a" } }),
    { role: "tool", content: [{ type: "tool-result", toolCallId: call?.toolCallId, toolName: "lookup", output: { type: "text", value: "VALUE-7" } }] }];
  const c = await run("compaction", [...h2, user("SIDEQUESTION: summarize the conversation above so another agent can go on with it, with every tool result word for word. Call no tools.")]);
  show("compaction before the turn's next step", c);
  checks.push(["compaction between two steps: knows what the tool returned", c.text.includes("VALUE-7") && !c.calls.length]);
  const t2 = await run("primary", h2);
  show("turn 1, with the tool's result", t2);
  checks.push(["the waiting turn got its result", t2.text.includes("VALUE-7")]);

  const h3 = [...h2, asst({ type: "text", text: t2.text }), user("Write the numbers from 1 to 200 separated by single spaces, and nothing else.")];
  let b2;
  const t3 = await run("primary", h3, () => { b2 = run("generate", [...h3, user(ASK)]); });
  b2 = await b2;
  show("/btw while the turn writes", b2);
  show("turn 2", t3);
  checks.push(["/btw during an answer: knows the conversation", b2.text.includes(WORD) && !b2.calls.length]);
  checks.push(["the answer being written is whole", /^1 2 3 [\d ]*199 200$/.test(t3.text.trim())]);

  await new Promise((r) => setTimeout(r, 2000)); // the forks are deleted in the background
  const left = readdirSync(project()).filter((f) => f.endsWith(".jsonl"));
  console.log(`--- transcripts left: ${left.join(", ")}`);
  checks.push(["no copy of the conversation is left", left.length === 1]);
  checks.push(["the conversation never saw the questions", !readFileSync(join(project(), left[0]), "utf8").includes("SIDEQUESTION")]);
} finally {
  await model.restart?.();
  for (const dir of [project(), cwd]) if (dir) rmSync(dir, { recursive: true });
}
console.log("");
for (const [name, ok] of checks) console.log(`${ok ? "OK  " : "FAIL"} ${name}`);
const pass = checks.length === 8 && checks.every(([, ok]) => ok);
console.log(`\n${pass ? "PASS" : "FAIL"}`);
process.exit(pass ? 0 : 1);
