// Models that Claude Code runs although its last list leaves them out.
//
// It gets the list from Anthropic, and the same account can get a different one within the hour. While
// Opus 5.6 took over from 5.5 (December 2026) it was `claude-opus-5-6` in one, and what `opus` stands for
// in the other, which Claude Code hid from versions before 2.1.354. OpenCode's sessions on that id stopped
// with "Model unavailable", although Claude Code runs it all the same when asked for it. So an id that it
// listed, or ran, in the last two weeks stays in OpenCode's list.
import type { DiscoveredAgent, DiscoveredModel } from "./discover.js";

export interface KnownModel {
  name?: string;
  description?: string;
  /** When Claude Code last listed it or finished a turn on it. */
  seen: number;
}
export type KnownModels = Record<string, KnownModel>;

export const KNOWN_MODELS_FILE = "known-models.json";
/** Longer than such a change takes to reach everyone, its stable channel included; and a retired model
 *  doesn't linger. */
const KEEP_MS = 14 * 24 * 60 * 60 * 1000;

/** Open projects, told of every new answer about the agent's models (with the key of who was asked).
 *  Process-global: OpenCode loads a plugin from a local folder once per project, module state and all. */
const AGENT_LISTENERS = Symbol.for("opencode-claude-code-acpbridge.agentListeners");
export function agentListeners(): Set<(modelKey: string, agent: DiscoveredAgent) => void> {
  const g = globalThis as any;
  return (g[AGENT_LISTENERS] ??= new Set());
}

/** A model's own id. An alias (`opus`) is Claude Code's: one it stops offering stands for nothing. */
const isModelId = (id: string): boolean => id.startsWith("claude-");

const recent = (known: KnownModels | null, now: number) =>
  Object.entries(known ?? {}).filter(([, m]) => Math.abs(now - m?.seen) < KEEP_MS); // a clock set back leaves dates ahead

/** What is known once the `seen` models were listed, or ran, now. The others are kept while recent. */
export function rememberModels(known: KnownModels | null, seen: DiscoveredModel[], now = Date.now()): KnownModels {
  const next: KnownModels = Object.fromEntries(recent(known, now));
  for (const { id, name, description } of seen) {
    if (isModelId(id)) next[id] = { name: name ?? next[id]?.name, description: description ?? next[id]?.description, seen: now };
  }
  return next;
}

/** Claude Code's list, and after it the known models it left out. */
export function withKnownModels(listed: DiscoveredModel[], known: KnownModels | null, now = Date.now()): DiscoveredModel[] {
  const ids = new Set(listed.map((m) => m.id));
  return [...listed, ...recent(known, now).filter(([id]) => !ids.has(id)).map(([id, { name, description }]) => ({ id, name, description }))];
}
