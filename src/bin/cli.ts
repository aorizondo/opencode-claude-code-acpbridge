#!/usr/bin/env node
// `opencode-claude-code-acpbridge sync [agent-command]` — clear the discovery + models.dev
// caches (so the next OpenCode start re-discovers) and, if given the agent
// command, re-discover now and print the models + metadata that would be
// injected. The plugin auto-discovers on boot; use this to force a refresh
// after the agent adds/removes models or models.dev metadata changes.
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { discoverAgent } from "../plugin/discover.js";
import { loadAnthropicCatalog, buildModels } from "../plugin/catalog.js";
import { cacheKeys, writeCacheEntry } from "../plugin/cache.js";
import { KNOWN_MODELS_FILE } from "../plugin/known-models.js";
import { detectClaudeExecutable } from "../provider/factory.js";

const DIR = join(homedir(), ".acp-model-provider");

async function sync(command?: string): Promise<void> {
  for (const f of ["discovery.json", "models-dev.json", "custom-agents.json"]) {
    try { rmSync(join(DIR, f)); } catch { /* not present */ }
  }
  // Emptied, account by account: one without an entry gets the models that ran there (see `fromBefore` in index.ts).
  for (const account of new Set([...cacheKeys(KNOWN_MODELS_FILE), ...cacheKeys("context-windows.json")])) writeCacheEntry(KNOWN_MODELS_FILE, account, {});
  process.stdout.write("Cleared the discovery, catalog and custom-agents caches, and the models kept (next OpenCode start re-discovers).\n");

  command = command || process.env.ACP_COMMAND;
  if (!command) {
    process.stdout.write("Pass the agent command to preview models, e.g.\n  npx opencode-claude-code-acpbridge sync claude-agent-acp\n");
    return;
  }

  const claudeExecutable = process.env.CLAUDE_CODE_EXECUTABLE || detectClaudeExecutable();
  process.stdout.write(`Discovering from "${command}"…\n`);
  // The plugin's own default: Claude Code's config dir (`CLAUDE_CONFIG_DIR` or ~/.claude).
  const d = await discoverAgent({ command, claudeExecutable, claudeCode: {} });
  // An interactive command can wait for models.dev (≈7 MB) when every cached copy is old.
  const catalog = await loadAnthropicCatalog({ wait: true });
  const models = buildModels(d.models, d.promptCaps, catalog);

  process.stdout.write(`Agent ${d.agentVersion ?? "?"} — ${d.models.length} models:\n`);
  for (const [id, m] of Object.entries(models)) {
    process.stdout.write(
      `  ${id.padEnd(14)} ctx=${m.limit.context} out=${m.limit.output} cost=${m.cost.input}/${m.cost.output} in=[${m.modalities.input.join(",")}]\n`,
    );
  }
}

const cmd = process.argv[2];
if (cmd === "sync") {
  sync(process.argv[3]).catch((e) => {
    process.stderr.write(`sync failed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
} else {
  process.stdout.write("opencode-claude-code-acpbridge — usage:\n  npx opencode-claude-code-acpbridge sync [agent-command]   refresh model caches & preview\n");
  process.exit(cmd ? 1 : 0);
}
