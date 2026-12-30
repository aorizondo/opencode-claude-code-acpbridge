// A stdio ACP agent for discovery tests: answers `initialize` and `session/new` only.
//   FAKE_CUSTOM_AGENTS  JSON array of {name, description?}: offered as the `agent` config option, but only
//                       when the session's `settingSources` (from `_meta.claudeCode.options`) include `user` or
//                       `project`, as claude-agent-acp does (omitted when none are offered).
//   FAKE_MODELS         JSON file with the models it offers, read per session: [{id, name?, description?}].
//   FAKE_CWD_LOG        file to append each session's `cwd` to, one per line.
//   FAKE_META_OUT       file to write the session's `_meta.claudeCode.options` (settingSources, settings) to.
//   FAKE_ENV_OUT        file to write the environment this process was spawned with to:
//                       { CLAUDE_CONFIG_DIR, CLAUDE_CODE_THINKING_DISPLAY } (null when unset).
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const custom = JSON.parse(process.env.FAKE_CUSTOM_AGENTS || "[]");

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id === undefined || !msg.method) return; // notifications and responses: nothing to answer
  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? 1,
        agentCapabilities: { promptCapabilities: {} },
        agentInfo: { name: "fake-claude-agent-acp", version: "0.112.0" },
      },
    });
    return;
  }
  if (msg.method === "session/new") {
    if (process.env.FAKE_CWD_LOG) appendFileSync(process.env.FAKE_CWD_LOG, `${msg.params?.cwd}\n`);
    if (process.env.FAKE_ENV_OUT) {
      writeFileSync(process.env.FAKE_ENV_OUT, JSON.stringify({
        CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR ?? null,
        CLAUDE_CODE_THINKING_DISPLAY: process.env.CLAUDE_CODE_THINKING_DISPLAY ?? null,
        CLAUDE_CODE_DISABLE_AUTO_MEMORY: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY ?? null,
      }));
    }
    const meta = msg.params?._meta?.claudeCode?.options ?? {};
    const sources = Array.isArray(meta.settingSources) ? meta.settingSources : [];
    if (process.env.FAKE_META_OUT) {
      writeFileSync(process.env.FAKE_META_OUT, JSON.stringify({ settingSources: sources, settings: meta.settings ?? null }));
    }
    const offered = sources.includes("user") || sources.includes("project") ? custom : [];
    const configOptions = offered.length
      ? [{
          id: "agent",
          name: "Agent",
          type: "select",
          currentValue: "default",
          options: [
            { value: "default", name: "Default", description: "Standard Claude Code agent" },
            ...offered.map((a) => ({ value: a.name, name: a.name, description: a.description })),
          ],
        }]
      : [];
    if (process.env.FAKE_MODELS) {
      const models = JSON.parse(readFileSync(process.env.FAKE_MODELS, "utf8"));
      configOptions.push({
        id: "model", name: "Model", type: "select", currentValue: models[0]?.id,
        options: models.map((m) => ({ value: m.id, name: m.name ?? m.id, description: m.description })),
      });
    }
    send({ id: msg.id, result: { sessionId: "fake-session", configOptions } });
    return;
  }
  send({ id: msg.id, error: { code: -32601, message: `method not found: ${msg.method}` } });
});
