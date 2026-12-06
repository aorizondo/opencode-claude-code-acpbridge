// Verifica si el system prompt REAL de OpenCode V2 activa el clasificador de Anthropic
// ("Third-party apps now draw from extra usage") según cómo llegue a Claude Code:
//   - control: el prompt crudo, con el preámbulo de <env>, como system prompt (sin saneado)
//   - replace: override con el prompt ya sin entorno (hook stripEnvironment)
//   - pointer: system fijo (base + puntero), el de OpenCode en el primer mensaje
//   - preset: línea base
// Entrada: un volcado del hook `context` ({ system: [{ text, metadata }] }), por defecto
// /tmp/opencode/system-dump.json. Una petición trivial por caso, con haiku por defecto.
import { readFileSync } from "node:fs";
import { createACPModelProvider } from "../dist/index.js";
import { ENV_DISCOVER } from "../dist/plugin/environment.js";
import { streamText } from "ai";

const dump = JSON.parse(readFileSync(process.env.DUMP || "/tmp/opencode/system-dump.json", "utf8"));
const stripped = dump.system.map((p) => p.text);
// El bloque tal como lo escribe OpenCode (packages/core/src/instructions/builtins.ts).
const envBlock = [
  "Here is some useful information about the environment you are running in:",
  "<env>",
  `  Working directory: ${process.cwd()}`,
  `  Workspace root folder: ${process.cwd()}`,
  "  Is directory a git repo: yes",
  `  Platform: ${process.platform}`,
  "  Prefer /tmp/opencode over generic system temporary directories such as /tmp; it is pre-created and approved for external access.",
  "</env>",
].join("\n");
const raw = stripped.map((t) => t.replace(ENV_DISCOVER, envBlock));
if (raw.join("") === stripped.join("")) console.log("⚠️  el volcado no contiene ENV_DISCOVER: control = mismo texto");

const CASES = {
  "control (crudo, sin sanear)": { system: [], claudeCode: { systemPromptMode: "preset", systemPrompt: raw.join("\n\n") } },
  "replace (sin entorno)":       { system: stripped, claudeCode: { systemPromptMode: "replace" } },
  "replace (crudo, saneado)":    { system: raw, claudeCode: { systemPromptMode: "replace" } },
  "pointer (sin entorno)":       { system: stripped, claudeCode: { systemPromptMode: "pointer" } },
  "preset (línea base)":         { system: stripped, claudeCode: { systemPromptMode: "preset" } },
};
const only = process.argv[2];
const EXTRA = /extra usage|overage|third-party|not.*your plan|draw from/i;

for (const [name, c] of Object.entries(CASES)) {
  if (only && !name.startsWith(only)) continue;
  const model = createACPModelProvider({
    command: process.env.ACP_COMMAND || "claude-agent-acp",
    claudeExecutable: process.env.CLAUDE_CODE_EXECUTABLE || "claude",
    claudeCode: { mode: "bypassPermissions", ...c.claudeCode },
  }).languageModel(process.env.VERIFY_MODEL || "haiku");
  try {
    let out = "", err = null, usage;
    const messages = [...c.system.map((content) => ({ role: "system", content })), { role: "user", content: "Responde solo: OK" }];
    for await (const p of streamText({ model, messages }).fullStream) {
      if (p.type === "text-delta") out += (p.delta ?? p.text ?? "");
      else if (p.type === "finish") usage = p.totalUsage ?? p.usage;
      else if (p.type === "error") { err = p.error; break; }
    }
    if (err) throw err;
    const sys = c.system.join("\n\n").length || c.claudeCode.systemPrompt?.length || 0;
    console.log(`✅ SUSCRIPCIÓN  ${name.padEnd(30)} → "${out.trim().slice(0, 20)}" (system ${sys} chars, in ${usage?.inputTokens ?? "?"} tok)`);
  } catch (e) {
    const m = String(e?.message ?? e);
    console.log(`${EXTRA.test(m) ? "💸 EXTRA USAGE" : "❌ ERROR      "} ${name.padEnd(30)} → ${m.slice(0, 120)}`);
  }
}
process.exit(0);
