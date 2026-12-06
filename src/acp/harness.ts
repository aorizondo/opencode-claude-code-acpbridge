// Fingerprints of other harnesses in a client's system prompt.
//
// Anthropic classifies a Claude Code session by its system prompt: one that
// reads like another harness is a "third-party app" and draws from extra usage
// ("API Error: 400 Third-party apps now draw from extra usage, not plan
// limits" on an account without it). Bisected on OpenCode V2's real 40 KB
// system prompt (2026-12-06): a single sentence — the one OpenCode introduces
// its <env> block with — was enough; the word "opencode", the tool list and
// the size were not. In `systemPromptMode: "pointer"` the client's text never
// reaches the session's system prompt (it travels in the first message), and in
// the other modes it does: either way the known fingerprints are rewritten
// wherever the client's system text goes.
//
// Add an entry when a new one is found: the pattern, and a neutral rewrite
// that keeps the meaning for the model.
const FINGERPRINTS: [RegExp, string][] = [
  // OpenCode's preamble to <env>.
  [/Here is some useful information about the environment you are running in:/g, "The user's environment (where tools run):"],
];

export function sanitizeHarnessText(text: string): string {
  let out = text;
  for (const [pattern, rewrite] of FINGERPRINTS) out = out.replace(pattern, rewrite);
  return out;
}

/** What reaches a live session when the client's system prompt changed. */
export function systemUpdate(before: string, after: string): string {
  if (before === after) return "";
  if (!after) return "<system-update>\nThe operator withdrew the instructions given earlier in this session; follow only the base ones.\n</system-update>";
  if (before && after.startsWith(before)) {
    return `<system-update>\nThe operator added these instructions for the rest of this session:\n${after.slice(before.length).trim()}\n</system-update>`;
  }
  return `<system-update>\nThe operator's instructions for this session changed. From now on they read:\n${after}\n</system-update>`;
}
