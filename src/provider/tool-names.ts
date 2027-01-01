// OpenCode's tools reach Claude through the bridge's MCP host, so Claude Code names them
// `mcp__host__<tool>`. The prompts around them name them bare — OpenCode's own, an agent's, a
// plugin's, AGENTS.md, the tool descriptions, other models' turns — and a model that copies the
// bare name (`shell`, `hindsight_search_pages`) gets "No such tool available". What reaches Claude
// is rewritten to the names it really has, as the environment preamble is (see harness.ts). The
// rules hold for any prompt: they depend on the request's tool names, never on a known wording.

/** The MCP server the bridge serves OpenCode's tools from (`mcp__host__<tool>` in Claude Code). */
export const HOST_SERVER = "host";

/** Claude Code's name for one of those tools: it turns any character outside [A-Za-z0-9_-] into `_`. */
export function hostToolName(name: string): string {
  return `mcp__${HOST_SERVER}__${name.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** The names Claude may still call them by: bare, as in a skill, a file or an earlier turn, or as OpenCode's code mode
 *  has them (`tools.read`). Claude Code takes each for the tool it stands for (the SDK's `toolAliases`). */
export function toolAliases(names: readonly string[]): Record<string, string> {
  const aliases: Record<string, string> = {};
  for (const name of names) if (name && !name.startsWith("mcp__")) aliases[name] = aliases[`tools.${name}`] = hostToolName(name);
  return aliases;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const alternation = (list: string[]) => [...list].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
/** Fenced code blocks: examples, not instructions (split keeps them at the odd indices). */
const FENCE = /(```[\s\S]*?```|~~~[\s\S]*?~~~)/;

/**
 * `text` with the tools in `names` (the request's) named as Claude has them:
 *  - a name no prose uses — it has `_`, `-`, `.` or a digit (`hindsight_search_pages`) — wherever
 *    it stands on its own, fenced code included;
 *  - a plain word (`read`, `shell`) only where it is plainly the tool: in backticks, as a call
 *    (`read(`) or before "tool" ("the Read tool"). Prose ("they read:") is left as it is, and so
 *    are calls inside fenced code, which are examples (`def read(self)`).
 * A name already prefixed, or reached as a member (`tools.read`, `fs.read(`), is left alone.
 */
export function prefixToolNames(text: string, names: readonly string[]): string {
  if (!text || !names.length) return text;
  const plain = new Map<string, string>();
  const distinctive: string[] = [];
  for (const name of names) {
    if (!name || name.startsWith("mcp__")) continue;
    if (/^[A-Za-z]+$/.test(name)) plain.set(name.toLowerCase(), name);
    else distinctive.push(name);
  }
  const distinctRe = distinctive.length
    ? new RegExp(`(?<![\\w./-])(?:${alternation(distinctive)})(?![\\w-])`, "g")
    : null;
  const words = plain.size ? alternation([...plain.values()]) : "";
  const tickRe = words ? new RegExp(`\`(${words})\``, "gi") : null;
  const callRe = words ? new RegExp(`(?<![\\w.$/-])(${words})(?=\\()`, "gi") : null;
  const toolRe = words ? new RegExp(`(?<![\\w./-])(${words})(?=\\s+tool\\b)`, "gi") : null;
  const full = (word: string) => hostToolName(plain.get(word.toLowerCase()) ?? word);

  const parts = text.split(FENCE);
  for (let i = 0; i < parts.length; i++) {
    let part = parts[i];
    if (distinctRe) part = part.replace(distinctRe, (name) => hostToolName(name));
    if (i % 2 === 0 && words) {
      part = part
        .replace(tickRe!, (_m, word: string) => `\`${full(word)}\``)
        .replace(callRe!, (word: string) => full(word))
        .replace(toolRe!, (word: string) => full(word));
    }
    parts[i] = part;
  }
  return parts.join("");
}
