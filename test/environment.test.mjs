// OpenCode's environment block: its facts are replaced in the system prompt for every provider
// (the agent discovers them), its guidance lines are kept, and its working directory is handed to
// the session. The cwd comes from the `core/environment` metadata entry, or from the rendered block;
// a change message wins over both.
import { test } from "node:test";
import assert from "node:assert/strict";

const { rewriteEnvironment, ENV_DISCOVER, ENV_CHANGED } = await import("../dist/plugin/environment.js");

const TMP = "  Prefer /home/u/.tmp over generic system temporary directories such as /tmp; it is pre-created and approved for external access.";
const HEAD = "Here is some useful information about the environment you are running in:";
const ENV = `${HEAD}\n<env>\n  Working directory: /home/u/repo\n  Workspace root folder: /home/u/repo\n  Is directory a git repo: yes\n  Platform: linux\n${TMP}\n</env>`;
const MACHINE = `${HEAD}\n<env>\n  Working directory: machine:/srv/app\n  Machine: laptop\n  Commands and relative paths run on laptop, not on this server.\n  Platform: linux\n</env>`;
const CHANGE = (cwd) => `The environment you are running in is now:\n<env>\n  Working directory: ${cwd}\n  Platform: linux\n${TMP}\n</env>`;
const AGENT = { key: "core/agent", text: "You are a coding agent." };
const ENV_ENTRY = { key: "core/environment", text: ENV };

// what the block is replaced with: the instruction, then the guidance lines that were in it
const KEPT = `${ENV_DISCOVER}\n${TMP.trim()}`;
const MACHINE_KEPT = `${ENV_DISCOVER}\nMachine: laptop\nCommands and relative paths run on laptop, not on this server.`;
const CHANGED_KEPT = `${ENV_CHANGED}\n${TMP.trim()}`;

test("environment: metadata entry is replaced, guidance kept, cwd parsed, other entries intact", () => {
  const before = `Intro line.\n\n${ENV}\n\nOutro.`;
  const part = { text: before, metadata: { experimental: { instructions: [AGENT, ENV_ENTRY] } } };
  const event = { system: [part], messages: [] };

  assert.deepEqual(rewriteEnvironment(event, true), { cwd: "/home/u/repo", found: true });
  assert.equal(event.system[0].text, `Intro line.\n\n${KEPT}\n\nOutro.`);
  assert.ok(!event.system[0].text.includes("Working directory"));
  assert.ok(!event.system[0].text.includes("Platform"));
  assert.deepEqual(event.system[0].metadata.experimental.instructions, [AGENT, { key: "core/environment", text: KEPT }]);
  // the original part and its metadata are not mutated
  assert.equal(part.text, before);
  assert.equal(part.metadata.experimental.instructions[1].text, ENV);
});

test("environment: a paired machine keeps its machine notice and gives no cwd", () => {
  const part = { text: MACHINE, metadata: { experimental: { instructions: [{ key: "core/environment", text: MACHINE }] } } };
  const event = { system: [part], messages: [] };
  const out = rewriteEnvironment(event, true);
  assert.equal(out.cwd, undefined);
  assert.equal(out.found, true);
  assert.equal(event.system[0].text, MACHINE_KEPT);
  assert.equal(event.system[0].metadata.experimental.instructions[0].text, MACHINE_KEPT);
});

test("environment: a relative working directory gives no cwd, but the env is found", () => {
  const rel = ENV.replace("/home/u/repo", "repo");
  const event = { system: [{ text: rel, metadata: { experimental: { instructions: [{ key: "core/environment", text: rel }] } } }], messages: [] };
  const out = rewriteEnvironment(event, false);
  assert.equal(out.cwd, undefined);
  assert.equal(out.found, true);
});

test("environment: a change message is replaced and its cwd wins over the system part's", () => {
  const change = { role: "system", content: CHANGE("/tmp/other") };
  const joined = { role: "system", content: [{ type: "text", text: `${CHANGE("/tmp/third")}\n\nOther update` }] };
  const event = {
    system: [{ text: ENV, metadata: { experimental: { instructions: [ENV_ENTRY] } } }],
    messages: [{ role: "user", content: "hi" }, change, { role: "user", content: "next" }, joined],
  };

  assert.deepEqual(rewriteEnvironment(event, true), { cwd: "/tmp/third", found: true });
  assert.equal(event.messages[1].content, CHANGED_KEPT);
  assert.equal(event.messages[3].content[0].text, `${CHANGED_KEPT}\n\nOther update`);
  assert.equal(change.content, CHANGE("/tmp/other"));
  assert.equal(event.messages[0].content, "hi");
});

test("environment: a change to a paired machine clears the cwd but is found", () => {
  const event = {
    system: [{ text: ENV, metadata: { experimental: { instructions: [ENV_ENTRY] } } }],
    messages: [{ role: "system", content: CHANGE("machine:/srv/app") }],
  };
  const out = rewriteEnvironment(event, true);
  assert.equal(out.cwd, undefined);
  assert.equal(out.found, true);
});

test("environment: without metadata the rendered block is found in the text", () => {
  const event = { system: [{ text: `Intro\n${ENV}\nOutro` }], messages: [] };
  assert.deepEqual(rewriteEnvironment(event, true), { cwd: "/home/u/repo", found: true });
  assert.equal(event.system[0].text, `Intro\n${KEPT}\nOutro`);
});

test("environment: strip=false parses the cwd and leaves the text unchanged", () => {
  const part = { text: ENV, metadata: { experimental: { instructions: [ENV_ENTRY] } } };
  const change = { role: "system", content: CHANGE("/tmp/other") };
  const event = { system: [part], messages: [change] };

  assert.deepEqual(rewriteEnvironment(event, false), { cwd: "/tmp/other", found: true });
  assert.equal(event.system[0], part);
  assert.equal(event.system[0].text, ENV);
  assert.equal(event.system[0].metadata.experimental.instructions[0].text, ENV);
  assert.equal(event.messages[0].content, CHANGE("/tmp/other"));
});

test("environment: an event without environment is unchanged and not found", () => {
  const system = [{ text: "You are a coding agent." }];
  const messages = [{ role: "user", content: "hello" }, { role: "system", content: "Other rules." }];
  const event = { system: [...system], messages: [...messages] };

  const out = rewriteEnvironment(event, true);
  assert.equal(out.cwd, undefined);
  assert.equal(out.found, false);
  assert.deepEqual(event.system, system);
  assert.deepEqual(event.messages, messages);
  assert.equal(rewriteEnvironment({}, true).found, false);
  assert.equal(rewriteEnvironment({ system: "odd", messages: null }, true).found, false);
});
