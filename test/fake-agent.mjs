// In-process fake ACP agent for the provider tests. It speaks real ACP (via the SDK's
// AgentSideConnection) and real MCP: it spawns the `mcpServers` entry the provider
// passes in `session/new` (our mcp-runtime.js) and drives it over stdio, so the whole
// deferred tools/call path is exercised. Tests script it turn by turn.
import { AgentSideConnection, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

class Queue {
  constructor() { this.items = []; this.waiters = []; }
  push(ev) {
    const i = this.waiters.findIndex((w) => w.match(ev));
    if (i >= 0) { const [w] = this.waiters.splice(i, 1); w.resolve(ev); return; }
    this.items.push(ev);
  }
  next(match, timeoutMs = 3000) {
    const i = this.items.findIndex(match);
    if (i >= 0) return Promise.resolve(this.items.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const w = { match, resolve: (ev) => { clearTimeout(timer); resolve(ev); } };
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(w), 1);
        reject(new Error(`fake-agent: timed out waiting for event`));
      }, timeoutMs);
      this.waiters.push(w);
    });
  }
}

/** Minimal MCP stdio client over the provider's mcp-runtime. */
class McpClient {
  constructor(server, onNotification) {
    const env = { ...process.env };
    for (const e of server.env ?? []) env[e.name] = e.value;
    this.proc = spawn(server.command, server.args ?? [], { env, stdio: ["pipe", "pipe", "inherit"] });
    this.proc.stdin.on("error", () => {});
    this.seq = 0;
    this.pending = new Map();
    createInterface({ input: this.proc.stdout }).on("line", (line) => {
      let msg; try { msg = JSON.parse(line); } catch { return; }
      if (msg.id !== undefined && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id); this.pending.delete(msg.id);
        msg.error ? p.reject(new Error(msg.error.message)) : p.resolve(msg.result);
      } else if (msg.method) onNotification(msg);
    });
  }
  request(method, params) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  notify(method, params) {
    this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
  }
  async init() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake", version: "0" } });
    this.notify("notifications/initialized", {});
  }
  close() {
    try { this.proc.stdin.end(); } catch { /* ignore */ }
    try { this.proc.kill(); } catch { /* ignore */ }
  }
}

/**
 * @param {{ promptQueueing?: boolean, resumeFails?: boolean, cancelDelayMs?: number, lazyTools?: boolean, newSessionDelayMs?: number, newSessionError?: string, forkDelayMs?: number, sessionDelete?: boolean, closeDelayMs?: number, efforts?: string[] }} [opts]
 *  promptQueueing (default true) mirrors claude-agent-acp 0.31: a prompt sent while
 *  another is running resolves the running one with `end_turn` and takes over.
 *  lazyTools (default false): on `tools/list_changed` the agent does not re-fetch the list;
 *  the test calls `listTools(sid)` itself.
 *  sessionDelete (default false): advertise `session/delete` (claude-agent-acp ≥ 0.99).
 *  efforts: the models whose `effort` can be set, as claude-agent-acp 0.112–0.120 does it. The
 *  option is there only while the session runs one of them (Claude Code's own list); a switch to
 *  any other model drops the effort set so far. The model and effort a process is started with
 *  (`_meta`) hold on every model. Each `prompt` event says what it ran on: `model`, `effort`.
 */
const modelOptions = (currentValue) => [
  { id: "model", name: "Model", category: "model", type: "select", currentValue, options: [{ value: currentValue, name: currentValue }] },
];

export function createFakeAgent(opts = {}) {
  const queueing = opts.promptQueueing ?? true;
  const events = new Queue();
  const log = [];
  const sessions = new Map();
  let seq = 0;
  let conn = null;

  const emit = (ev) => { log.push(ev); events.push(ev); };

  const OWN_EFFORT = "medium";
  /** The session's config options (see `efforts`). */
  const configOptions = (s) => [
    ...modelOptions(s.model),
    ...(opts.efforts.includes(s.model) ? [{
      id: "effort", name: "Effort", category: "thought_level", type: "select", currentValue: s.effort,
      options: ["default", "low", "medium", "high", "xhigh", "max"].map((value) => ({ value, name: value })),
    }] : []),
  ];
  const runOn = (s, model) => {
    s.model = model;
    if (opts.efforts.includes(model) || !s.pinned) return;
    s.effort = OWN_EFFORT;
    s.pinned = false;
  };

  async function openSession(sessionId, params, type) {
    const s = { id: sessionId, cwd: params.cwd, meta: params._meta, turn: null, prompts: [], mcp: null, calls: new Map() };
    if (opts.efforts) {
      const start = params._meta?.claudeCode?.options ?? {};
      s.model = start.model ?? "default";
      s.effort = start.effort ?? OWN_EFFORT;
      s.pinned = start.effort !== undefined && opts.efforts.includes(s.model);
    }
    sessions.set(sessionId, s);
    const server = (params.mcpServers ?? [])[0];
    if (server) {
      s.mcp = new McpClient(server, (n) => {
        emit({ type: "mcp-notification", sessionId, method: n.method });
        // Claude Code re-fetches the list on list_changed; `lazyTools` leaves the fetch to the test.
        if (n.method === "notifications/tools/list_changed" && !opts.lazyTools) s.mcp.request("tools/list", {}).catch(() => {});
      });
      await s.mcp.init();
    }
    emit({ type, sessionId, meta: params._meta, params });
    return s;
  }

  const impl = {
    async initialize() {
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, embeddedContext: true },
          ...(opts.sessionDelete ? { sessionCapabilities: { close: {}, delete: {}, fork: {} } } : {}),
          _meta: { claudeCode: { promptQueueing: queueing } },
        },
        ...(opts.agentInfo ? { agentInfo: opts.agentInfo } : {}),
      };
    },
    async newSession(params) {
      // newSessionDelayMs / newSessionError: a slow or failing session/new (setup races, errors).
      if (opts.newSessionDelayMs) await new Promise((r) => setTimeout(r, opts.newSessionDelayMs));
      if (opts.newSessionError) throw new RequestError(-32603, opts.newSessionError);
      const s = await openSession(`s${++seq}`, params, "newSession");
      return {
        sessionId: s.id,
        models: { currentModelId: "fake", availableModels: opts.availableModels ?? [] },
        ...(opts.effort ? { configOptions: [{ id: "effort", type: "select", currentValue: opts.effort, options: [] }] } : {}),
        // modelOption: the model is a config option the agent answers with (claude-agent-acp ≥ 0.99).
        ...(opts.modelOption ? { configOptions: modelOptions("default") } : {}),
        ...(opts.efforts ? { configOptions: configOptions(s) } : {}),
      };
    },
    async unstable_resumeSession(params) {
      if (opts.resumeFails) throw new Error("resume not possible");
      const s = await openSession(params.sessionId, params, "resumeSession");
      return opts.efforts ? { configOptions: configOptions(s) } : {};
    },
    async unstable_forkSession(params) {
      if (opts.forkDelayMs) await new Promise((r) => setTimeout(r, opts.forkDelayMs));
      const s = await openSession(`s${++seq}`, params, "forkSession");
      emit({ type: "forked", from: params.sessionId, sessionId: s.id });
      return { sessionId: s.id, ...(opts.efforts ? { configOptions: configOptions(s) } : {}) };
    },
    async setSessionMode(params) { emit({ type: "setMode", ...params }); return {}; },
    async setSessionConfigOption(params) {
      emit({ type: "setConfig", ...params });
      if (opts.efforts) {
        const s = sessions.get(params.sessionId);
        if (params.configId === "model") runOn(s, params.value);
        else {
          if (!opts.efforts.includes(s.model)) throw RequestError.invalidParams(undefined, `Unknown config option: ${params.configId}`);
          s.pinned = params.value !== "default";
          s.effort = s.pinned ? params.value : OWN_EFFORT;
        }
        return { configOptions: configOptions(s) };
      }
      return { configOptions: opts.modelOption && params.configId === "model" ? modelOptions(params.value) : [] };
    },
    async unstable_setSessionModel(params) {
      // noSetModel: claude-agent-acp ≥ 0.99, where the model is only a config option.
      if (opts.noSetModel || opts.modelOption || opts.efforts) throw RequestError.methodNotFound("session/set_model");
      emit({ type: "setModel", ...params });
      return {};
    },
    async authenticate() { return {}; },
    async prompt(params) {
      const s = sessions.get(params.sessionId);
      const text = params.prompt.map((b) => (b.type === "text" ? b.text : `<${b.type}>`)).join("\n");
      // staleIdle: claude-agent-acp 0.31 after a turn that failed — the failed turn's
      // trailing `idle` is still queued, so this prompt returns at once, empty, with zero
      // usage, while the real turn runs unread. Clears itself (once), like the real queue.
      if (s.staleIdle) {
        s.staleIdle = false;
        emit({ type: "prompt", sessionId: params.sessionId, blocks: params.prompt, text, stale: true });
        return { stopReason: "end_turn", usage: { inputTokens: 0, outputTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0, totalTokens: 0 } };
      }
      // staleInterrupt: claude-agent-acp 0.31 after a turn cancelled mid tool loop — the
      // CLI ends the interrupted cycle with an `[ede_diagnostic]` error result that the
      // next prompt reads as its own outcome. Clears itself (once).
      if (s.staleInterrupt) {
        const message = s.staleInterrupt;
        s.staleInterrupt = null;
        emit({ type: "prompt", sessionId: params.sessionId, blocks: params.prompt, text, stale: true });
        throw new RequestError(-32603, `Internal error: ${message}`);
      }
      return new Promise((resolve, reject) => {
        const turn = { resolve, reject, blocks: params.prompt, text };
        if (s.turn) {
          if (queueing) s.turn.resolve({ stopReason: "end_turn" });
          else turn.queuedBehind = s.turn;
        }
        s.turn = turn;
        s.prompts.push(turn);
        emit({ type: "prompt", sessionId: params.sessionId, blocks: params.prompt, text, ...(opts.efforts ? { model: s.model, effort: s.effort } : {}) });
      });
    },
    async cancel(params) {
      const s = sessions.get(params.sessionId);
      emit({ type: "cancel", sessionId: params.sessionId });
      const t = s?.turn;
      if (!t) return;
      s.turn = null;
      // cancelDelayMs: the cancelled prompt resolves late, as a real agent does while
      // it unwinds the CLI turn — the window where a stale completion can hit a new turn.
      if (opts.cancelDelayMs) setTimeout(() => t.resolve({ stopReason: "cancelled" }), opts.cancelDelayMs);
      else t.resolve({ stopReason: "cancelled" });
    },
    async extMethod(method, params) {
      emit({ type: "ext", method, params });
      if (method === "session/close" || (method === "session/delete" && opts.sessionDelete)) {
        // closeDelayMs: the session takes a while to end, as when a turn has to be stopped first.
        if (opts.closeDelayMs) await new Promise((r) => setTimeout(r, opts.closeDelayMs));
        const s = sessions.get(params.sessionId);
        s?.mcp?.close();
        sessions.delete(params.sessionId);
      }
      return {};
    },
  };

  const c2a = new TransformStream();
  const a2c = new TransformStream();
  // The ACP schema this repo builds against predates `cursorId`, so the connection strips it
  // from `session/fork` before `impl` sees it; the raw request is logged as `forkRaw`.
  const dec = new TextDecoder();
  const sniffed = c2a.readable.pipeThrough(new TransformStream({
    transform(chunk, ctl) {
      for (const l of dec.decode(chunk, { stream: true }).split("\n")) {
        try { const m = JSON.parse(l); if (m?.method === "session/fork") emit({ type: "forkRaw", params: m.params }); } catch { /* partial line */ }
      }
      ctl.enqueue(chunk);
    },
  }));
  conn = new AgentSideConnection(() => impl, ndJsonStream(a2c.writable, sniffed));

  const update = (sessionId, u) => conn.sessionUpdate({ sessionId, update: u });

  return {
    log,
    sessions,
    /** Transport for ACPModelConfig.transport. */
    transport: () => ({
      input: c2a.writable,
      output: a2c.readable,
      close: () => { for (const s of sessions.values()) s.mcp?.close(); },
    }),
    /** Wait for the next event of `type` (optionally matching `pred`). */
    next(type, pred = () => true, timeoutMs) {
      return events.next((e) => e.type === type && pred(e), timeoutMs);
    },
    /** Assert no event of `type` arrives within `ms`. */
    async none(type, ms = 150) {
      try { const e = await events.next((x) => x.type === type, ms); return e; } catch { return null; }
    },
    chunk: (sid, text) => update(sid, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } }),
    thought: (sid, text) => update(sid, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } }),
    modeUpdate: (sid, modeId) => update(sid, { sessionUpdate: "current_mode_update", currentModeId: modeId }),
    /** Claude Code switched the session's model by itself (safeguards fallback, `/model` as a prompt). */
    modelSwitch: (sid, model) => {
      if (opts.efforts) runOn(sessions.get(sid), model);
      return update(sid, { sessionUpdate: "config_option_update", configOptions: opts.efforts ? configOptions(sessions.get(sid)) : modelOptions(model) });
    },
    usage: (sid, used, size = 200000) => update(sid, { sessionUpdate: "usage_update", used, size }),
    toolUpdate: (sid, u) => update(sid, u),
    /** MCP tools/call through the provider's runtime → resolves with the CallToolResult. */
    callTool(sid, name, args = {}, meta) {
      const s = sessions.get(sid);
      return s.mcp.request("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
    },
    listTools(sid) { return sessions.get(sid).mcp.request("tools/list", {}); },
    /** Id of the last MCP request sent for `sid` (to cancel it). */
    lastRequestId(sid) { return sessions.get(sid).mcp.seq; },
    /** MCP `notifications/cancelled` for a tools/call, as Claude Code sends on interrupt. */
    cancelCall(sid, requestId) { sessions.get(sid).mcp.notify("notifications/cancelled", { requestId, reason: "interrupted" }); },
    requestPermission: (sid, toolCall, options) => conn.requestPermission({ sessionId: sid, toolCall, options }),
    /** Fail the running prompt of `sid` as claude-agent-acp does on an error result (usage
     *  limit, API error): the prompt rejects and, as in 0.31, the session keeps that turn's
     *  trailing `idle` queued for the next prompt (`staleIdle`). */
    failTurn(sid, message = "Internal error", data) {
      const s = sessions.get(sid);
      const t = s.turn; s.turn = null;
      s.staleIdle = true;
      t?.reject(new RequestError(-32603, message, data));
    },
    /** The next prompt of `sid` ends at once on a leftover `idle` (see `failTurn`). */
    leaveStaleIdle(sid) { sessions.get(sid).staleIdle = true; },
    /** The next prompt of `sid` fails at once with the interrupted cycle's diagnostic. */
    leaveStaleInterrupt(sid, message = "[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=tool_use") {
      sessions.get(sid).staleInterrupt = message;
    },
    /** Finish the running prompt of `sid`. */
    endTurn(sid, resp = { stopReason: "end_turn" }) {
      const s = sessions.get(sid);
      const t = s.turn; s.turn = null;
      t?.resolve(resp);
    },
    close() { for (const s of sessions.values()) s.mcp?.close(); },
  };
}
