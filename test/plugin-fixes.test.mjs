// Plugin regressions: titles from OpenCode's real title prompt, memory paths, the shared files
// (registry and caches) under several writers, the 1M-variant detection and the restart report.
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import "./helpers.mjs";

const { titleFrom, titleSource } = await import("../dist/plugin/index.js");
const { insideMemory } = await import("../dist/plugin/memory-access.js");
const { setLink, getLink } = await import("../dist/plugin/sessions.js");
const { writeCacheEntry, readCacheEntry, updateCacheEntry } = await import("../dist/plugin/cache.js");
const { buildModelsInfo } = await import("../dist/plugin/catalog-info.js");
const { renderRestart } = await import("../dist/plugin/restart-command.js");

const asUser = (text) => [{ role: "user", content: [{ type: "text", text }] }];

test("title: OpenCode's title prompt yields the user's words, never its framing", () => {
  const first = "Here is the first message of the conversation:\n\n<message>\nfix the login bug in auth.ts\n</message>\n\nReply with only the title.";
  assert.equal(titleFrom(asUser(first)), "fix the login bug in auth.ts");
  const retitle = "Here is the conversation so far:\n\n<conversation>\nOriginal request:\nfix login\n\nRecent conversation:\nUser: now add tests\n\nAssistant: done\n\nUser: deploy it to staging\n\nAssistant: ok\n</conversation>\n\nCurrent title: Fix login\nReply with only a different title.";
  assert.equal(titleFrom(asUser(retitle)), "deploy it to staging");
  assert.equal(titleSource("Here is the conversation so far:\n\n<conversation>\nOriginal request:\nrefactor the cache\n</conversation>"), "refactor the cache");
  // One recent turn: it follows the marker's own line break.
  assert.equal(titleSource("<conversation>\nOriginal request:\nfirst msg\n\nRecent conversation:\nUser: second msg\n\nAssistant: ok\n</conversation>"), "second msg");
  // "User:" lines pasted inside the original request are not turns.
  assert.equal(titleSource("<conversation>\nOriginal request:\nlog:\n\nUser: x\n</conversation>"), "log:\n\nUser: x");
  assert.equal(titleFrom(asUser("plain first message")), "plain first message");
});

test("memory access: a `..` or `.` slug is not a project's memory directory", () => {
  const root = "/home/u/.claude";
  assert.equal(insideMemory(`${root}/projects/-home-u-app/memory/MEMORY.md`, root), true);
  assert.equal(insideMemory(`${root}/projects/../memory/x.md`, root), false);
  assert.equal(insideMemory(`${root}/projects/./memory/x.md`, root), false);
  assert.equal(insideMemory(`${root}/projects/-home-u-app/memory/../../x`, root), false);
});

test("registry: a write keeps the links another process wrote meanwhile", () => {
  const file = join(homedir(), ".acp-model-provider", "sessions.json");
  setLink("ses_pf_a", "acp-a", 1);
  // Another OpenCode process adds its own link straight to the file.
  const all = JSON.parse(readFileSync(file, "utf8"));
  all.ses_pf_other = { acpSessionId: "acp-other", sentHistoryLen: 2, ts: Date.now() };
  writeFileSync(file, JSON.stringify(all));
  setLink("ses_pf_b", "acp-b", 1);
  assert.equal(getLink("ses_pf_other")?.acpSessionId, "acp-other");
  assert.equal(getLink("ses_pf_a")?.acpSessionId, "acp-a");
  assert.equal(getLink("ses_pf_b")?.acpSessionId, "acp-b");
});

test("cache: a corrupt entries file is rewritten instead of blocking every later write", () => {
  const dir = join(homedir(), ".acp-model-provider");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "pf-cache.json"), '{"entries": {"k": ');
  writeCacheEntry("pf-cache.json", "k", { v: 1 });
  assert.deepEqual(readCacheEntry("pf-cache.json", 60_000, "k"), { v: 1 });
  const merged = updateCacheEntry("pf-cache.json", "k", (prev) => ({ ...(prev ?? {}), w: 2 }));
  assert.deepEqual(merged, { v: 1, w: 2 });
  assert.deepEqual(readCacheEntry("pf-cache.json", 60_000, "k"), { v: 1, w: 2 });
});

test("catalog: only real 1M variants get the 1M window and the extra-usage label", () => {
  const models = buildModelsInfo(
    [{ id: "sonnet[1m]", name: "Sonnet 1M" }, { id: "claude-x-41m", name: "X" }, { id: "sonnet-1m", name: "S" }],
    {}, {}, "acp",
  );
  const byId = Object.fromEntries(models.map((m) => [String(m.id), m]));
  assert.equal(byId["sonnet[1m]"].limit.context, 1_000_000);
  assert.match(byId["sonnet[1m]"].name, /extra usage/);
  assert.equal(byId["claude-x-41m"].limit.context, 200_000);
  assert.doesNotMatch(byId["claude-x-41m"].name, /extra usage/);
  assert.equal(byId["sonnet-1m"].limit.context, 1_000_000);
});

test("restart report: an agent that failed to stop is reported next to the ones that did", () => {
  const text = renderRestart([{ hadProcess: true, sessions: 1, interrupted: 0, pid: 7 }], ["kill EPERM"]);
  assert.match(text, /pid 7/);
  assert.match(text, /Could not restart an agent: kill EPERM/);
  assert.match(renderRestart([], ["boom"]), /Could not restart an agent: boom/);
});

test("isolated config dir: CLAUDE_CONFIG_DIR already pointing at it never deletes the credentials", async () => {
  const { resolveConfigDir } = await import("../dist/acp/claude-config.js");
  const base = join(homedir(), ".acp-model-provider", "claude-config");
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, ".credentials.json"), '{"real":true}');
  const dir = resolveConfigDir({ configDir: "isolated" }, { CLAUDE_CONFIG_DIR: base }, {});
  assert.equal(dir, base);
  assert.equal(readFileSync(join(base, ".credentials.json"), "utf8"), '{"real":true}');
});

test("questionAnswer: the rendered answer is read even when tagged as JSON", async () => {
  const { questionAnswer } = await import("../dist/provider/model.js");
  const q = "Bash: ls";
  const rendered = `User has answered your questions: "${q}"="Allow once". You can now continue with the user's answers in mind.`;
  assert.equal(questionAnswer({ type: "json", value: rendered }, q), "Allow once");
});
