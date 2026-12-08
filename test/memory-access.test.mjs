// Claude Code's memory directory: only `ask` → `allow`, only `external_directory`, only for
// requests that run on Claude Code, and only when every requested path is in a project's memory dir.
import { test } from "node:test";
import assert from "node:assert/strict";

const { applyMemoryAccess, insideMemory } = await import("../dist/plugin/memory-access.js");

const ROOT = "/home/u/.claude";
const claude = (event) => ["claude", "claude-plan"].includes(String(event.agent));
const run = (agent, action, resources, effect = "ask", isClaude = claude) => {
  const event = { agent, action, resources, effect };
  applyMemoryAccess(event, ROOT, isClaude);
  return event.effect;
};

test("memory: a project's memory directory and below", () => {
  assert.ok(insideMemory("/home/u/.claude/projects/-home-u-repo/memory/*", ROOT));
  assert.ok(insideMemory("/home/u/.claude/projects/-home-u-repo/memory", ROOT));
  assert.ok(insideMemory("/home/u/.claude/projects/-home-u-repo/memory/sub/*", ROOT));
  // the transcripts next to it, other config, `..` escapes: no
  assert.ok(!insideMemory("/home/u/.claude/projects/-home-u-repo/*", ROOT));
  assert.ok(!insideMemory("/home/u/.claude/*", ROOT));
  assert.ok(!insideMemory("/home/u/.claude/projects/-home-u-repo/memory/../../*", ROOT));
  assert.ok(!insideMemory("/home/u/.claude-other/projects/x/memory/*", ROOT));
});

test("memory: ask → allow for a Claude Code request, nothing else changes", () => {
  const mem = ["/home/u/.claude/projects/-home-u-repo/memory/*"];
  assert.equal(run("claude", "external_directory", mem), "allow");
  assert.equal(run("build", "external_directory", mem), "ask");
  assert.equal(run("claude", "external_directory", mem, "deny"), "deny");
  assert.equal(run("claude", "external_directory", [...mem, "/etc/*"]), "ask");
  assert.equal(run("claude", "edit", mem), "ask");
  assert.equal(run(undefined, "external_directory", mem), "ask");
});

test("memory: the predicate decides who counts (the session is on the provider, outside exclusive mode)", () => {
  const mem = ["/home/u/.claude/projects/-home-u-repo/memory/*"];
  const onProvider = (event) => event.sessionID === "ses_acp";
  const check = (sessionID, agent) => {
    const event = { sessionID, agent, action: "external_directory", resources: mem, effect: "ask" };
    applyMemoryAccess(event, ROOT, onProvider);
    return event.effect;
  };
  assert.equal(check("ses_acp", "build"), "allow");
  assert.equal(check("ses_other", "build"), "ask");
});
