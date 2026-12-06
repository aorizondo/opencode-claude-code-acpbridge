// OpenCode writes the environment into the system prompt (`<env>`: working directory, workspace,
// platform, git status…) and again as a system message whenever it changes. Claude Code keeps its
// own cwd, so those facts only add stale data. This module replaces the block for every provider
// with an instruction to discover the environment with tools, keeping the guidance lines of the
// block (temporary directory, paired machine). The working directory it contains is returned, so
// the plugin can start the Claude Code session there.
import { isAbsolute } from "node:path";

/** Replaces the environment block of the system prompt. */
export const ENV_DISCOVER = "The details of the environment (working directory, workspace root, operating system, git status) are not listed in these instructions. When a task depends on them, find them out with your tools (for example `pwd`, `git rev-parse --show-toplevel`, `uname -a`, `git status`) instead of assuming them.";
/** Replaces a system message announcing that the environment changed. */
export const ENV_CHANGED = "The environment changed (for example the working directory). Check it again with your tools before relying on paths.";

/** Key of OpenCode's environment instruction (`metadata.experimental.instructions`). */
const ENV_KEY = "core/environment";
const CWD_RE = /^[ \t]*Working directory:[ \t]*(\S[^\n]*?)[ \t]*$/m;
const MACHINE_RE = /^[ \t]*Machine:/m;
const ENV_BLOCK_RE = /Here is some useful information about the environment you are running in:\n<env>[\s\S]*?<\/env>/;
const ENV_CHANGE_RE = /The environment you are running in is now:\n<env>[\s\S]*?<\/env>/g;
/** Guidance lines of an env block (builtins.ts `preferTemporary`, `environment`): not facts about this server, so they stay. */
const GUIDANCE_RE = /^[ \t]*(?:Prefer .* over generic system temporary directories|Machine:|Commands and relative paths run on )[^\n]*$/gm;

/** Local absolute working directory of an `<env>` block; undefined for a paired machine or a relative path. */
function parseCwd(text: string): string | undefined {
  if (MACHINE_RE.test(text)) return undefined;
  const cwd = CWD_RE.exec(text)?.[1];
  return cwd && isAbsolute(cwd) ? cwd : undefined;
}

/** What replaces an env block: the instruction, then the block's guidance lines (trimmed). */
function replacement(block: string, instruction: string): string {
  const guidance = [...block.matchAll(GUIDANCE_RE)].map((m) => m[0].trim());
  return [instruction, ...guidance].join("\n");
}

/** The `core/environment` entry of a system part, if it carries one. */
function envEntry(part: any): { key: string; text: string } | undefined {
  const list = part?.metadata?.experimental?.instructions;
  if (!Array.isArray(list)) return undefined;
  return list.find((i) => i?.key === ENV_KEY && typeof i.text === "string");
}

/** A copy of a system part with `text` replaced. Its environment entry (if any) gets `entryText`,
 *  the replacement actually used. The original part and its metadata are never touched. */
function withText(part: any, text: string, entryText: string): any {
  const entry = envEntry(part);
  if (!entry) return { ...part, text };
  const experimental = part.metadata.experimental;
  const instructions = experimental.instructions.map((i: any) => (i?.key === ENV_KEY ? { ...i, text: entryText } : i));
  return { ...part, text, metadata: { ...part.metadata, experimental: { ...experimental, instructions } } };
}

/** The text of a message whose content is a plain string (undefined for part arrays). */
function textOf(content: any): string | undefined {
  return typeof content === "string" ? content : undefined;
}

/**
 * Rewrites the environment of a request in place (the arrays of `event.system` and `event.messages`
 * get new elements; existing part and message objects are left alone).
 *
 * Returns the working directory the request announces, if it is a local absolute path, and
 * `found`: whether an environment block or change message was seen at all. A "now:" message
 * (environment changed mid-session) is newer than the system part, so its working directory wins.
 * With `strip`, the block is replaced by ENV_DISCOVER and the change messages by ENV_CHANGED, both
 * followed by the block's guidance lines; without it, the event is only read.
 */
export function rewriteEnvironment(event: any, strip: boolean): { cwd?: string; found: boolean } {
  let cwd: string | undefined;
  let decided = false;

  // System part: the `core/environment` metadata entry, or the rendered block when there is none.
  const parts = Array.isArray(event?.system) ? event.system : undefined;
  let rewritten = false;
  if (parts) {
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const entry = envEntry(part);
      if (!entry) continue;
      if (!decided) {
        cwd = parseCwd(entry.text);
        decided = true;
      }
      if (strip && typeof part.text === "string" && entry.text && part.text.includes(entry.text)) {
        const text = replacement(entry.text, ENV_DISCOVER);
        parts[i] = withText(part, part.text.replace(entry.text, () => text), text);
        rewritten = true;
      }
    }
    if (!rewritten) {
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (typeof part?.text !== "string") continue;
        const match = ENV_BLOCK_RE.exec(part.text);
        if (!match) continue;
        if (!decided) {
          cwd = parseCwd(match[0]);
          decided = true;
        }
        if (strip) {
          const text = replacement(match[0], ENV_DISCOVER);
          parts[i] = withText(part, part.text.replace(ENV_BLOCK_RE, () => text), text);
        }
      }
    }
  }

  // Change messages: the last block decides the working directory, even when it has none.
  const messages = Array.isArray(event?.messages) ? event.messages : undefined;
  let changed = false;
  let changedCwd: string | undefined;
  if (messages) {
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i];
      if (message?.role !== "system") continue;
      const text = textOf(message.content);
      if (text !== undefined) {
        const hits = [...text.matchAll(ENV_CHANGE_RE)];
        if (!hits.length) continue;
        changed = true;
        changedCwd = parseCwd(hits[hits.length - 1][0]);
        if (strip) messages[i] = { ...message, content: text.replace(ENV_CHANGE_RE, (block) => replacement(block, ENV_CHANGED)) };
        continue;
      }
      if (!Array.isArray(message.content)) continue;
      let hit = false;
      const content = message.content.map((p: any) => {
        if (p?.type !== "text" || typeof p.text !== "string") return p;
        const hits = [...p.text.matchAll(ENV_CHANGE_RE)];
        if (!hits.length) return p;
        hit = true;
        changed = true;
        changedCwd = parseCwd(hits[hits.length - 1][0]);
        return strip ? { ...p, text: p.text.replace(ENV_CHANGE_RE, (block: string) => replacement(block, ENV_CHANGED)) } : p;
      });
      if (hit && strip) messages[i] = { ...message, content };
    }
  }
  if (changed) cwd = changedCwd;

  return { cwd, found: decided || changed };
}
