// Ephemeral ACP connection to the agent for `/session-import-acp`: `session/list` to see its
// sessions and `session/load` to replay one (the agent streams the history as `session/update`).
// Agent-agnostic on purpose: only standard ACP methods, no knowledge of Claude's files.
import { spawn, type ChildProcess } from "node:child_process";
import { Writable, Readable } from "node:stream";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { agentEnv, buildClaudeCodeOptions } from "../acp/claude-config.js";
import { closeQuietly, type DiscoverOptions } from "./discover.js";
import type { AgentSessionRow, ReplayUpdate } from "./session-import.js";

const MAX_PAGES = 40;

async function withAgent<T>(opts: DiscoverOptions, timeoutMs: number, fn: (c: any, caps: any, updates: ReplayUpdate[]) => Promise<T>): Promise<T> {
  const ctrl = opts.claudeCode ?? {};
  const env = agentEnv({
    ctrl,
    pluginEnv: opts.env,
    claudeExecutable: opts.claudeExecutable,
    streamCloseTimeoutMs: opts.streamCloseTimeoutMs,
  });

  let agent: ChildProcess | null = null;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`agent did not answer within ${timeoutMs}ms`)), timeoutMs);
  });
  const updates: ReplayUpdate[] = [];
  const run = (async () => {
    agent = spawn(opts.command, opts.args ?? [], { stdio: ["pipe", "pipe", "ignore"], cwd: opts.cwd ?? process.cwd(), env });
    agent.on("error", () => {});
    agent.stdin?.on("error", () => {});
    agent.stdout?.on("error", () => {});
    const stream = ndJsonStream(Writable.toWeb(agent.stdin!) as any, Readable.toWeb(agent.stdout!) as any);
    const connection: any = new ClientSideConnection(
      () => ({
        async sessionUpdate(n: any) { if (n?.update) updates.push(n.update as ReplayUpdate); },
        async requestPermission(p: any) { return { outcome: { outcome: "cancelled" } }; },
        async writeTextFile() { return {}; },
        async readTextFile() { return { content: "" }; },
        async extNotification() { /* agent notices: not ours */ },
      }),
      stream,
    );
    const init = await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    return fn(connection, init?.agentCapabilities ?? {}, updates);
  })();
  try {
    return await Promise.race([run, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    try { (agent as ChildProcess | null)?.kill(); } catch { /* ignore */ }
  }
}

/** Every session the agent lists (all pages, newest first). */
export async function listAgentSessions(opts: DiscoverOptions, timeoutMs = 60_000): Promise<AgentSessionRow[]> {
  return withAgent(opts, timeoutMs, async (c, caps) => {
    if (!caps?.sessionCapabilities?.list) throw new Error("this agent does not support session/list");
    const rows: AgentSessionRow[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await c.unstable_listSessions({ cursor: cursor ?? null });
      for (const s of res?.sessions ?? []) rows.push({ sessionId: String(s.sessionId), cwd: String(s.cwd ?? ""), title: s.title ?? null, updatedAt: s.updatedAt ?? null });
      cursor = res?.nextCursor ?? undefined;
      if (!cursor) break;
    }
    return rows;
  });
}

/** Replays one session through `session/load`: its history as the agent streams it. */
export async function replayAgentSession(opts: DiscoverOptions, sessionId: string, cwd: string, timeoutMs = 120_000): Promise<ReplayUpdate[]> {
  return withAgent(opts, timeoutMs, async (c, caps, updates) => {
    if (!caps?.loadSession) throw new Error("this agent does not support session/load");
    await c.loadSession({
      sessionId,
      cwd,
      mcpServers: [],
      _meta: { claudeCode: { options: buildClaudeCodeOptions(opts.claudeCode ?? {}) } },
    });
    // The history arrives as notifications: wait until they stop coming (a long transcript or a
    // slow machine kept streaming past a fixed 300 ms, and the import came out truncated).
    let seen = -1;
    for (let i = 0; i < 40 && updates.length !== seen; i++) {
      seen = updates.length;
      await new Promise((r) => setTimeout(r, 150));
    }
    // Close it before the agent is killed, so the `claude` process it loaded ends with it.
    await closeQuietly(c, sessionId);
    return updates.slice();
  });
}
