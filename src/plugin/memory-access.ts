// Claude Code's own memory without a permission prompt. Its auto memory lives in
// `<configDir>/projects/<cwd as slug>/memory/` (MEMORY.md plus one file per memory), and
// under the bridge Claude reads and writes it with OpenCode's tools — the native ones are
// off — so every access asked for `external_directory`. This is the rule that allows it.
//
// A `permission.evaluate` hook rather than a rule in each agent: OpenCode evaluates the
// configured denies first, so a deny of the user's still wins and only `ask` becomes
// `allow`. It applies only to requests that run on Claude Code (see index.ts for who counts).
import { join } from "node:path";
import { claudeConfigDirOf, type ClaudeCodeControl } from "../acp/claude-config.js";

const slash = (value: string) => value.replaceAll("\\", "/");

/** Claude Code's config directory as the agent processes see it (one resolver for every reader). */
export function claudeConfigRoot(ctrl: ClaudeCodeControl, pluginEnv?: Record<string, string | undefined>): string {
  return slash(claudeConfigDirOf(ctrl, pluginEnv)).replace(/\/+$/, "");
}

/** An `external_directory` resource inside one project's memory directory:
 *  `<root>/projects/<slug>/memory`, `…/memory/*` or deeper. The slug is one path segment. */
export function insideMemory(resource: string, root: string): boolean {
  const prefix = `${root}/projects/`;
  const r = slash(resource);
  if (!r.startsWith(prefix)) return false;
  const [slug, dir, ...rest] = r.slice(prefix.length).split("/");
  // `..`/`.` as the slug would leave `projects/` (`<root>/projects/../memory` is `<root>/memory`).
  return !!slug && slug !== ".." && slug !== "." && dir === "memory" && !rest.some((part) => part === "..");
}

export interface MemoryEvaluation {
  readonly sessionID?: string;
  readonly agent?: string;
  readonly action: string;
  readonly resources: ReadonlyArray<string>;
  effect: "allow" | "deny" | "ask";
}

/** `ask` → `allow` when the request runs on Claude Code (`isClaude`) and asks only for its memory directory. */
export function applyMemoryAccess(event: MemoryEvaluation, root: string, isClaude: (event: MemoryEvaluation) => boolean): boolean {
  if (event.effect !== "ask" || event.action !== "external_directory") return false;
  if (!isClaude(event)) return false;
  if (event.resources.length === 0 || !event.resources.every((resource) => insideMemory(resource, root))) return false;
  event.effect = "allow";
  return true;
}
