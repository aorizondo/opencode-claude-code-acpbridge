// ACP layer and packaging: the options Claude Code really honours (skills, thinking), the isolated
// config dir's credentials, the MCP host when a runtime goes away or the host stops, log retention,
// and a CLI that runs without the OpenCode host's `@opencode/plugin`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import "./helpers.mjs";

const { buildClaudeCodeOptions, resolveConfigDir } = await import("../dist/acp/claude-config.js");
const { McpHost } = await import("../dist/acp/mcp-host.js");
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("nativeSkills list: the SDK's `skills` option with the user's skills loaded, hooks off", () => {
  const o = buildClaudeCodeOptions({ nativeSkills: ["pdf", "docx"] });
  assert.deepEqual(o.skills, ["pdf", "docx"]);
  assert.ok(o.settingSources.includes("user"));
  assert.equal(o.settings.disableAllHooks, true);
  assert.equal("skills" in o.settings, false, "not a Claude Code setting");
  assert.ok(o.tools.includes("Skill"));
  assert.equal(buildClaudeCodeOptions({ nativeSkills: true }).skills, undefined);
});

test("thinking: the default is left out when only the deprecated maxThinkingTokens is set", () => {
  assert.deepEqual(buildClaudeCodeOptions({}).thinking, { type: "adaptive", display: "summarized" });
  const legacy = buildClaudeCodeOptions({ maxThinkingTokens: 2000 });
  assert.equal(legacy.thinking, undefined);
  assert.equal(legacy.maxThinkingTokens, 2000);
  assert.deepEqual(buildClaudeCodeOptions({ thinking: { type: "disabled" }, maxThinkingTokens: 2000 }).thinking, { type: "disabled" });
});

test("isolated config dir: credentials come from CLAUDE_CONFIG_DIR when it is set", () => {
  const own = mkdtempSync(join(tmpdir(), "acp-own-config-"));
  writeFileSync(join(own, ".credentials.json"), "{}");
  const dir = resolveConfigDir({ configDir: "isolated" }, { CLAUDE_CONFIG_DIR: own }, {});
  assert.equal(readlinkSync(join(dir, ".credentials.json")), join(own, ".credentials.json"));
});

/** A raw runtime connection to the host: send JSON lines, read replies. */
async function runtimeSocket(host) {
  const port = Number(host.getServerConfig().env[0].value);
  const socket = connect({ host: "127.0.0.1", port });
  await new Promise((r) => socket.once("connect", r));
  return socket;
}

test("MCP host: a runtime that goes away ends its pending calls like a cancel", async () => {
  const host = new McpHost("host", "acp_t_");
  await host.start();
  try {
    const called = new Promise((r) => host.onToolCall(r));
    const cancelled = new Promise((r) => host.onToolCancelled(r));
    const socket = await runtimeSocket(host);
    socket.write(JSON.stringify({ id: 1, method: "callTool", params: { name: "read", args: {} } }) + "\n");
    const call = await called;
    socket.destroy();
    assert.equal(await Promise.race([cancelled, new Promise((r) => setTimeout(() => r("none"), 1000))]), call.toolCallId);
    assert.equal(host.resolveToolCall(call.toolCallId, { content: [] }), false, "nothing left to deliver to");
  } finally { host.stop(); }
});

test("MCP host: stop() releases a caller waiting for the tool list re-fetch", async () => {
  const host = new McpHost("host", "acp_u_");
  await host.start();
  const socket = await runtimeSocket(host);
  await new Promise((r) => setTimeout(r, 20));
  const t0 = Date.now();
  const fetched = host.notifyToolsChanged(3000);
  host.stop();
  assert.equal(await fetched, false);
  assert.ok(Date.now() - t0 < 500, "not the whole 3 s timeout");
  socket.destroy();
});

test("logs: files older than ACP_LOG_DAYS are removed, the rest kept", () => {
  const dir = mkdtempSync(join(tmpdir(), "acp-logs-"));
  writeFileSync(join(dir, "acp-20000101.log"), "old\n");
  writeFileSync(join(dir, "notes.txt"), "keep\n");
  execFileSync(process.execPath, ["--input-type=module", "-e",
    `const { toFile } = await import(${JSON.stringify(join(ROOT, "dist/log.js"))}); toFile("hello"); toFile("world");`,
  ], { env: { ...process.env, ACP_LOG: "1", ACP_LOG_DIR: dir, ACP_LOG_DAYS: "14" } });
  assert.equal(existsSync(join(dir, "acp-20000101.log")), false);
  assert.equal(existsSync(join(dir, "notes.txt")), true);
  const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  assert.match(readFileSync(join(dir, `acp-${today}.log`), "utf8"), /hello\n.*world/s, "in order");
});

test("CLI: its import graph never needs the OpenCode host's @opencode/plugin", () => {
  const seen = new Set();
  const bad = [];
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm)) {
      if (m[1].startsWith(".")) walk(resolve(dirname(file), m[1]));
      else if (m[1].startsWith("@opencode/plugin")) bad.push(`${file} → ${m[1]}`);
    }
  };
  walk(join(ROOT, "dist/bin/cli.js"));
  assert.deepEqual(bad, []);
  assert.ok(seen.size > 5);
});
