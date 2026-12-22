// Ephemeral ACP agent connection used at plugin init to discover what models,
// modes and prompt capabilities the agent exposes (initialize + session/new),
// so the plugin can auto-populate the OpenCode provider. Spawns the agent,
// reads the data, and tears it down. Reuses the same isolation as the runtime
// model (clean config dir, native tools off).
import { spawn, type ChildProcess } from "node:child_process";
import { Writable, Readable } from "node:stream";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { agentEnv, buildClaudeCodeOptions, listingSources, type ClaudeCodeControl } from "../acp/claude-config.js";

export interface DiscoverOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  claudeCode?: ClaudeCodeControl;
  claudeExecutable?: string;
  streamCloseTimeoutMs?: number;
  /** Hard timeout for the whole discovery (ms). Default 60000. */
  timeoutMs?: number;
  /** List the user's and project's Claude Code agents too (`customAgents`). Ephemeral: the discovery session runs no prompt. */
  listCustomAgents?: boolean;
}

export interface DiscoveredModel {
  id: string;
  name?: string;
  description?: string;
}

export interface DiscoveredAgent {
  models: DiscoveredModel[];
  modes: Array<{ id: string; name?: string }>;
  /** The user's own Claude Code agents the agent lists (its `agent` config option; `default` excluded). */
  customAgents?: Array<{ name: string; description?: string }>;
  promptCaps: Record<string, boolean>;
  currentModelId?: string;
  agentVersion?: string;
}

/** Options of the discovery session. Listing the custom agents needs the `user` and `project` setting sources
 *  (claude-agent-acp lists none while its own sources are off). The session runs no prompt, so hooks are off
 *  for it; nothing set here reaches the runtime sessions. */
export function discoveryOptions(ctrl: ClaudeCodeControl, listCustomAgents: boolean | undefined): Record<string, unknown> {
  const base = buildClaudeCodeOptions(ctrl);
  if (!listCustomAgents) return base;
  const settings = { ...((base.settings as Record<string, unknown> | undefined) ?? {}), disableAllHooks: true };
  return { ...base, settingSources: listingSources(ctrl), settings };
}

const DEBUG = !!process.env.ACP_DEBUG;
const dbg = (m: string) => { if (DEBUG) process.stderr.write(`[acp-discover] ${m}\n`); };

/** `session/close` (claude-agent-acp's extension), bounded and silent: the caller is tearing down. */
export async function closeQuietly(connection: any, sessionId: unknown, ms = 1000): Promise<void> {
  if (typeof sessionId !== "string" || !sessionId) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve(connection.extMethod?.("session/close", { sessionId })).catch(() => {}),
      new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref?.(); }),
    ]);
  } catch { /* ignore */ } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function discoverAgent(opts: DiscoverOptions): Promise<DiscoveredAgent> {
  const ctrl = opts.claudeCode ?? {};
  const env = agentEnv({
    ctrl,
    pluginEnv: opts.env,
    claudeExecutable: opts.claudeExecutable,
    streamCloseTimeoutMs: opts.streamCloseTimeoutMs,
  });

  let agent: ChildProcess | null = null;
  const cleanup = () => { try { agent?.kill(); } catch { /* ignore */ } };

  const timeoutMs = opts.timeoutMs ?? 60_000;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`discovery timed out after ${timeoutMs}ms`)), timeoutMs);
  });

  const run = (async (): Promise<DiscoveredAgent> => {
    agent = spawn(opts.command, opts.args ?? [], {
      stdio: ["pipe", "pipe", "ignore"],
      cwd: opts.cwd ?? process.cwd(),
      env,
    });
    // We tear the agent down in cleanup(); swallow EPIPE/spawn errors on its pipes.
    agent.on("error", () => {});
    agent.stdin?.on("error", () => {});
    agent.stdout?.on("error", () => {});
    const stream = ndJsonStream(
      Writable.toWeb(agent.stdin!) as any,
      Readable.toWeb(agent.stdout!) as any,
    );
    const connection: any = new ClientSideConnection(
      () => ({
        async sessionUpdate() {},
        async requestPermission(p: any) {
          const o = p.options?.[0];
          return { outcome: { outcome: "selected", optionId: o?.optionId ?? "allow" } };
        },
        async writeTextFile() { return {}; },
        async readTextFile() { return { content: "" }; },
        async extNotification() { /* agent notices (_auth/status_update…): not ours */ },
      }),
      stream,
    );

    const init = await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const promptCaps = (init?.agentCapabilities?.promptCapabilities ?? {}) as Record<string, boolean>;
    const agentVersion = init?.agentInfo?.version as string | undefined;

    const session = await connection.newSession({
      cwd: opts.cwd ?? process.cwd(),
      mcpServers: [],
      _meta: { claudeCode: { options: discoveryOptions(ctrl, opts.listCustomAgents) } },
    });

    // claude-agent-acp ≥ 0.99 dropped `models` (and session/set_model): the model is a
    // `model` config option like effort, with the same choices.
    const modelOption = (session?.configOptions ?? []).find((o: any) => o?.id === "model");
    const models: DiscoveredModel[] = session?.models?.availableModels
      ? session.models.availableModels.map((m: any) => ({ id: m.modelId, name: m.name, description: m.description ?? undefined }))
      : (modelOption?.options ?? []).map((o: any) => ({ id: o.value, name: o.name, description: o.description ?? undefined }));
    const modes = (session?.modes?.availableModes ?? []).map((m: any) => ({ id: m.id, name: m.name }));
    const currentModelId = session?.models?.currentModelId ?? modelOption?.currentValue;
    // Listed only when the agent has custom agents to offer (its built-ins are filtered out); older agents have no option.
    const agentOption = (session?.configOptions ?? []).find((o: any) => o?.id === "agent");
    const customAgents: Array<{ name: string; description?: string }> = (agentOption?.options ?? [])
      .filter((o: any) => typeof o?.value === "string" && o.value !== "" && o.value !== "default")
      .map((o: any) => ({ name: String(o.value), description: o.description || undefined }));

    dbg(`agent ${agentVersion} → models: ${models.map((m) => m.id).join(", ") || "(none)"} | agents: ${customAgents.map((a) => a.name).join(", ") || "(none)"} | caps: ${JSON.stringify(promptCaps)}`);
    // Close the session before the agent is killed, so its `claude` process ends with it.
    await closeQuietly(connection, session?.sessionId);
    return { models, modes, promptCaps, currentModelId, agentVersion, customAgents };
  })();

  try {
    return await Promise.race([run, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
    cleanup();
  }
}
