// Helpers to control the Claude Code ecosystem the ACP agent loads, and to give
// the agent an isolated config dir that still has auth (linked credentials) but
// none of the user's skills/agents/plugins/hooks. See `_meta.claudeCode.options`.
import { existsSync, mkdirSync, symlinkSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";
export type ClaudePermissionMode =
  | "default" | "acceptEdits" | "plan" | "dontAsk" | "auto" | "bypassPermissions";
export type ClaudeThinking =
  | { type: "adaptive"; display?: "summarized" | "omitted" }
  | { type: "enabled"; budgetTokens?: number; display?: "summarized" | "omitted" }
  | { type: "disabled" };

/**
 * Control over the Claude Code session, mapped 1:1 onto the agent's
 * `_meta.claudeCode.options` (the Claude Agent SDK `Options` type). Any field
 * not listed here can still be passed via `options`.
 */
export interface ClaudeCodeControl {
  /**
   * Config dir for the agent:
   *  - `false` (default): inherit the user's `~/.claude`. Sessions started from
   *    OpenCode land in `~/.claude/projects/…`, so they can be picked back up
   *    natively with `claude --resume <id>`. This does NOT pull in the user's
   *    ecosystem on its own — `settingSources`/`tools`/`strictMcpConfig` still
   *    govern what the agent loads; it only decides where its state lives.
   *  - `"isolated"`: a clean dir under `~/.acp-model-provider` with the user's
   *    `.credentials.json` symlinked in (auth without skills/agents/plugins).
   *    Sessions created there are invisible to `claude --resume`.
   *  - a path string: used as `CLAUDE_CONFIG_DIR` verbatim.
   */
  configDir?: string | "isolated" | false;
  /** Settings inheritance. Default `[]` (note: the ACP agent may force user/project/local). */
  settingSources?: Array<"user" | "project" | "local">;
  /** Built-in tools to expose. Default `[]` (none — OpenCode supplies the tools). */
  tools?: string[];
  disallowedTools?: string[];
  /**
   * Use ONLY the MCP servers passed explicitly (OpenCode's tool host), ignoring
   * every other source — the user's `.claude.json` AND the remote **claude.ai
   * connectors** (Gmail, Google Drive, Supabase, Notion, …) bound to the account.
   * Default `true`: part of the "clean brain" — without it the agent inherits the
   * account's connectors as extra tools. Set `false` to let those connectors through.
   */
  strictMcpConfig?: boolean;
  /** Auto-approved tools (no `requestPermission`). Default `["mcp__host"]`: OpenCode's own tools
   *  (served by the bridge's MCP server `host`) don't double-prompt — only NATIVE tools get
   *  bridged to OpenCode's `ask`. */
  allowedTools?: string[];

  // ---- native Claude Code ecosystem (composes tools/settingSources/agents) ----
  /** Native tools OpenCode doesn't cover (gap), e.g. `["NotebookEdit"]`. Added to `tools`. */
  nativeTools?: string[];
  /** MCP resource search (`ListMcpResources`, `ReadMcpResource`) — superior to OpenCode. */
  resourceSearch?: boolean;
  /** Native subagents (`Task`): `true` adds a general subagent that delegates to
   *  OpenCode's tools; a `Record` provides custom AgentDefinitions (merged into `agents`). */
  nativeSubagents?: boolean | Record<string, unknown>;
  /** Claude Code skills (adds `Skill`): `true` loads your skills (settingSources "user", hooks
   *  disabled; higher billing risk); a `string[]` loads them the same way but enables only the
   *  listed ones (the SDK's `skills` option: the others are hidden from the model and refused). */
  nativeSkills?: boolean | string[];
  /** Project memory: load CLAUDE.md/AGENTS.md of the cwd (settingSources "project"). */
  projectMemory?: boolean;
  /** Claude Code's auto memory: the `MEMORY.md` of `<configDir>/projects/<project>/memory/`, which Claude
   *  Code injects into every new session whatever the setting sources, and the files Claude keeps there.
   *  Off by default (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` in the agent's environment, unless that variable is
   *  already set); `true` leaves it to Claude Code. Applies to the agent process, so per-agent overrides
   *  don't change it. */
  autoMemory?: boolean;
  /** Let skills run shell via the native Bash tool (default off → they orchestrate
   *  through OpenCode's tools instead). */
  skillShell?: boolean;

  // ---- model & reasoning ----
  /** Model alias or id: `"opus"`/`"sonnet"`/`"haiku"`/`"opus[1m]"` or `"claude-opus-4-7"`, … */
  model?: string;
  /** Fallback model if the primary one fails. */
  fallbackModel?: string;
  /** Cognitive effort level. Unset = the agent's own default for the model. */
  effort?: ClaudeEffort;
  /**
   * Thinking/reasoning config. Default `{type:"adaptive", display:"summarized"}`
   * so thinking works on every current model AND the reasoning block shows in
   * OpenCode: Opus 4.7+ and the 5.x models accept only `"adaptive"` (`"enabled"` +
   * `budgetTokens` returns 400), and only emit `agent_thought_chunk`s — which the
   * provider maps to `reasoning-*` parts — when `display` is `"summarized"` (their
   * default is `"omitted"`, which thinks silently). Set `{type:"disabled"}` or
   * `display:"omitted"` to hide it; `{type:"enabled"}` forces thinking where supported.
   */
  thinking?: ClaudeThinking;
  /** @deprecated Use `thinking`. Max thinking tokens; applies only when `thinking` is not set
   *  (then the default adaptive `thinking` is left out, since the SDK prefers `thinking`). Opus 4.7+
   *  and the 5.x models reject a fixed budget. */
  maxThinkingTokens?: number;

  // ---- execution limits & mode ----
  /** Max conversation turns before stopping. */
  maxTurns?: number;
  /** Hard USD budget for the turn. */
  maxBudgetUsd?: number;
  /** Permission mode (note: the ACP agent may resolve this from settings). */
  permissionMode?: ClaudePermissionMode;
  /**
   * ACP session mode, applied at runtime via `setSessionMode` (e.g. `"plan"`,
   * `"bypassPermissions"`). Unlike `permissionMode` (which the ACP agent ignores
   * for the session mode), this actually switches the mode. Can be set per-call
   * through `providerOptions.acp.mode` (e.g. the `claude-plan` agent).
   */
  mode?: ClaudePermissionMode;

  // ---- system prompt ----
  /**
   * How OpenCode's system prompt is forwarded to the agent (via `_meta.systemPrompt`):
   *  - `"pointer"` (default): every session runs under ONE fixed system prompt —
   *    `basePrompt` plus a pointer (see base-prompt.ts) — so the sessions share one cache
   *    prefix and it stays on the **subscription**. OpenCode's whole system prompt travels in
   *    the first user message, inside `<operator_instructions>`; later changes arrive as
   *    `<system-update>` diffs. Full OpenCode fidelity.
   *  - `"preset"` (opt-out): ignore OpenCode's system; the agent uses only the
   *    `claude_code` preset. OpenCode's instructions never reach the agent, so it behaves as
   *    native Claude Code. Tools are still orchestrated via MCP. Subscription as well.
   *  - `"append"`: keep Claude Code's preset and append OpenCode's system (full
   *    OpenCode fidelity, but billed as **extra usage**).
   *  - `"replace"`: use OpenCode's system as the whole system prompt (also *extra usage*).
   */
  systemPromptMode?: "append" | "replace" | "preset" | "pointer";
  /**
   * The base of `systemPromptMode: "pointer"`'s fixed system prompt: Claude Code's own
   * instructions without what does not apply here. Default: `BASE_PROMPT`. `""` sends the
   * pointer alone.
   */
  basePrompt?: string;
  /**
   * Forward the FACTUAL part of OpenCode's system prompt (its `<env>` block —
   * working directory, workspace root, git, platform, date — and
   * `<available_references>`) to the agent as user context. Default `true`.
   *
   * Applies to `preset`, `append` and `replace` only: under `preset` the system prompt
   * itself never reaches the agent, so without this it works without knowing where it
   * is. Only factual blocks travel — never OpenCode's behavioural instructions — so this
   * keeps the session on the subscription. Sent in full once per session, then as deltas.
   * Under `pointer` the whole system prompt travels in the first message instead, `<env>`
   * included, so this is not used.
   */
  forwardEnvContext?: boolean;
  /**
   * Characters kept of each tool result produced by ANOTHER model when its turns are
   * caught up into this session (default 8000). Larger = the agent knows more of what
   * the other model saw after a model switch; smaller = cheaper catch-up.
   */
  catchupResultChars?: number;
  /**
   * How the provider recognises what the agent already knows of the history.
   *  - `"shadow"` (default): legacy per-message keys decide; the anchor fingerprint
   *    (user messages + tool-call ids) runs alongside and every disagreement is logged
   *    to ~/.acp-model-provider/logs — evidence before switching.
   *  - `"v2"`: anchors decide (immune to OpenCode re-rendering old assistant messages
   *    and to plugins tagging message text).
   *  - `"legacy"`: legacy only. Env override: `ACP_HISTORY_MODE`.
   */
  historyMode?: "legacy" | "shadow" | "v2";
  /**
   * OpenCode tools announced to the agent as read-only (MCP `readOnlyHint`), so Claude
   * Code issues several at once and they reach OpenCode in a single step, run in
   * parallel. Default: read, glob, grep, webfetch, websearch, skill, subagent.
   */
  parallelTools?: string[];
  /** How long (ms) a read-only call waits for parallel siblings. Default 40. */
  toolBatchMs?: number;
  /**
   * Context percentage at which Claude Code compacts its own session
   * (`CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`). Default 75: below OpenCode's threshold, so the
   * agent manages its context natively and OpenCode's compaction rarely runs. `0`
   * leaves Claude Code's default.
   */
  autoCompactPct?: number;
  /**
   * Which model writes the summary when OpenCode compacts a conversation. OpenCode's `compaction` agent can have a model
   * of its own, but each model has its own prompt cache: on another one the whole conversation is written again, hundreds
   * of thousands of tokens, instead of read.
   *  - `"conversation"` (default): the conversation's own model and effort, while its cache is alive; the one OpenCode
   *    asks for otherwise.
   *  - `"requested"`: always the one OpenCode asks for.
   */
  compactionModel?: "conversation" | "requested";
  /** How long a turn waits for a running native `/compact` (shown as progress) before cancelling
   *  it so the turn can go on. Default 600000 (10 min): a large session takes minutes to compact. */
  compactWaitMs?: number;
  /**
   * Native tool activity (Task/Agent, WebSearch, Skill, NotebookEdit…) written into the
   * answer as short text blocks, so it stays in OpenCode's history for any model that
   * continues the session. `"off"` hides it. Default `"text"`.
   */
  nativeActivity?: "text" | "off";
  /** Characters kept of a native Task/WebSearch/Skill result in that block. Default 2000. */
  nativeActivityChars?: number;
  /**
   * After a change of Claude account (`/login`, an account switcher), hand Claude the summaries of what it thought under
   * the other one: the thinking of the newest models only works in the account that produced it. Default true: the latest
   * ones, up to 200,000 characters. A number sets another cap; `false` hands over nothing.
   */
  carryReasoning?: boolean | number;
  /**
   * On a revert, fork the Claude Code session back to the point before the reverted
   * message (`resumeSessionAt`, located in the session transcript) instead of starting
   * a new session with a replay. Falls back to the replay when no checkpoint/fork is
   * possible. Default true; `false` disables it.
   */
  smartRevert?: boolean;
  /**
   * How smartRevert cuts the fork: `cursor` (ACP `cursorId`, claude-agent-acp ≥ 0.109, whose
   * fork copies the transcript with fresh uuids) or `resumeSessionAt` (older agents). Default
   * `auto`: by the version the agent reports.
   */
  smartRevertFork?: "auto" | "cursor" | "resumeSessionAt";
  /** Live conversations kept open (each is a Claude Code process). Default 6. */
  maxLiveSessions?: number;
  /** Compact the session from the bridge when Claude Code didn't at `autoCompactPct`
   *  (forks ignore the override). Default true. */
  selfCompact?: boolean;
  /** smartRevert: send a full replay as a hidden context-only turn followed by the prompt,
   *  so a revert to that prompt can fork instead of replaying again (default true). */
  splitReplay?: boolean;
  /** Smallest replay (chars) that is split (default 20000). */
  splitReplayMinChars?: number;
  /** Idle ms before a resumable session is closed (resumed on the next message). Default 15 min. */
  idleSessionTtlMs?: number;
  /** Same for OpenCode subagent sessions. Default 2 min. */
  childSessionTtlMs?: number;

  // ---- ecosystem ----
  /** Advanced override passed straight to `_meta.claudeCode.options.systemPrompt`. */
  systemPrompt?: unknown;
  agents?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
  mcpServers?: Record<string, unknown>;
  plugins?: unknown[];

  /** Extra passthrough merged into `_meta.claudeCode.options` (any other SDK Options field). */
  options?: Record<string, unknown>;
}

const ISOLATED_BASE = join(homedir(), ".acp-model-provider", "claude-config");

/** Create an isolated config dir with linked credentials (auth, no user ecosystem). The
 *  credentials come from the user's own config dir: `CLAUDE_CONFIG_DIR` when set, else `~/.claude`. */
export function prepareIsolatedConfigDir(dir: string = ISOLATED_BASE, sourceDir: string = join(homedir(), ".claude")): string {
  mkdirSync(dir, { recursive: true });
  const cred = join(sourceDir, ".credentials.json");
  const linked = join(dir, ".credentials.json");
  // `CLAUDE_CONFIG_DIR` already pointing at the isolated dir (a process started from inside one of
  // its sessions): its credentials are the real file — "re-linking" would delete them.
  try { if (realpathSync(sourceDir) === realpathSync(dir)) return dir; } catch { /* missing source: below */ }
  if (!existsSync(cred)) return dir;
  // `linked` debe ser un symlink a las credenciales VIVAS. El agente puede refrescar
  // el token OAuth reemplazando el symlink por un fichero regular (pronto obsoleto),
  // lo que desincroniza auth de ~/.claude y causa 401s en la siguiente ejecución.
  // Se asegura de forma atómica: intento directo de crear el symlink y solo ante
  // EEXIST se verifica el destino y se recrea si apunta mal. Sin ventana TOCTOU
  // entre comprobar y recrear donde otro proceso cuele un symlink.
  try {
    symlinkSync(cred, linked);
    return dir;
  } catch (e: any) {
    // Carrera u otro error al crear — si no es EEXIST no se rompe el arranque.
    if (e?.code !== "EEXIST") return dir;
  }
  // Ya existe algo en `linked`: solo se recrea si no es el symlink correcto.
  let linked_ok = false;
  try { linked_ok = lstatSync(linked).isSymbolicLink() && realpathSync(linked) === realpathSync(cred); } catch { linked_ok = false; }
  if (!linked_ok) {
    try { rmSync(linked, { force: true }); } catch { /* ignore */ }
    try { symlinkSync(cred, linked); } catch { /* carrera — ignora */ }
  }
  return dir;
}

/** Resolve the `CLAUDE_CONFIG_DIR` value (undefined ⇒ inherit ~/.claude, the default).
 *  Inheriting is what makes an OpenCode-started conversation resumable with
 *  `claude --resume`, and it also sidesteps the credential-symlink desync that
 *  the isolated dir needs to work around. */
export function resolveConfigDir(
  ctrl: ClaudeCodeControl,
  pluginEnv?: Record<string, string | undefined>,
  inherited: Record<string, string | undefined> = process.env,
): string | undefined {
  if (ctrl.configDir === undefined || ctrl.configDir === false) return undefined;
  if (ctrl.configDir === "isolated") {
    const own = nonEmpty(pluginEnv?.CLAUDE_CONFIG_DIR) || nonEmpty(inherited.CLAUDE_CONFIG_DIR) || join(homedir(), ".claude");
    return prepareIsolatedConfigDir(ISOLATED_BASE, own);
  }
  return ctrl.configDir;
}

const nonEmpty = (value: string | undefined): string | undefined => (value ? value : undefined);

/**
 * The Claude Code config dir the agent process ends up with, and so the one every file read by the
 * bridge (agents, plugins, memory, transcripts) must come from. Same precedence as the spawn env:
 * the `configDir` option (`"isolated"` → its prepared dir, a path → verbatim) wins; else
 * `CLAUDE_CONFIG_DIR` from the plugin's `env` option (which overrides the inherited environment);
 * else the inherited `CLAUDE_CONFIG_DIR`; else `~/.claude`. Empty values count as unset.
 */
export function claudeConfigDirOf(
  ctrl: ClaudeCodeControl,
  pluginEnv?: Record<string, string | undefined>,
  inherited: Record<string, string | undefined> = process.env,
): string {
  return resolveConfigDir(ctrl, pluginEnv, inherited) || nonEmpty(pluginEnv?.CLAUDE_CONFIG_DIR) || nonEmpty(inherited.CLAUDE_CONFIG_DIR) || join(homedir(), ".claude");
}

/** Claude Code's state file (the signed-in account, among other things): in the config dir when one is set, else in the
 *  home, next to `~/.claude`. Same precedence as `claudeConfigDirOf`. */
export function claudeStateFileOf(
  ctrl: ClaudeCodeControl,
  pluginEnv?: Record<string, string | undefined>,
  inherited: Record<string, string | undefined> = process.env,
): string {
  return join(resolveConfigDir(ctrl, pluginEnv, inherited) || nonEmpty(pluginEnv?.CLAUDE_CONFIG_DIR) || nonEmpty(inherited.CLAUDE_CONFIG_DIR) || homedir(), ".claude.json");
}

/**
 * The setting sources the custom-agent listing uses: the runtime's own, plus `user` and `project`. claude-agent-acp
 * lists the user's and the project's agents only while those sources are on, so the listing and the agent files
 * read for OpenCode subagents both use this set (the runtime sessions keep their own sources).
 */
export function listingSources(ctrl: ClaudeCodeControl): string[] {
  const base = (buildClaudeCodeOptions(ctrl).settingSources as string[] | undefined) ?? [];
  return [...new Set([...base, "user", "project"])];
}

/** Defaults for the agent process, applied unless the user set them (inherited env or the plugin's `env`). */
export function applyAgentEnvDefaults(env: Record<string, string>): void {
  const defaults: Record<string, string> = {
    // claude-agent-acp (dist/session-env.js) reads this: `summarized` makes the thinking block show in OpenCode.
    CLAUDE_CODE_THINKING_DISPLAY: "summarized",
    // OpenCode attaches the `@file`s of a message itself, by its own permissions: Claude Code would read them once more, by none.
    CLAUDE_CODE_DISABLE_FILE_MENTIONS: "1",
    // Images count by tokens, 25,000 per result unless told (text goes by `anthropic/maxResultSizeChars`).
    MAX_MCP_OUTPUT_TOKENS: "200000",
  };
  // How long an answer may take to BEGIN, however long it is then: 4 minutes, and 10 on the next try, unless told. It
  // takes under 30 s in 999 of 1000 requests, so what hasn't begun in two minutes is a connection that died. The
  // fallback waits for the whole answer before it begins. A gateway may do that too: its setup is the user's.
  if (!env.ANTHROPIC_BASE_URL) Object.assign(defaults, { API_TIMEOUT_MS: "120000", CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1" });
  for (const [key, value] of Object.entries(defaults)) if (!env[key]) env[key] = value;
}

/** Left out of what the agent inherits: each would win over the bridge, in every session. They come along when OpenCode is
 *  started from a shell that has them, or from inside Claude Code. In the plugin's `env` they are the user's choice. */
const NOT_INHERITED = new Set([
  "CLAUDE_CODE_EFFORT_LEVEL", // the effort picked in OpenCode
  "CLAUDE_CODE_SIMPLE", // no subscription login
  "MCP_TOOL_TIMEOUT", // cuts OpenCode's tools short: a subagent, a question to the user
]);

/**
 * The environment of every agent process the bridge spawns (runtime, discovery, the session helpers). One
 * builder for all of them, so the bridge's own readers and the spawned agent can't disagree: the inherited
 * env, then the plugin's `env` over it (empty values count as unset, so they never hide an inherited value),
 * `CLAUDE_CODE_EXECUTABLE`, `CLAUDE_CONFIG_DIR` exactly as `claudeConfigDirOf` resolves it (left unset when
 * nothing sets it: the agent then uses `~/.claude` itself), Claude Code's auto memory off unless
 * `autoMemory`, and the defaults.
 */
export function agentEnv(opts: {
  ctrl: ClaudeCodeControl;
  pluginEnv?: Record<string, string | undefined>;
  inherited?: Record<string, string | undefined>;
  claudeExecutable?: string;
  streamCloseTimeoutMs?: number;
}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(opts.inherited ?? process.env)) if (value && !NOT_INHERITED.has(key)) env[key] = value;
  for (const [key, value] of Object.entries(opts.pluginEnv ?? {})) if (value) env[key] = value;
  if (opts.claudeExecutable) env.CLAUDE_CODE_EXECUTABLE = opts.claudeExecutable;
  const configDir = resolveConfigDir(opts.ctrl, opts.pluginEnv, opts.inherited ?? process.env);
  if (configDir) env.CLAUDE_CONFIG_DIR = configDir;
  if (opts.streamCloseTimeoutMs) env.CLAUDE_CODE_STREAM_CLOSE_TIMEOUT = String(opts.streamCloseTimeoutMs);
  // Claude Code injects its auto memory into every session even with no setting sources (the clean brain):
  // off unless asked for. A value set in the environment, either way, is the user's.
  if (opts.ctrl.autoMemory !== true && !env.CLAUDE_CODE_DISABLE_AUTO_MEMORY) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  applyAgentEnvDefaults(env);
  return env;
}

/** General subagent that completes a delegated task using the AVAILABLE tools
 *  (OpenCode's, inherited from the parent) — keeps subagent work orchestrated and
 *  permission-bridged instead of assuming native shell/file access. */
const DEFAULT_SUBAGENT = {
  description:
    "General subagent for quick, self-contained tasks using the available tools. For substantial work prefer " +
    "OpenCode's `subagent` tool, whose result stays in the conversation shared with other models.",
  prompt:
    "You are a focused subagent. Use the tools available to you to complete the delegated task. " +
    "Tool execution is orchestrated by OpenCode and may prompt the user for permission — do not assume " +
    "unrestricted native shell or file access.",
};

/** Build `_meta.claudeCode.options`: "clean brain" by default, plus any reactivated
 *  native features (skills/subagents/resource-search/memory/tools) composed in. A
 *  raw override (ctrl.tools / ctrl.settingSources) still wins; with every toggle off
 *  the result is the unchanged clean brain (`{tools:[], settingSources:[]}`, idle
 *  compaction off). */
export function buildClaudeCodeOptions(ctrl: ClaudeCodeControl): Record<string, unknown> {
  const toolSet = new Set<string>(ctrl.nativeTools ?? []);
  const sourceSet = new Set<"user" | "project" | "local">();
  let settings: Record<string, unknown> | undefined;
  let skillList: string[] | undefined;
  let agents = ctrl.agents ? { ...ctrl.agents } : undefined;

  if (ctrl.resourceSearch) { toolSet.add("ListMcpResources"); toolSet.add("ReadMcpResource"); }
  if (ctrl.nativeSubagents) {
    toolSet.add("Task");
    agents = ctrl.nativeSubagents === true
      ? { ...(agents ?? {}), general: DEFAULT_SUBAGENT }
      : { ...(agents ?? {}), ...(ctrl.nativeSubagents as Record<string, unknown>) };
  }
  if (ctrl.nativeSkills) {
    toolSet.add("Skill");
    if (ctrl.skillShell) toolSet.add("Bash"); // shell skills need the native Bash tool
    // Load ~/.claude/skills (and agents) but DISABLE the user's hooks — keeps the
    // skills' power without letting arbitrary lifecycle hooks "break" anything.
    sourceSet.add("user");
    settings = { ...(settings ?? {}), disableAllHooks: true };
    // A list enables only those skills: the SDK's own `skills` option (a `skills` key inside
    // `settings` is not a setting Claude Code knows, so the list used to do nothing).
    if (Array.isArray(ctrl.nativeSkills)) skillList = ctrl.nativeSkills;
  }
  if (ctrl.projectMemory) sourceSet.add("project");
  // No compaction while idle: Claude Code runs it as a turn of its own that no prompt
  // reads, and claude-agent-acp then ends the NEXT prompt on that turn's `idle`.
  settings = { ...(settings ?? {}), idleCompaction: false };

  const o: Record<string, unknown> = {
    tools: ctrl.tools ?? [...toolSet],
    settingSources: ctrl.settingSources ?? [...sourceSet],
    // Clean brain: ignore the account's claude.ai connectors and any .claude.json
    // MCP servers — only OpenCode's tool host (passed via mcpServers) gets through.
    strictMcpConfig: ctrl.strictMcpConfig ?? true,
  };
  const set = (k: string, v: unknown) => { if (v !== undefined) o[k] = v; };
  // OpenCode runs (and permission-checks) its own tools: auto-allow them on the agent
  // side for EVERY agent, not just ours — a subagent inheriting this model used to
  // double-prompt, or have every tool denied when it lacks `question`.
  set("allowedTools", ctrl.allowedTools ?? ["mcp__host"]);
  set("disallowedTools", ctrl.disallowedTools);
  set("model", ctrl.model);
  set("fallbackModel", ctrl.fallbackModel);
  set("effort", ctrl.effort);
  // Default to summarized adaptive thinking: adaptive is the only mode on Opus 4.7+ and
  // the 5.x models (`enabled` + budgetTokens is rejected there), and they omit the
  // reasoning block unless `display` is "summarized".
  // An explicit (deprecated) `maxThinkingTokens` without `thinking` is honoured: the SDK ignores it
  // whenever `thinking` is set, so the default is left out then.
  set("thinking", ctrl.thinking ?? (ctrl.maxThinkingTokens === undefined ? { type: "adaptive", display: "summarized" } : undefined));
  set("maxThinkingTokens", ctrl.maxThinkingTokens);
  set("skills", skillList);
  set("maxTurns", ctrl.maxTurns);
  set("maxBudgetUsd", ctrl.maxBudgetUsd);
  set("permissionMode", ctrl.permissionMode);
  set("systemPrompt", ctrl.systemPrompt);
  set("agents", agents);
  if (settings) set("settings", settings);
  set("hooks", ctrl.hooks);
  set("mcpServers", ctrl.mcpServers);
  set("plugins", ctrl.plugins);
  return { ...o, ...(ctrl.options ?? {}) };
}
