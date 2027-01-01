# Development — `opencode-claude-code-acpbridge`

How the package works inside, its key flows, and how to extend it. For usage see the
[README](../README.md); for ready-made configs see [examples/](../examples/).

> **OpenCode V2 only.** The plugin half uses the V2 plugin runtime (`Plugin.define`, promise
> API) and the V2 config format. It does not load in OpenCode V1.

---

## 1. Overview

One npm package that OpenCode loads as **two things at once**:

- **Provider** (`createACPModelProvider`): implements `LanguageModelV3` from the Vercel AI
  SDK. Underneath it is an **ACP client** (Agent Client Protocol) that spawns
  `claude-agent-acp`, the ACP adapter for Claude Code.
- **Plugin** (`export default Plugin.define({ id, setup })`, V2 promise API):
  - registers the provider and the agents through transforms;
  - injects the session id and the per-call options through the `context` hook;
  - names sessions without a model call (`title` hook);
  - drops the stored session link on `session.revert.*` events.

  For local development the entry point is the root `index.js`: when the plugin target is a
  directory, OpenCode's `Host.resolve` looks for `<dir>/index.*`.

The guiding principle is **"OpenCode orchestrates"**. Claude only **reasons and proposes**
tool calls; **OpenCode runs them** (with its permissions and TUI) and feeds the result back.
To get there, Claude Code's common native tools are **disabled**, and **OpenCode's tools** are
exposed to it through a synthetic MCP server. The native tools that stay enabled are the ones
with no OpenCode equivalent, and they go through the **permission bridge** (§4).

---

## 2. Architecture

```
                 ┌───────────────────────── OpenCode process ──────────────────────────┐
                 │                                                                      │
 OpenCode  ──────┼─►  Plugin (V2)                    Provider (LanguageModelV3)          │
  (TUI/run)      │      • provider.transform:           • doStream(prompt, tools)        │
                 │      • registers the acp provider    • ACPOrchestratorModel           │
                 │      • agent.transform:              persistent ACP session           │
                 │          claude/claude-plan + rules ──► providerOptions.acp              │
                 │      • session.hook("context"): ◄─── ocSession/ocAgent/resume*        │
                 │          session id + options ─────► + per-agent mode/effort          │
                 │      • event: session.revert.* → clearLink                            │
                 │                                       │                               │
                 │                               McpHost (TCP) ◄── OpenCode's tools      │
                 │                                         │ getServerConfig()           │
                 └─────────────────────────────────────────┼────────────────────────────┘
                                                           │ spawn (stdio JSON-RPC, ACP)
                                                           ▼
                                             claude-agent-acp (separate process)
                                                           │  spawns over stdio
                                                           ▼
                                             mcp-runtime.js (node) ──TCP──► McpHost
                                             (MCP server "host", defers tools/call)
```

- **ACP channel:** stdio between the provider and `claude-agent-acp` (newline-delimited
  JSON-RPC, `@agentclientprotocol/sdk`).
- **Tool channel:** the agent starts `mcp-runtime.js` as an MCP server over stdio. The runtime
  forwards each `tools/call` over **TCP** to the `McpHost` inside the provider, which
  **defers** it until OpenCode has run the tool.

---

## 3. Components (`src/`)

### `provider/model.ts` — `ACPOrchestratorModel`
The core. Implements `doStream`/`doGenerate` and keeps **one persistent ACP session per
conversation**.

- **Connection** (`connect`): spawns the agent with its environment and opens a
  `ClientSideConnection`, then `initialize`. The environment it sets:
  - `CLAUDE_CODE_EXECUTABLE`;
  - `CLAUDE_CONFIG_DIR`, only with `configDir: "isolated"` or a path;
  - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` (`autoCompactPct`, default 75);
  - `ANTHROPIC_MODEL`, only when `claudeCode.model` is set;
  - `CLAUDE_CODE_STREAM_CLOSE_TIMEOUT`, only with `streamCloseTimeoutMs`. claude-agent-acp
    0.31 doesn't read it.

  `requestPermission` is **not** auto-approved: it goes through the permission bridge (§4).
- **Session identity:** one `TurnState` per conversation, in a `Map` keyed by the OpenCode
  session id, plus an index by ACP `sessionId` to route the agent's callbacks. Recreating a
  session throws away Claude's prompt cache, which lives and dies with it, so it is recreated
  as rarely as possible:
  - `systemKey` only counts **if the system prompt actually travels**. With
    `systemPromptMode: "preset"` (the opt-out) it doesn't, so switching agents in OpenCode
    recreates nothing. `pointer` (the default) is fixed as well: its key is the mode name plus
    the base prompt's hash, so OpenCode's system changes never recreate a pointer session; they
    arrive as a `<system-update>`, and another `basePrompt` is a new session.
  - `toolsKey` doesn't recreate either: a different tool set is applied live with an MCP
    `notifications/tools/list_changed`.
  - `cfgKey` is the full **creation profile**: `buildClaudeCodeOptions` without model and
    effort, plus `systemPromptMode`. When it changes (an agent with other native tools), the
    session is **forked** (`unstable_forkSession` with the new `_meta`, `forkInPlace`) instead
    of recreated. The working directory (`PWD`, set by `sessionOptions`) is not part of it:
    a directory change never forks.
  - A different acp model is applied with `unstable_setSessionModel`. There is **one**
    orchestrator (one agent process) for every model of the provider; each model id is an
    `ACPModelView` over it (`factory.ts`).
  - A **side call** (`startSide`) carries the conversation's id but is no step of it: a `/btw`
    (`requestKind: "generate"`), a compaction its live session can't take, or, in programmatic use, a
    call without tools (title, summary). It gets a session of its own (`oneShot`), deleted once it has
    answered (`session/delete`; agents without it leave its transcript behind): a fork of the live or
    registered session (`sideSource`), opened with that session's `_meta` and tools so it reads the
    same prompt cache, which receives only what the agent hasn't seen (`knownExtent`), and the calls the
    session is waiting for next to the results they already have (`waitingBlocks`: a fork taken in the
    middle of a step doesn't know them); or a new one with the request's history when there is nothing
    to fork. It never touches the conversation's
    `TurnState` or its registry entry, so it needs no lock. OpenCode only reads its text: tool calls
    and permission requests are refused. Inside OpenCode the plugin sets titles without a model.
  - A per-conversation lock (`withLock`) guards creating and reusing a session.
- **History sync** (`history.ts`): two fingerprints of what the agent already knows.
  - `sentKeys`: the legacy per-message keys.
  - `sentAnchors`: the user's messages plus tool-call ids.
  - `historyMode` decides which one acts; `shadow` logs every disagreement.
  - The incoming prompt is classified as *append* (send only the tail), *revert* or
    *divergence*.
  - `sentEnd` (how the history it was sent ended) tells a revert from what other plugins do to the
    requests: a plan note on every step, a secret redacted in every old message, the first message
    hidden. Undoing cuts the history at a user message and takes all that follows along, so while the
    agent's own last tool call is still there, everything before it is known, whatever its text says
    now (`seenDespiteEdits`), unless there are more user messages before it than there were. From then
    on only the checkpoints that still match (`verifiedCheckpoints`) serve for a revert.
  - Still taken for a revert, or replayed: the first resume of a link written before 0.20.2 (it has no
    `sentEnd`) if a plugin changed something; a message of the user's rewritten after the agent's last
    tool call (so any, in a conversation without them); and a note that changed right after a turn was
    stopped on a tool's result. With `"shadow"`, also an old text of the agent's that was rewritten.
  - The tail is cleaned of the agent's **own output** (`dropOwnLead`: emitted texts in
    `ownTexts`, ids with its own prefix in `ownPrefixes`).
  - Another model's turns travel as `<other_model_turn>`. A full replay is a bounded
    `<conversation_history>` (about 400,000 characters, newest kept).
- **Turns and generations:** each `session/prompt` carries a generation (`sendPrompt`). The
  completion of an old one, cancelled or merged by the agent's prompt queue, is ignored.
  `abortTurn` cancels, rejects the deferred MCP calls and drains pending permissions; `settle`
  waits for the old prompt to finish.
- **One instance per Claude Code session** (`takeOver`). When OpenCode reloads its plugins, the old
  instance lives on, and a turn of its may wait for a tool whose result now comes to the new one. Left
  there, it gives up two hours later: Claude Code hangs the interruption from that old call, marks it as
  the session's last point (`last-prompt`), and the next reopening follows it and forgets all that was
  said since. So before reopening a session, any other instance that has it open closes it. That one may
  be another version of this package: `byAcpSession`, `supersede`, `abortTurn` and `endTurn` keep their
  names. A wait the conversation has already left behind is not touched: that would write that very branch.
- **Stream buffer** (`emit`/`flushPending`): text and thinking arrive over the ACP stdio,
  while tool calls arrive over the host's TCP socket, with no guaranteed order. When a tool
  call closes the stream, whatever keeps arriving is **buffered** and flushed into the
  continuation stream instead of being lost.
- **Factual context** (`contextBlocks`): with `preset` (the opt-out), OpenCode's system prompt never reaches
  the agent. So its `<env>` block (and `<available_references>`) is forwarded as **user**
  content: in full the first time, then only the changes. In `pointer` mode the whole system
  prompt goes instead (`pointerBlocks`): `<operator_instructions>` on the first prompt, then
  `<system-update>` diffs; a resumed session gets it restated once, as a `<system-update>`. After
  the agent's own compaction (or a bridge `/compact`) and after a live revert fork, `forgetSystem`
  makes the next prompt restate it, since the agent's context no longer holds the current copy. A plain
  registry resume sends nothing when the instructions are unchanged: the link's `sysHash` says the
  transcript holds them (a registry fork restates, since its checkpoint predates the stored hash).
- **`effectiveCtrl(options)`**: merges `config.claudeCode` with `providerOptions.acp`
  (per-agent or per-call mode, effort, thinking, systemPromptMode and the native toggles).
- **`applySessionConfig`**: applies the model (`unstable_setSessionModel`), the `mode`
  (`setSessionMode`) and the `effort` (`setSessionConfigOption`) **live**, without
  recreating the session. The agent offers the `effort` option only for the models in Claude Code's own
  list. A session moved to one that isn't there (newer than the installed version) loses its effort, but
  a process started with `--model`/`--effort` keeps it: unless it was opened with that very pair
  (`asOpened`), the session is re-opened in a new process (`reopen`), context kept.
- **Final errors** (`finalError`): usage limit, reserved model, `/restart-acp`, folder gone. An
  `APICallError` with `x-should-retry: false`, so OpenCode doesn't retry it, and with the text in
  `responseBody` too: that is where OpenCode ≥ 2.6 reads the message it shows.
- **Deferred tool flow:** see §4.
- **Usage** (`usageNow`): the context size comes from `usage_update.used`, the last request.
  `PromptResponse.usage` is the SUM over the turn and only provides the cache proportions.
- **Compaction:**
  - `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE` makes Claude Code compact its own session first.
  - A compaction request from OpenCode (`requestKind`) is served in the live session
    (`serveCompaction`), after the turns of other models it hasn't seen. If that session is busy
    (OpenCode compacts in the background of a turn, and between two steps, when the request already
    carries the finished tool's result and must not be taken for the turn's continuation), not live, or
    already full (the history comes reduced to one text, without tools), it is a side call.
    The copy runs on the model and effort of the conversation's last request, read in its transcript (`cachedRun`),
    as long as the cache that request wrote is alive: the model OpenCode asks for has a cache of its own, with
    nothing of this conversation in it. It is opened on them (`_meta`), not switched to them: a model outside Claude
    Code's list loses its effort in a switch.
  - A user turn that arrives while the live session answers a compaction takes it over (`supersede`):
    the compaction ends with an error, and OpenCode asks again. A turn overtaken by another one ends for
    good (`finalError`): asked again, it would stop its successor.
  - With `historyMode: "v2"`, a hidden native `/compact` follows (`nativeCompact`) and the session is
    kept and told OpenCode's checkpoint (`CHECKPOINT_NOTE`), its own summary included: the last messages
    are only there (OpenCode leaves them out of what it asks to summarize), and another model may have
    run, and been compacted, since. A session that didn't compact (`uncompacted`: a fork wrote the
    summary, or the `/compact` failed or timed out) is as big as before, so OpenCode would compact again
    at the next step: it is dropped, and a new one starts from the checkpoint.
- **Resources:**
  - `session/close` (through `extMethod`) when a session is dropped;
  - idle sweep (`sweepIdle`) with per-session and per-subagent TTLs;
  - an LRU cap of `maxLiveSessions` (default 6).

### `acp/mcp-host.ts` — `McpHost`
TCP server inside the provider. `setTools()` receives OpenCode's tools; it answers the
runtime's `getTools`/`callTool`. It **defers** each `callTool`: it keeps
`{socket, runtimeId}` per `toolCallId` and answers when OpenCode delivers the result
(`resolveToolCall`), or fails it (`rejectToolCall`).

### `acp/mcp-runtime.ts`
**Dependency-free** stdio MCP server (only `node:net`/`node:readline`) that the agent spawns.
It forwards `tools/list`/`tools/call` over TCP to the host (port in `ACP_TOOL_HOST_PORT`).
- **No client-side timeout:** a `tools/call` can wait for OpenCode as long as the agent allows
  (`MCP_TOOL_TIMEOUT`, about 27 h in claude-agent-acp 0.31).
- **Forwarding:** `_meta["claudecode/toolUseId"]` and the agent's `notifications/cancelled` go
  on to the host.
- **Shutdown:** it is hardened against `EPIPE`/`ECONNRESET`, which happen when the agent kills
  it on close.

### `acp/claude-config.ts`
`ClaudeCodeControl` (the options type), `buildClaudeCodeOptions` (builds
`_meta.claudeCode.options`) and `resolveConfigDir`/`prepareIsolatedConfigDir`.

- **"Clean brain" by default:**
  - `tools: []`, `settingSources: []`;
  - `strictMcpConfig: true`, so no claude.ai connectors;
  - `allowedTools: ["mcp__host"]`, so OpenCode's own tools never trigger a second prompt.
- **Config dir:** the default is `configDir: false`. The agent keeps its state in your
  `~/.claude`, so sessions can be resumed with `claude --resume <id>`. That doesn't pull in
  your ecosystem: `settingSources`/`tools`/`strictMcpConfig` still decide what loads.
  `"isolated"` uses `~/.acp-model-provider/claude-config` with `~/.claude/.credentials.json`
  **symlinked** in, re-linked on every start: the agent may replace the link with a stale
  copy when it refreshes the token, which ends in 401s.
- **Native feature toggles** (they compose `tools`/`settingSources`/`agents`/`settings`; all
  off = clean brain): `nativeTools`, `resourceSearch`, `nativeSubagents` (adds
  `DEFAULT_SUBAGENT`, which delegates to OpenCode's tools), `nativeSkills`, `projectMemory`,
  `skillShell`, `allowedTools`. A raw override (`ctrl.tools`/`ctrl.settingSources`) **wins**
  over the composition.

### `plugin/index.ts` · `pairing.ts` · `bridge-rules.ts`
- **`provider.transform`:**
  - discovers the models, with a 1 h cache, and keeps the ones known lately (`known-models.ts`);
  - builds `Model.Info[]` (`buildModelsInfo`);
  - **registers** the `acp` provider (`package: aisdk:<spec>`; `settings` = the agent config).

  Without `command` (or `ACP_COMMAND`) it registers nothing, so you can declare the provider
  by hand. An `acp` provider that already exists is kept as it is.
- **`agent.transform`:**
  - **Injection.** Only in `preset` mode it adds `claude` (session mode `default`) and
    `claude-plan` (session mode `plan`, variant `high`) (`claudeAgentDefs` in `pairing.ts`,
    via `agentDefs()` in `index.ts`), or the plugin's `options.agents` record, which
    **replaces** them; `agents: false` injects none. Outside `preset` only an explicit
    `agents` record adds agents. It only fills empty fields
    (`description`, `model`), so it stays idempotent across config reloads and respects your
    config.
  - **Rules it adds.** `{action:"question", resource:"*", effect:"allow"}` when the agent has
    the `question` tool, because the bridge's dialog runs through it. `compress: deny`, for
    the DCP plugin: rewriting OpenCode's copy of the history would only force cold replays.
  - **Publishing.** It **publishes** every agent's rules to the bridge (`publishAgentRules`),
    not only its own: with `pairModels: false` a subagent inherits its parent's model and may
    run on this provider.
  - **Pairing state.** Records every agent's configured model and the set of injected agents
    (`PairingState`), which the three pairing points below read.
- **`session.hook("context")`**, also for the `compaction` and `generate` calls (only for the
  `acp` provider), injects per call:
  - `ocSession`/`ocAgent`/`requestKind`;
  - the registry's `resumeId`/`resumeLen`/`resumeLastUsage`/`resumeConvKey`/`resumeIdPrefixes`, and
    `resumeSentHash`/`resumeSentEnd`, the proof of what the session was sent;
  - the agent's Claude options (`mode`, native toggles…);
  - `pairedAgent` (with pairing on): whether the agent is one of ours. The provider throws
    `pairingError` (400, `x-should-retry: false`) on `false`, before touching the agent.

  V2 passes no provider options from config: everything the model needs comes through this
  hook.
- **`session.hook("title")`:** names the session from the first user message with no model
  call (`titleFrom`), unless the `titleFromModel` option is set.
- **Slash commands** (`ctx.command.transform` + `ctx.session.synthetic`; the answer is a bridge
  note that never reaches the model):
  - `/sessions-acp [all|<text>]`: `sessions-command.ts`;
  - `/session-import-acp [all|<text>|<session id>]`: `session-import.ts` (pure helpers) and
    `acp-sessions.ts` (the ACP I/O);
  - `/restart-acp`: `restart-command.ts` renders the result. The plugin reaches the provider
    through the process-global registry `liveOrchestrators()` in `provider/model.ts`, because
    OpenCode may load plugin and provider as separate module instances.
- **`contextWindows`:** a model transform fed by `contextWindowListeners()` from the provider:
  the window Claude Code reports at the end of a turn. It is persisted in
  `~/.acp-model-provider/context-windows.json`, and `ctx.model.reload()` runs when it changes.
- **`event.subscribe`:**
  - `session.revert.committed|cleared` → `clearLink`, so a restart never resumes a session
    that remembers undone turns. The live session handles the revert itself (`smartRevert`,
    §4).
  - `session.created|agent.selected|model.selected` → pairing watcher. The TUI commits a
    turn's agent and model as two calls (`switchAgent`, then `switchModel`), so each session
    is checked 150 ms after its last event; a pair still broken then is fixed with
    `session.switchModel` (`pairTarget`). Fallback for a non-Claude Code agent: its own
    model, the session's last non-`acp` model, `model.default()`.
- **`tool.hook("execute.before")` on `subagent`:** OpenCode resolves a child's model as
  `input.model ?? agent.model ?? parent.model`. When that would land on `acp`, the hook sets
  `input.model` to the default model; an explicit `acp/…` model, or no non-`acp` model at all,
  fails the call with a `Tool.Error` (`subagentDecision`).
- **Why after the fact:** V2's `Agent.Info` has no model list and the TUI's model picker
  offers every model to every agent, and session hooks cannot fail a request — only
  `tool execute.before` can.
- **`bridge-rules.ts`** (shared by plugin and provider, like `sessions.ts`):
  - a per-agent rule store plus the persistent `~/.acp-model-provider/always.json`;
  - `evaluate()` mirrors V2's `Permission.evaluate` with **one deliberate difference**: it
    ignores `action:"*"` rules, because V2's defaults are `*: allow` and would approve every
    native tool. The default is `ask`.

### `plugin/discover.ts` · `known-models.ts` · `catalog.ts` · `cache.ts` · `sessions.ts` · `compat.ts`
- `discover`: a **short-lived** ACP connection → `availableModels`, `modes`,
  `promptCapabilities`, agent version, and the custom agents. It runs in the location's folder
  (`workingDirectory`: its real path, or its nearest parent that exists), because the project's agents are
  looked up from there. OpenCode lists a location's models once every plugin has set up, and each session without a project is a new location,
  so the setup waits for it only when something was never known: expired entries are used at once and
  refreshed in the background, and `listingState` gives one entry to all the folders that add nothing.
  Every answer reaches all the open locations (`agentListeners`, process-global), and the ones whose
  models it changes reload the provider.
- `known-models`: the `claude-…` ids that Claude Code listed, or finished a turn on, in the last 14 days
  (`known-models.json`, one entry per account). What is registered is its last list plus those:
  `discovery.json` keeps the answer as it came. An account without an entry starts with what earlier
  versions left: the last list, and the models with a learned context window. So `sync` empties the
  entries instead of deleting the file.
- `catalog`:
  - model metadata from `~/.cache/opencode/models.json` (or models.dev);
  - effort `variants` (low, medium, high, xhigh, max);
  - the agent's `default` maps to the Opus family.

  `buildModels` serves the CLI and diagnostics; `buildModelsInfo` produces the `Model.Info[]`
  for `provider.transform`.
- `cache`: TTL caches in `~/.acp-model-provider/`.
- `sessions`: the `sessions.json` registry (OpenCode session id ↔ ACP sessionId, plus
  usage, conversation key and id prefixes). It is pruned to 30 days / 500 entries.
- `compat`: load-time warnings when OpenCode or `claude-agent-acp` is outside the tested range.

### `provider/factory.ts` · `env.ts` · `history.ts` · `recorder.ts` · `bin/cli.ts` · `log.ts`
- `factory.ts`: the provider factory. One shared `ACPOrchestratorModel`, plus an
  `ACPModelView` per model id. The orchestrator is shared across factory calls with the same
  agent config (module-level map keyed by the resolved config): V2 builds one SDK instance per
  distinct model `settings`, and each effort variant is such a setting.
- `env.ts`: config from environment variables.
- `account.ts`: another Claude account under a running conversation. Claude Code drops the thinking written
  under another organization, so `carriedReasoning` (`model.ts`) sends its summaries as text, before each
  prompt that follows a change (`<your_earlier_thinking>`).
  - Who is signed in comes from Claude Code's state file (`~/.claude.json`), read at every step. Claude Code's
    own warning arrives with the answer, too late for that request.
  - What can't be read comes from the transcript: thinking written after a `credential_org` mark of another
    organization, back to the last summaries sent or the last compaction (with the messages that one left as
    they were, `preservedMessages`).
  - Claude Code may notice the change one request later than the bridge. Its warning makes the bridge look
    again at the next step, and so does an aborted turn, which may not have reached the transcript.
  - After a change, `selfCompact` waits for them to be sent: compacted before, that thinking would be lost.
- `recorder.ts`: the `ACP_RECORD` recorder (§5).
- `bin/cli.ts`: the `sync` command (`npx opencode-claude-code-acpbridge sync claude-agent-acp`).
- `log.ts`: the shared logger.
  - Daily file log in `~/.acp-model-provider/logs/acp-YYYYMMDD.log`. `ACP_LOG=0` turns it off;
    `ACP_LOG_DIR` moves it; `ACP_LOG_DAYS` (default 14) sets how many days of files are kept.
  - `ACP_DEBUG=1` adds the debug lines on stderr.

---

## 4. Key flows

### Deferred tool call (the core of "OpenCode orchestrates")
1. `doStream` receives the prompt and the tools. The provider exposes the tools through
   `McpHost` and sends the prompt to the agent.
2. The agent decides to use a tool and calls the `mcp-runtime` MCP server, which forwards
   `callTool` over TCP to the `McpHost`.
3. `McpHost.onToolCall` → the provider **emits to OpenCode**
   `tool-input-start/delta/end` → `tool-call` (with the **real** tool name) →
   `finish("tool-calls")`, and **leaves the MCP `callTool` pending**.
4. OpenCode runs the tool (permissions, TUI) and brings the `tool-result` in the **next**
   `doStream`.
5. The provider detects the continuation (`detectContinuation`) and calls
   `McpHost.resolveToolCall(id, result)`. The MCP `callTool` finally answers and the agent
   continues the same turn.

Details:
- **Grouping by step.** Tool calls are grouped per step (`addStepItem`/`closeStep`). Read-only
  ones wait `toolBatchMs` for their siblings, and all of them leave with a **single** `finish`.
- **Late calls.** Calls that arrive once the stream has closed are queued (`queuedItems`) and
  leave at the start of the next continuation.
- **Messages after the results.** If the continuation brings messages after the tool results
  (a steer, a `<system-update>`, a subagent result, the max-steps prefill), they go into the
  running turn: as a queued prompt, or appended to the last result when the agent doesn't
  support `promptQueueing`.
- **Aborts.** If a result is `aborted` and a new message follows, the old turn is cancelled and
  the message goes as a new turn.
- **Cancelled calls.** An agent `notifications/cancelled` withdraws a call that hasn't been
  emitted yet.

### Sessions: incremental messages (the central requirement)
ACP is a live session: the agent remembers everything already sent. So **re-sending the
whole history every turn burns tokens and breaks the prompt cache** (commit `4a7d7be`, 0.8.0).
OpenCode, on the other hand, always builds the full prompt. The provider decides what actually
travels:

- **Reuse** (same process, same conversation): the fingerprints detect an *append* and only
  the **tail** is sent, without the agent's own output. Nothing is re-sent and the cache stays
  warm. Turns by another model (after a model switch) travel as `<other_model_turn>`.
- **Resume** (new process): the `context` hook brings `resumeId`/`resumeLen` from the
  `sessions.json` registry. If the history grew without diverging and the conversation key
  matches, `unstable_resumeSession(acpSessionId)` resumes it and only the unseen part travels. The
  results of its last tool calls, if no live turn was left to take them (`lateCalls`), go first, as
  `<latest_tool_calls>`: also that they were declined or cancelled (a reload cancels a pending
  `question`), as Claude Code's transcript only says "interrupted by the user".
- **The same request again** (after an error, OpenCode tries several times): Claude Code already wrote the message
  down, unanswered, so the session goes back to right before it (`askedAgain`, a copy cut at the turn's checkpoint)
  and gets it once. The copy of a try that fails too is deleted (`retryCopy`). The first message of a conversation
  starts a new session. With no cut point, the user's last messages go again, and in the middle of the work
  "Continue from where you left off." (`againBlocks`).
- **Profile change** (`cfgKey`): fork of the live session with the new options, no replay.
- **System prompt change** (only when it travels: `append`/`replace`): a new session with a
  bounded replay.
- **Revert:**
  - with `smartRevert` (default on), the session is forked back to the point before the
    reverted message (`resumeSessionAt`, from the transcript checkpoint), with no replay;
  - if that isn't possible, a new session with a bounded replay.
- **Side question** (`/btw`): a fork of the session, live or registered, deleted once it has answered
  (`startSide`).
- **Compaction:** served in the live session (see `serveCompaction`), or in a fork while it is busy. With `historyMode: "v2"`
  the resulting `<conversation-checkpoint>` goes to the same session, unless it is still as big as it was
  (`uncompacted`).
- **Any other divergence:** a new session with a bounded replay.

### Mode and effort per agent
Per-agent options travel like this:
1. They live in `plugins[].options.agents.<name>.options`, because V2's `Agent.Info` has no
   `options` field.
2. The `context` hook puts them in `event.options` on every call.
3. V2 nests them as `providerOptions.<providerID>`.
4. `doStream` reads them (`effectiveCtrl`).
5. `setSessionMode`/`setSessionConfigOption` apply them live.

The effort chosen as a **model variant** (`acp/default#high`) lands in the same place, through
the variant's `settings`. An explicit `effort` of the agent wins (request > model defaults).
`effort` is applied live only when the model exposes levels in `session/configOptions`; otherwise the
session is re-opened with it (see `applySessionConfig`), and if that fails it's a non-fatal warning.

### Permission bridge (native tools)
When the agent uses a **native** Claude Code tool that OpenCode can't run for it (Skill,
NotebookEdit, WebSearch, native subagents, ExitPlanMode…), Claude Code calls
`requestPermission` (ACP). The provider routes the decision:

1. **Rules first** (`evaluate` in `bridge-rules.ts`). With `ocAgent`, the native tool name
   (the first word of the ACP tool title) and its target (the skill name, the notebook path,
   the command…), it looks at the published rules and `always.json`.
   - `allow`/`deny` decide with **no dialog**.
   - `action:"*"` rules are ignored, and the default is `ask` (fail-safe).
2. **`ask` → a `question` dialog.** `onRequestPermission` returns a pending Promise and
   **emits to OpenCode** a tool call of OpenCode's own **`question`** tool
   (`{questions:[{question, header:"Permission", options:[Allow once, Always allow, Deny]}]}`),
   then `finish` (same pattern as a tool call). OpenCode runs `question` and the dialog shows
   up in the TUI.
3. **The answer.** The next `doStream` carries the `question` result.
   - `detectContinuation` tells it apart from tool results (`pendingPermissions` vs
     `pendingTools`), and `questionVerdict` parses it: the exact label of the typed output
     (`{answers:[["Always allow"]]}`), or the rendered text (`"q"="Always allow"`).
   - `Always allow` stores the rule in `always.json` (`addAlwaysRule`).
   - **Anything ambiguous fails CLOSED** (deny), including a free-form typed answer.

Robustness:
- **Cancel.** In V2, OpenCode reads each stream to the end, so a cancel is a **real abort**
  (`onCancel` → `abortTurn`).
- **Draining.** Ending a turn drains `pendingPermissions` as deny, so the agent never hangs.
  A request that arrives with the stream closed is **queued** for the next continuation.
- **Ids.** Question ids carry the session's own prefix (`<idPrefix>perm_N`).
- **No `question` tool.** If the agent lacks `question` (`hasQuestion` from the hook), the
  request is denied with a reason.
- **ExitPlanMode.** It shows the agent's real options (`askPlanApproval`); a typed answer
  rejects the plan and reaches Claude as feedback.

### Billing (subscription vs extra usage)
Anthropic classifies the session by its **system prompt**. Forwarding OpenCode's
(`append`/`replace`) makes it a third-party app, billed as *extra usage*. With `pointer` (the default) or `preset`
(the opt-out) it stays on the **subscription**.
This was established empirically (`scripts/verify-billing.mjs`); see the billing section of
the README.

---

## 5. Build and tests

```bash
npm install
npm run build            # tsc → dist/
npm test                 # tsc + node --test "test/*.test.mjs"
npm run check:install    # installs the packed package like OpenCode does and loads it
```

**Before touching history sync**, run `npm test`. What the suite contains:
- **Fake agent.** `test/fake-agent.mjs` speaks real ACP and drives the real `mcp-runtime`.
- **Characterization.** `test/characterization.test.mjs` pins the behaviours that must stay
  (KEEP) and every bug fixed so far.
- **Real fixtures.** `test/fixtures/v2/*.jsonl` are **real** OpenCode V2 prompts, recorded with
  `ACP_RECORD=<dir>` and anonymized with `scripts/sanitize-recording.mjs`.
- **Other suites.** `plugin`, `sessions`, `fixtures` and `compat`.

A change to `history.ts` without a real fixture behind it doesn't go in: this logic has
broken several times (0.8.0, 9299af9).

**Switching `historyMode` from `shadow` to `v2`:**
1. Use OpenCode normally for a while in `shadow` (the default).
2. Look for `shadow-diff` lines in `~/.acp-model-provider/logs/acp-YYYYMMDD.log`. Each one is
   a turn where the anchor fingerprint would have decided differently.
3. If they only show cases where `v2` avoids a needless reset, set
   `claudeCode.historyMode: "v2"` (or `ACP_HISTORY_MODE=v2`).

**Smoke test in OpenCode V2** (a test project whose `opencode.json` loads the plugin by its
absolute directory path):

```bash
cd <project> && ACP_DEBUG=1 opencode run --standalone --agent claude -m acp/default "reply only: ok"
```

Check the log, in this order:
1. `loading plugin`;
2. `[acp-plugin] auto-registered provider 'acp' … models: …`;
3. `agents registered: claude, claude-plan (exclusive mode only)`;
4. `[acp-orchestrator] connected to agent`.

Notes:
- `opencode run` **without `-m` ignores the agent's `model`** and uses the global model from
  config: that's how the V2 CLI behaves.
- The bridge's `question` dialog needs the interactive TUI.

**Verification scripts** (`scripts/`, not published to npm; they need `dist/`). They run
against the real `claude-agent-acp`; `VERIFY_MODEL=haiku` makes them cheaper.

| Script | What it checks |
| --- | --- |
| `verify-session-continuity.mjs` | session reuse across turns, revert without memory of undone turns |
| `verify-interleave-fix.mjs` | another model's turns in between are caught up |
| `verify-stream-integrity.mjs` | tool calls, reasoning block, text not cut |
| `verify-smart-revert.mjs` | a revert forks the session instead of replaying (`ACP_RECORD` decisions) |
| `verify-side-call.mjs` | a `/btw` during a tool and during an answer, and a compaction between two steps: they know the conversation, the turn finishes whole, and nothing is left of them |
| `verify-billing.mjs` | every native feature keeps usage on the **subscription** |
| `spike-permission-bridge.mjs` | the permission bridge end to end (approved creates the file, denied doesn't) |
| `check-install.mjs` | `npm pack` + install like OpenCode, then load the plugin and provider |

**Spikes** (without OpenCode): `.mjs` scripts inside the repo that import `../dist/...` and use
the AI SDK's `streamText` or the ACP SDK directly:

```js
import { streamText } from "ai";
import { createACPModelProvider } from "../dist/index.js";
const model = createACPModelProvider({ command: "claude-agent-acp", claudeExecutable: "…" }).languageModel("sonnet");
for await (const p of streamText({ model, prompt: "say ok", providerOptions: { acp: { mode: "bypassPermissions", effort: "low" } } }).fullStream) { /* … */ }
```

**Inspecting what the provider sends:** set `ACP_RECORD=<dir>`. Each conversation gets a JSONL
file with:
- the prompt OpenCode sent, with large payloads cut;
- the decision taken (`new` / `reuse` / `continuation` / `side` / `smart-revert` / `shadow-diff`…);
- the blocks that actually went to the agent.

Cost note: a real prompt counts against your subscription. Inspection spikes (discovery,
building config, `setSessionMode`) spend no tokens.

---

## 6. Extending

- **New built-in agents:** they come from `claudeAgentDefs()` in
  `plugin/pairing.ts`, called by `agentDefs()` in `plugin/index.ts`.
  - Each entry is `{ name, description, model, variant, options }`.
  - Users replace the whole list with a plain-object `plugins[].options.agents` (no merge
    with the built-in profile), or turn it off with `agents: false`.
  - `model` and `description` are only filled when the user hasn't set them in OpenCode's
    `agents` section.
- **New per-call parameters:** add them to `ClaudeCodeControl`.
  - Read them in `effectiveCtrl`, adding the key to its allow-list so it can come per agent.
  - If they apply at runtime, apply them in `applySessionConfig`. The available calls are
    `setSessionMode`, `setSessionConfigOption` and `unstable_setSessionModel`.
- **More model metadata:** `catalog.ts` (`buildModels`/`matchCatalog`).
- **Another ACP agent (not Claude Code):** the provider is generic ACP; the command and binary
  come from the options. The Claude-specific parts live in `claude-config.ts`.

---

## 7. Non-obvious design decisions

- **Common native tools disabled.**
  - What: `disallowedTools` on the built-in agents covers Bash, Read, Write, Edit, MultiEdit,
    Glob, Grep, WebFetch and TodoWrite, plus `tools: []` in the clean brain.
  - Why: two executors would break "OpenCode orchestrates", and what a native tool reads never
    reaches OpenCode's history. After a switch to another model that content would be gone.
- **The MCP runtime runs with `node`, not `process.execPath`.** Inside OpenCode,
  `process.execPath` is the `opencode` binary, which doesn't run an arbitrary JS script.
  Override with `ACP_RUNTIME_NODE`.
- **Isolated config dir needs the credentials link.** An empty dir breaks auth, so
  `~/.claude/.credentials.json` is **linked** in.
- **`systemPromptMode: "pointer"` by default.** `pointer` keeps one fixed system prompt and carries
  the client's text in the first message (README, Billing). Only `append` and `replace` forward
  OpenCode's system prompt and trigger *extra usage*; `preset` is the opt-out, and the suites written
  for it set it explicitly (`setup()` in `test/helpers.mjs` does).
- **EPIPE hardening.** When the agent closes (e.g. after an API error), sockets and pipes raise
  EPIPE. This is handled in `model.ts`, `discover.ts`, `mcp-host.ts` and `mcp-runtime.ts`.
- **The `default` model.**
  - What: `default` is Claude Code's recommended model, an Opus with a 1M context.
  - Observed: `sonnet[1m]` is billed as *extra usage*.
