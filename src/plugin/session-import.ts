// `/session-import-acp`: bring an existing agent (Claude Code) session into OpenCode.
// Pure helpers only (selection, rendering, transcript building); the ACP I/O lives in
// acp-sessions.ts and the command wiring in index.ts.
import { BRIDGE_NOTICE } from "../provider/history.js";
import { resumeCommand } from "./sessions-command.js";

/** One session as `session/list` reports it. */
export interface AgentSessionRow {
  sessionId: string;
  cwd: string;
  title?: string | null;
  updatedAt?: string | null;
  /** OpenCode session already linked to it (imported or created by the bridge). */
  linkedTo?: string;
}

const DEFAULT_ROWS = 25;
/** Longest transcript posted into OpenCode (chars): the tail is kept, it is what continues. */
export const MAX_TRANSCRIPT_CHARS = 200_000;
const MAX_ENTRY_CHARS = 4_000;

export type ImportSelection =
  | { kind: "import"; row: AgentSessionRow }
  | { kind: "list"; rows: AgentSessionRow[] }
  | { kind: "ambiguous"; rows: AgentSessionRow[] };

/** Argument → what to do: an id (or unique id prefix of ≥ 6 chars) imports; `all` lists every
 *  session; any other text filters by id, title or directory; no argument lists the latest. */
export function selectImport(rows: AgentSessionRow[], arg: string): ImportSelection {
  const q = arg.trim().toLowerCase();
  if (!q) return { kind: "list", rows: rows.slice(0, DEFAULT_ROWS) };
  if (q === "all") return { kind: "list", rows };
  const byId = rows.filter((r) => r.sessionId.toLowerCase() === q);
  if (byId.length === 1) return { kind: "import", row: byId[0] };
  if (q.length >= 6) {
    const byPrefix = rows.filter((r) => r.sessionId.toLowerCase().startsWith(q));
    if (byPrefix.length === 1) return { kind: "import", row: byPrefix[0] };
    if (byPrefix.length > 1) return { kind: "ambiguous", rows: byPrefix };
  }
  return { kind: "list", rows: rows.filter((r) => [r.sessionId, r.title, r.cwd].some((v) => typeof v === "string" && v.toLowerCase().includes(q))) };
}

const cell = (v: string) => v.replace(/\|/g, "\\|").replace(/\n/g, " ");
const when = (iso?: string | null) => {
  const d = iso ? new Date(iso) : undefined;
  if (!d || Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

/** The markdown posted in the session when listing (starts with the bridge-notice marker). */
export function renderImportList(rows: AgentSessionRow[], opts: { total: number; arg: string; ambiguous?: boolean }): string {
  const lines = [BRIDGE_NOTICE, "**Agent sessions available to import** (acpbridge)", ""];
  if (!rows.length) {
    lines.push(opts.arg ? `No agent session matches \`${opts.arg}\`.` : "The agent reports no sessions.");
    return lines.join("\n");
  }
  if (opts.ambiguous) lines.push(`More than one session starts with \`${opts.arg}\`: use more characters.`, "");
  lines.push("| Session | Title | Directory | Updated | |", "|---|---|---|---|---|");
  for (const r of rows) {
    const note = r.linkedTo ? `already in OpenCode: \`${r.linkedTo}\`` : "";
    lines.push(`| \`${r.sessionId}\` | ${cell(r.title ?? "")} | ${cell(r.cwd)} | ${when(r.updatedAt)} | ${note} |`);
  }
  const shown = rows.length < opts.total ? ` Showing ${rows.length} of ${opts.total}: \`/session-import-acp all\` lists every one, \`/session-import-acp <text>\` filters.` : "";
  lines.push("", `Import one with \`/session-import-acp <session id>\` (a unique prefix of 6+ characters is enough).${shown}`);
  return lines.join("\n");
}

// ── transcript ───────────────────────────────────────────────────────────────────────────

/** The subset of ACP `session/update` the replay uses. */
export interface ReplayUpdate {
  sessionUpdate?: string;
  content?: { type?: string; text?: string } | null;
  toolCallId?: string;
  title?: string | null;
  status?: string | null;
  rawInput?: unknown;
}

type Block = { role: "user" | "assistant"; text: string } | { role: "tool"; id: string; title: string; status?: string };

const clip = (s: string, n = MAX_ENTRY_CHARS) => (s.length > n ? `${s.slice(0, n)}… [+${s.length - n} chars]` : s);

/** Folds the replay's chunks into blocks: consecutive chunks of one role are one message,
 *  tool calls are one line each (their latest title/status). Thoughts are dropped. */
export function replayBlocks(updates: ReplayUpdate[]): Block[] {
  const blocks: Block[] = [];
  const tools = new Map<string, Extract<Block, { role: "tool" }>>();
  for (const u of updates) {
    const kind = u.sessionUpdate;
    if (kind === "user_message_chunk" || kind === "agent_message_chunk") {
      const text = u.content?.type === "text" ? u.content.text ?? "" : "";
      if (!text) continue;
      const role = kind === "user_message_chunk" ? "user" : "assistant";
      const last = blocks[blocks.length - 1];
      if (last && last.role === role) last.text += text;
      else blocks.push({ role, text });
    } else if (kind === "tool_call" && u.toolCallId) {
      const b = { role: "tool" as const, id: u.toolCallId, title: u.title || "tool", status: u.status ?? undefined };
      tools.set(u.toolCallId, b);
      blocks.push(b);
    } else if (kind === "tool_call_update" && u.toolCallId) {
      const b = tools.get(u.toolCallId);
      if (b) {
        if (u.title) b.title = u.title;
        if (u.status) b.status = u.status;
      }
    }
  }
  return blocks;
}

/** Portable text of the imported conversation: what a model of another provider needs to
 *  continue it. Tools and results appear as plain lines (they cannot be re-executed). */
export function buildTranscript(updates: ReplayUpdate[], meta: { sessionId: string; cwd: string; title?: string | null }): string {
  const parts: string[] = [];
  for (const b of replayBlocks(updates)) {
    if (b.role === "tool") parts.push(`↳ tool: ${clip(b.title, 300)}${b.status && b.status !== "completed" ? ` (${b.status})` : ""}`);
    else parts.push(`**${b.role === "user" ? "User" : "Assistant"}:** ${clip(b.text.trim())}`);
  }
  let body = parts.join("\n\n");
  let cut = false;
  if (body.length > MAX_TRANSCRIPT_CHARS) {
    body = body.slice(body.length - MAX_TRANSCRIPT_CHARS);
    const entry = body.indexOf("\n\n");
    if (entry >= 0) body = body.slice(entry + 2); // do not start mid-entry
    cut = true;
  }
  const head = [
    `Imported conversation from a Claude Code session (${meta.sessionId}${meta.title ? `, "${meta.title}"` : ""}) in ${meta.cwd}.`,
    `Everything below already happened; continue from it.${cut ? " Only the most recent part is included." : ""}`,
  ].join(" ");
  return `${BRIDGE_NOTICE}\n${head}\n\n${body || "(the session has no text messages)"}`;
}

/** Description of the synthetic message that carries an import (its text is a bridge notice). */
export const importDescription = (sessionId: string) => `Imported Claude Code session ${sessionId}`;

/** What the user sees after a successful import (a bridge notice: provider-dropped). */
export function renderImported(info: { sessionId: string; cwd: string; ocSession: string; messages: number; agent?: string }): string {
  return [
    BRIDGE_NOTICE,
    `**Imported Claude Code session** \`${info.sessionId}\` → OpenCode session \`${info.ocSession}\` (${info.messages} messages).`,
    "",
    `Open it in OpenCode (directory \`${info.cwd}\`) and continue ${info.agent ? `with the \`${info.agent}\` agent` : "on this provider"}: the Claude Code session is resumed, not replayed. Any other model sees the imported transcript.`,
    `Back in Claude Code: \`${resumeCommand({ acpSessionId: info.sessionId, cwd: info.cwd })}\``,
  ].join("\n");
}
