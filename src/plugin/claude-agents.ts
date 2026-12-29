// The user's own Claude Code agents as OpenCode subagents. claude-agent-acp lists the agents it loads
// (discovery, the session's `agent` config option): the user's and the project's by file name, and the
// plugins' as `plugin:agent`. This module finds the file behind each listed name, in the config dir the
// agent itself uses, and reads its frontmatter and body.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

/** An agent name the ACP agent lists, with the description it gives (if any). */
export interface ListedAgent {
  name: string;
  description?: string;
}

/** An agent ready to register. `name` is the OpenCode id; `claudeName` is what Claude Code calls it. */
export interface ClaudeAgentDef {
  name: string;
  claudeName: string;
  description: string;
  prompt: string;
}

export interface AgentMarkdown {
  name?: string;
  description?: string;
  /** The body after the frontmatter: the agent's system prompt. */
  prompt: string;
}

/** A plugin installed for this config dir and working directory. `name` is the plugin's own name (its
 *  manifest's, else the part of its marketplace key before `@`): Claude Code calls its agents `name:agent`. */
export interface InstalledPlugin {
  name: string;
  agentsDir: string;
}

/** Frontmatter (`---` block; may be empty) and body of an agent file. Only `name` and `description` are
 *  read; the rest (`tools`, `model`, …) is ignored. */
const FRONTMATTER = /^﻿?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

export function parseAgentMarkdown(text: string): AgentMarkdown {
  const head = FRONTMATTER.exec(text);
  if (!head) return { prompt: text.trim() };
  const fields = frontmatterFields((head[1] ?? "").split(/\r?\n/));
  return { name: fields.name || undefined, description: fields.description || undefined, prompt: text.slice(head[0].length).trim() };
}

/** A YAML scalar's value: double quotes as JSON (`\n`, `\"`, `\u…`), single quotes with `''` for `'`. */
function quotedValue(raw: string): string | undefined {
  if (raw.length < 2) return undefined;
  if (raw.startsWith('"') && raw.endsWith('"')) {
    try {
      const value = JSON.parse(raw);
      return typeof value === "string" ? value : undefined;
    } catch {
      return raw.slice(1, -1);
    }
  }
  if (raw.startsWith("'") && raw.endsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
  return undefined;
}

/** `key: value` pairs. Handles quoted values, `|` / `>` block scalars, and plain scalars continued on
 *  indented lines (joined with a space, as YAML folds them). Anything else (lists, nesting) is ignored. */
function frontmatterFields(lines: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]);
    if (!m) continue;
    const raw = (m[2] ?? "").trim();
    if (/^[|>][-+]?$/.test(raw)) {
      const block: string[] = [];
      while (i + 1 < lines.length && (lines[i + 1] === "" || /^\s/.test(lines[i + 1]))) block.push(lines[++i].trim());
      out[m[1]] = raw.startsWith(">") ? block.filter(Boolean).join(" ") : block.join("\n").trim();
      continue;
    }
    const quoted = quotedValue(raw);
    if (quoted !== undefined) {
      out[m[1]] = quoted;
      continue;
    }
    const parts = raw ? [raw] : [];
    while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) parts.push(lines[++i].trim());
    out[m[1]] = parts.join(" ");
  }
  return out;
}

/** The description the OpenCode agent gets: the first paragraph before any `<example>` block, whitespace
 *  collapsed, at most `max` characters. (Every agent's description is listed in the subagent tool.) */
export function capDescription(text: string, max = 500): string {
  const example = text.search(/<example\b/i);
  const head = example >= 0 ? text.slice(0, example) : text;
  const flat = (head.trim().split(/\n\s*\n/)[0] ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 1).replace(/\s+\S*$/, "")}…`;
}

/** The OpenCode id of a Claude name: `plugin:agent` becomes `plugin-agent`. */
export function agentId(claudeName: string): string {
  return claudeName.replace(/:/g, "-");
}

/** The `.md` files under `dir`, recursively (depth-first, sorted). Skips dot dirs and node_modules; symlinks followed. */
export function markdownFiles(dir: string, maxDepth = 8): string[] {
  const out: string[] = [];
  const walk = (current: string, depth: number) => {
    for (const entry of sortedEntries(current)) {
      const path = join(current, entry.name);
      const kind = entryKind(entry, path);
      if (kind === "dir") {
        if (depth < maxDepth && !entry.name.startsWith(".") && entry.name !== "node_modules") walk(path, depth + 1);
      } else if (kind === "file" && entry.name.endsWith(".md")) {
        out.push(path);
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** The `.md` files directly in `dir` (a plugin's `agents/`). */
export function directMarkdownFiles(dir: string): string[] {
  return sortedEntries(dir)
    .filter((entry) => entry.name.endsWith(".md") && entryKind(entry, join(dir, entry.name)) === "file")
    .map((entry) => join(dir, entry.name));
}

function sortedEntries(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function entryKind(entry: { isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }, path: string): "dir" | "file" | undefined {
  if (!entry.isSymbolicLink()) return entry.isDirectory() ? "dir" : entry.isFile() ? "file" : undefined;
  try {
    const st = statSync(path);
    return st.isDirectory() ? "dir" : st.isFile() ? "file" : undefined;
  } catch {
    return undefined;
  }
}

export interface AgentSearch {
  /** Claude Code's config dir (see `claudeConfigDirOf`). */
  configDir: string;
  /** The working directory the discovery ran in: project agents live in its `.claude/agents` and its parents'. */
  cwd: string;
  /** The setting sources the agent is given (`user`, `project`, `local`). */
  sources: ReadonlyArray<string>;
}

/** The folder Claude Code sees when it is started in `dir`: its real path (links resolved). For one that
 *  is gone (a removed worktree, a path of another machine), its nearest parent that exists: no process
 *  starts there, and a parent sees the same project files. */
export function workingDirectory(dir: string): string {
  let at = resolve(dir);
  while (!isDirectory(at) && dirname(at) !== at) at = dirname(at);
  return realpathSync(at);
}

/** The project's `.claude` directories as seen from `cwd`, the nearest first. Claude Code's own rule: up to the
 *  root of the repository (all the way when there is none), never the home directory's, which is the user's. */
function projectDirs(cwd: string): string[] {
  const out: string[] = [];
  const home = resolve(homedir());
  for (let dir = resolve(cwd); dir !== home; dir = dirname(dir)) {
    const own = join(dir, ".claude");
    if (isDirectory(own)) out.push(own);
    const isRoot = existsSync(join(dir, ".git"));
    // A linked worktree whose root brings no agents gets the main checkout's.
    const main = isRoot && !isDirectory(join(own, "agents")) ? mainCheckout(dir) : undefined;
    if (main) out.push(join(main, ".claude"));
    if (isRoot || dirname(dir) === dir) break;
  }
  return out;
}

/** Where the repository of the linked worktree rooted at `root` keeps its own files: its main checkout, or the
 *  repository itself when it is bare. Undefined when `root` is no such worktree: `.git` is a directory in a main
 *  checkout, a submodule's names no common directory, and a worktree moved by hand is not where the repository
 *  has it. */
function mainCheckout(root: string): string | undefined {
  const pathIn = (dir: string, file: string) => resolve(dir, readFileSync(join(dir, file), "utf8").replace(/^gitdir:/, "").trim());
  try {
    const gitDir = pathIn(root, ".git");
    const common = pathIn(gitDir, "commondir");
    if (pathIn(gitDir, "gitdir") !== join(root, ".git")) return undefined;
    return basename(common) === ".git" ? dirname(common) : common;
  } catch {
    return undefined;
  }
}

/** The user's and the project's agent files, in Claude Code's precedence order (project, then user). A
 *  directory is searched only when its setting source is on, as the agent does. */
export function agentFiles(search: AgentSearch): string[] {
  const files: string[] = [];
  if (search.sources.includes("project"))
    for (const dir of projectDirs(search.cwd)) files.push(...markdownFiles(join(dir, "agents")));
  if (search.sources.includes("user")) files.push(...markdownFiles(join(search.configDir, "agents")));
  return files;
}

interface InstalledEntry {
  scope?: unknown;
  projectPath?: unknown;
  installPath?: unknown;
}

/** The plugins installed for `configDir` as seen from `cwd`, read from `<configDir>/plugins/installed_plugins.json`
 *  (version 2: `plugins["name@marketplace"]` is a list of `{ scope, projectPath?, installPath, … }`). A project or
 *  local install counts only for its own project. Per plugin, the project's install wins over the user's. Only
 *  the install directory is read: `installPath` is the versioned copy in use, the marketplace and cache are not. */
export function installedPlugins(configDir: string, cwd: string): InstalledPlugin[] {
  let raw: any;
  try {
    raw = JSON.parse(readFileSync(join(configDir, "plugins", "installed_plugins.json"), "utf8"));
  } catch {
    return [];
  }
  const registry = raw?.plugins && typeof raw.plugins === "object" ? raw.plugins : {};
  const here = resolve(cwd);
  const out: InstalledPlugin[] = [];
  for (const [key, value] of Object.entries<unknown>(registry)) {
    const entries = (Array.isArray(value) ? value : [value]) as InstalledEntry[];
    const usable = entries
      .filter((e) => e && typeof e.installPath === "string" && isDirectory(e.installPath))
      .filter((e) => (e.scope === "project" || e.scope === "local" ? typeof e.projectPath === "string" && resolve(e.projectPath) === here : true))
      .sort((a, b) => Number(b.scope === "project" || b.scope === "local") - Number(a.scope === "project" || a.scope === "local"));
    const entry = usable[0];
    if (!entry) continue;
    const installPath = entry.installPath as string;
    const name = manifestName(installPath) ?? key.split("@")[0];
    if (out.some((p) => p.name === name)) continue;
    out.push({ name, agentsDir: join(installPath, "agents") });
  }
  return out;
}

function manifestName(installPath: string): string | undefined {
  try {
    const manifest = JSON.parse(readFileSync(join(installPath, ".claude-plugin", "plugin.json"), "utf8"));
    return typeof manifest?.name === "string" && manifest.name ? manifest.name : undefined;
  } catch {
    return undefined;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** An OpenCode-safe id: letters, digits, `_`, `.` and `-`, starting with a letter or digit. */
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

/** `name → parsed file`, first file wins. A file is named by its frontmatter `name`, else its basename. */
function indexFiles(files: ReadonlyArray<string>, read: (file: string) => string): Map<string, AgentMarkdown> {
  const byName = new Map<string, AgentMarkdown>();
  for (const file of files) {
    let parsed: AgentMarkdown;
    try {
      parsed = parseAgentMarkdown(read(file));
    } catch {
      continue;
    }
    const name = parsed.name ?? basename(file, ".md");
    if (!byName.has(name)) byName.set(name, parsed);
  }
  return byName;
}

export interface AgentSourceFiles {
  /** User and project agent files (see `agentFiles`), in precedence order. */
  files: ReadonlyArray<string>;
  /** The installed plugins (see `installedPlugins`): their `plugin:agent` names resolve in their `agents/`. */
  plugins: ReadonlyArray<InstalledPlugin>;
}

/**
 * The agent definitions for the listed names. A plain name matches a user or project file (frontmatter `name`,
 * else file basename; the first file wins). A `plugin:agent` name matches `agent` in that plugin's `agents/`.
 * The frontmatter `description` wins over the listed one; both are capped (see `capDescription`). A name with no
 * file, an empty body or an id OpenCode can't take is returned in `missing`.
 */
export function resolveClaudeAgents(
  listed: ReadonlyArray<ListedAgent>,
  sources: AgentSourceFiles,
  read: (file: string) => string = (file) => readFileSync(file, "utf8"),
): { agents: ClaudeAgentDef[]; missing: string[] } {
  const userAgents = indexFiles(sources.files, read);
  const pluginAgents = new Map<string, Map<string, AgentMarkdown>>();
  const pluginAgentsOf = (plugin: InstalledPlugin) => {
    let index = pluginAgents.get(plugin.name);
    if (!index) {
      index = indexFiles(directMarkdownFiles(plugin.agentsDir), read);
      pluginAgents.set(plugin.name, index);
    }
    return index;
  };
  const agents: ClaudeAgentDef[] = [];
  const missing: string[] = [];
  for (const listedAgent of listed) {
    const claudeName = listedAgent.name;
    const colon = claudeName.indexOf(":");
    let hit: AgentMarkdown | undefined;
    if (colon > 0) {
      const plugin = sources.plugins.find((p) => p.name === claudeName.slice(0, colon));
      hit = plugin ? pluginAgentsOf(plugin).get(claudeName.slice(colon + 1)) : undefined;
    } else {
      hit = userAgents.get(claudeName);
    }
    const id = agentId(claudeName);
    if (!hit || !hit.prompt || !SAFE_ID.test(id)) {
      missing.push(claudeName);
      continue;
    }
    agents.push({
      name: id,
      claudeName,
      description: capDescription(hit.description || listedAgent.description || `Claude Code agent ${claudeName}`),
      prompt: hit.prompt,
    });
  }
  return { agents, missing };
}

/** mtime in ms of `path`, 0 when it doesn't exist. */
export function mtimeOf(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/** The plugins that the settings of a `.claude` directory turn on or off, and their agents with them. */
function pluginSettings(dir: string): unknown[] {
  return ["settings.json", "settings.local.json"].flatMap((file) => {
    try {
      return JSON.parse(readFileSync(join(dir, file), "utf8"))?.enabledPlugins ?? [];
    } catch {
      return [];
    }
  });
}

/**
 * What the custom-agent listing depends on, as a stamp: the config dir, the setting sources, the plugins and which are
 * on, whatever the project adds, and the mtimes of the places agents are added to (a new file changes its directory's
 * mtime, so it shows up without waiting for the cache TTL; nested directories are not watched). Not the cwd as such:
 * folders with nothing of their own get the same listing, and OpenCode makes a new one for every session without a
 * project. Also returns the installed plugins the listing resolves against.
 */
export function listingState(configDir: string, cwd: string, sources: ReadonlyArray<string>): { plugins: InstalledPlugin[]; stamp: string } {
  const plugins = installedPlugins(configDir, cwd);
  const pluginDirs = plugins.map((p) => p.agentsDir);
  // A `.claude` with no say in it is left out: Claude Code makes one to keep the permissions given in a folder.
  const project = projectDirs(cwd)
    .map((dir) => ({ dir, enabled: pluginSettings(dir) }))
    .filter(({ dir, enabled }) => enabled.length || isDirectory(join(dir, "agents")));
  const paths = [
    ...project.map(({ dir }) => join(dir, "agents")),
    join(configDir, "agents"),
    join(configDir, "plugins", "installed_plugins.json"),
    ...pluginDirs,
  ];
  return {
    plugins,
    stamp: JSON.stringify({ configDir, enabled: pluginSettings(configDir), project, sources: [...sources], plugins: pluginDirs, mtimes: paths.map(mtimeOf) }),
  };
}
