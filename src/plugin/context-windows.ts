// Real context window of each Claude Code model.
//
// Neither the model name nor models.dev gives it: it depends on the account (1M entitlement), the
// CLI version and its env (`CLAUDE_CODE_DISABLE_1M_CONTEXT`). On a Max account in December 2026
// `haiku` runs with 1M while models.dev says 200k. `/context` is no source either: before a real
// request it answers with a provisional figure that changes from run to run. The authoritative one
// is `result.modelUsage[].contextWindow` of a finished turn, which claude-agent-acp forwards as the
// turn's last `usage_update.size`: the provider reports it (`contextWindowListeners`), and the plugin
// keeps it here and announces it to OpenCode.

/** Windows to announce: the learned ones, with the user's overrides on top. */
export function effectiveWindows(learned: Record<string, number> | null | undefined, overrides: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [id, v] of Object.entries(learned ?? {})) if (typeof v === "number" && v > 0) out[id] = v;
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    for (const [id, v] of Object.entries(overrides as Record<string, unknown>)) {
      if (typeof v === "number" && v > 0) out[id] = Math.round(v);
    }
  }
  return out;
}

/** The learned windows plus a report: whether `size` for `modelId` changes what is announced. */
export function learnWindow(
  learned: Record<string, number>,
  modelId: string,
  size: number,
  overrides: unknown,
): { learned: Record<string, number>; changed: boolean } {
  if (!(size > 0) || learned[modelId] === size) return { learned, changed: false };
  const next = { ...learned, [modelId]: size };
  const overridden = !!overrides && typeof overrides === "object" && typeof (overrides as any)[modelId] === "number";
  return { learned: next, changed: !overridden };
}
