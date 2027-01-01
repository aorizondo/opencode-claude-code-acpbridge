# Changelog

All notable changes to `opencode-claude-code-acpbridge`. The format is based on
[Keep a Changelog](https://keepachangelog.com/) and versions follow [SemVer](https://semver.org/).

> **OpenCode V2 only since 0.9.0.** Versions 0.9.0 and later load only in OpenCode V2. If you
> are still on OpenCode V1, stay on 0.8.x. See [MIGRATION_V2.md](MIGRATION_V2.md).

## [Unreleased]

## [0.22.0] — 2026-12-31

### Added

- **OpenCode's tools can be called by their bare names.** `shell` or `tools.read`, copied from a skill, a file or an
  earlier turn, failed with "No such tool available"; Claude Code now takes them for `mcp__host__shell` and
  `mcp__host__read`.

### Fixed

- **Claude got only the first 2 KB of a long result.** Claude Code keeps anything over 50,000 characters in a file, and
  OpenCode cuts its own results just above that: every long one was lost, mostly those of `execute`. They arrive
  whole now, which also means they count whole.
- **Each retry left one more copy of your message in the session.** While the network was down, Claude ended up with the
  same message ten times. A message that failed is now asked again in a session that doesn't have it.
- **A picture returned by a tool looked like a message from you** ("The user sent a new message while you were
  working"). It is now in the tool's result. PDFs still go in a message: a result can't carry them.
- A failed tool was told as any other result; Claude Code now knows it failed.
- A file inside a result that Claude can't be shown is named instead of left out.
- A request the API never answered kept a turn waiting 4 minutes, and 10 more on the next try. It is now asked again
  after 2. Answers begin in under 30 seconds in 999 of 1000 requests, and a long one is not cut. Set `API_TIMEOUT_MS` in
  `env` for another limit; behind a gateway (`ANTHROPIC_BASE_URL`) nothing changes.
- Claude Code opened the `@file`s named in a message by itself, outside OpenCode's permissions.
- `CLAUDE_CODE_EFFORT_LEVEL`, `CLAUDE_CODE_SIMPLE` and `MCP_TOOL_TIMEOUT` of the shell OpenCode was started from won over
  the effort you picked, the login and long tools. They now count only in the plugin's `env`.

## [0.21.1] — 2026-12-31

### Fixed

- **A compaction wrote the whole conversation to the cache again** when OpenCode's `compaction` agent has a model of
  its own (a cheap one, usually): each model has its own prompt cache. Measured in real use: 28 of 39 compactions,
  some 300,000 tokens each. The summary is now written by the conversation's own model and effort while its cache is
  alive, so it reads what is already there; after that, OpenCode's choice is used as before.
  `claudeCode.compactionModel: "requested"` always uses OpenCode's choice.
- A compaction was asked of a model that had run out of usage, even after switching to another one.

## [0.21.0] — 2026-12-30

### Added

- **A conversation keeps its thread when the Claude account changes** (`/login`, or a tool that switches
  accounts). The reasoning of the newest models only works in the account that produced it, so Claude went on
  without any of it. It now gets the summaries of that reasoning with your next message, or with the next tool
  result in the middle of a turn. `claudeCode.carryReasoning` sets how much (200,000 characters by default) or
  turns it off.

### Fixed

- **Claude Code's warning about it was written into the answer** ("Claude can't use thinking from another
  organization"), and OpenCode kept it as Claude's words. It is now a line in the reasoning block.

## [0.20.3] — 2026-12-30

### Fixed

- **Opus 5.6 and Sonnet 5.6 came and went from the model list**, and a session on one of them stopped with
  `Model unavailable: acp/claude-opus-5-6`. Claude Code takes its list from Anthropic, and while the 5.6 models
  replace the 5.5 ones the same account gets two versions of it: one has them as `claude-opus-5-6` and
  `claude-sonnet-5-6`, the other as what `opus` and `sonnet` stand for, which Claude Code before 2.1.354 hides.
  A model that Claude Code listed, or answered with, in the last 14 days now stays in OpenCode's list; it runs
  the same when Claude Code leaves it out. To have them always, also update Claude Code to 2.1.354 or later.
- **A change in the models showed only from the next start.** It now shows at once in every open project,
  without stopping a running turn: also when `opus` starts to stand for another model.

## [0.20.2] — 2026-12-29

### Fixed

- **What other plugins change in the history was taken for a revert.** With a plan note that changes at
  every step, or a secret redacted later in the old messages, the Claude session was copied and part of the
  conversation sent again on every message, or all of it in a new session. While Claude's last tool call is
  still in the history, nothing was undone. Claude keeps the messages as it first got them: a secret that a
  plugin redacts later stays in the session that already read it.
- **The result of a tool was lost when OpenCode reloaded its plugins while it ran**, when the agent process
  died, or when it took more than two hours (a question answered the next day). Claude got an empty prompt,
  and called the tool again or gave up. The result now goes with the next prompt, or how the tool ended: a
  reload cancels a pending question, and Claude took it for an interruption of yours.
- **A conversation could forget everything said since a plugin reload.** The instance of the provider that
  OpenCode had replaced went on waiting for that tool. Two hours later it gave up, and Claude Code took that
  old point for the end of the conversation when it next opened it. It now lets go of the session first.
- **A request repeated after an API error in the middle of the work** asked Claude the same question again, or
  sent it an empty prompt. It is told to go on.
- **A tool result that quotes OpenCode's record of an interruption** (`"type":"aborted"`, as in this package's
  own source) stopped the turn, and was lost, when a plugin's note or a message of yours came with it.
- **From the ninth time a conversation was opened**, Claude's latest tool calls reached it after a restart as
  another model's: the registry kept the oldest id prefixes, not the latest.

## [0.20.1] — 2026-12-29

### Fixed

- **`/btw` was answered in the main conversation, and its panel failed.** OpenCode sends a side question
  (`session.generate`) with the conversation's id and its tools, so it was taken for the user's next
  turn: the running one was cancelled and the texts got mixed. It is now answered by a fork of the
  Claude Code session, deleted right after: it knows the whole conversation, reads its prompt cache and
  runs no tools, and the conversation never sees it.
- **A compaction in the background of a turn stopped that turn.** Same cause. With the session busy, a
  fork answers it; with no live session, a fork of the registered one, instead of adding the request to
  the conversation as a turn.
- **A long turn could compact again and again.** A compaction between two steps of a turn was taken for the
  turn's next step: the summary was written inside the running session, which stayed as big as it was, so
  OpenCode compacted again a step later, or the turn ended with no answer. A fork writes it now, and the
  turn goes on in a new session that starts from the checkpoint (`historyMode: "v2"`).
- **Claude could miss messages after a compaction** (`historyMode: "v2"`). A session that had compacted
  together with OpenCode skipped OpenCode's checkpoint, but the last messages are only there (a message of
  yours interrupted by the compaction), and it may be a later one, of another model. It always reads it now.
- **A compaction that failed compacted the session after the next turn**, although OpenCode had compacted
  nothing.
- **A compaction's summary lacked what other models had done** since Claude's last turn.
- **Effort on models your Claude Code doesn't list yet** (Opus 5.6 on Claude Code 2.1.352). The agent
  offers no effort for them, so a session that changed to one ran at Claude Code's own (`medium` instead
  of `xhigh`), with only a warning in the log. The session is re-opened in a new process at the effort you
  picked, with its context.
- **Every new folder launched Claude Code just to list its agents**, and its models waited for that
  (about 3 s). OpenCode's sessions without a project get a new folder each. The folders that bring no
  agents or plugin settings of their own now share one list, and an expired list is used at once and
  refreshed in the background.
- **A project's own Claude Code agents were not offered.** They were asked for in the server's folder, not
  the project's. Their files are looked up as Claude Code does: from the session's folder (its real path, when
  it is reached through a link) up to the root of the repository, or in the main checkout for a linked
  worktree whose root has none.
- **Undoing a message in a folder reached through a link** replayed the whole conversation in a new session.
  Claude Code files its transcripts under the folder's real path, where they are looked for now.
- **A model stayed capped at 432k until the next start.** OpenCode 2.6 caps Claude models by itself, and the
  first window Claude Code reported was not announced when it matched the catalogue's figure (1M).
- **A session whose folder was deleted** kept retrying for 85 s and then showed the agent's raw error. It
  fails at once and says which folder is missing.
- **OpenCode 2.6 didn't show the text of the bridge's errors** (usage limit, `/restart-acp`, reserved
  model), only "Provider request failed with HTTP 402". It reads the response body, which now carries it.
- The reset time in the usage-limit message could end in a stray `{`.

## [0.20.0] — 2026-12-27

### Added

- **OpenCode follows when Claude Code switches models by itself** (`followModelSwitch`, default
  `true`). When its safeguards decline a request, Claude Code goes on with a fallback model for the
  rest of the session (Sonnet 5.6 → Sonnet 5, Opus 5.5 → Opus 4.8), also in the middle of a turn.
  The agent reported it (`config_option_update`) and the bridge ignored it: OpenCode kept showing,
  costing and describing to Claude ("Your Model") the model it had left. Its session is now moved to
  the one that runs, with the same effort variant when it has it, and a restart resumes on it.
  Picking the old model again goes back to it; a model picked meanwhile is left alone. A `/model`
  typed as a prompt is followed too.

### Fixed

- **The fallback's context window was learned for the model that was left** (`contextWindows`), and
  kept on disk. It is stored for the model that ran.
- **`ACP_RECORD` writes its lines in order.** Two decisions recorded close together were written at
  the same time and could land swapped in the file.
- **The bridge no longer forces the old model back** when it re-opens or forks a session that Claude
  Code moved to a fallback, which got the same request declined again.

## [0.19.3] — 2026-12-22

### Changed

- **The models.dev catalogue costs ~2 ms per project instead of ~230 ms.** Picking the fresher of
  OpenCode's copy and the plugin's own parsed OpenCode's file (~5 MB, every provider) on every
  project's setup, even when the plugin's own copy won — about 0.2 s per open project before its
  models could show. Their dates are compared first, OpenCode's copy is parsed only when it is the
  fresher one, and once per version of the file for the whole process.

## [0.19.2] — 2026-12-22

### Changed

- **Startup no longer waits for the agent when the discovery cache expired.** The models were
  discovered again (the agent spawned, seconds) on the first start after an hour, and OpenCode lists a
  location's models only once every plugin has set up, so they all appeared that much later. The
  provider now registers at once with the last known models and the agent is asked again in the
  background; a model it added shows from the next start. Only a start with no cache at all waits.

## [0.19.1] — 2026-12-22

### Fixed

- **Calls to tools that "don't exist" (`⚙ shell — failed`).** OpenCode's tools reach Claude as
  `mcp__host__<tool>`, but every prompt around them names them bare — OpenCode's, the agents' and
  plugins' instructions, AGENTS.md, the tool descriptions, other models' calls replayed as
  `<tool_call name="shell">`. Claude now and then copied the bare name (`shell`, `read`, `grep`,
  `execute`, `hindsight_search_pages`…), got "No such tool available" and often repeated it. What
  Claude reads is now rewritten to the names it has, for any prompt: the request's tool names, a
  distinctive one (`_`, `-`, `.`, a digit) wherever it stands, a plain word only in code form
  (backticks, a call, "the read tool"); prose, fenced code, tool outputs and the user's messages are
  left alone. The session keeps its identity (the raw system prompt), and a rewritten system prompt
  was checked to still bill as the subscription.

## [0.19.0] — 2026-12-22

### Changed

- **Claude Code's auto memory is off by default** (`claudeCode.autoMemory`, default `false`).
  The clean brain kept one thing from `~/.claude`: Claude Code injects the project's auto memory
  (`<configDir>/projects/<project>/memory/MEMORY.md`, "user's auto-memory, persists across
  conversations") into every new session whatever the setting sources and the system prompt mode,
  so Claude went on reading it and updating those files through OpenCode's tools, which
  `memoryAccess` allowed without a prompt. The agent now starts with
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` unless that variable is already set, and `memoryAccess`
  defaults to `claudeCode.autoMemory`. The files already there are left as they are. To keep the
  previous behaviour: `"claudeCode": { "autoMemory": true }`.

## [0.18.3] — 2026-12-22

### Fixed

- **Fable announced with the wrong limits.** `acp/fable` (Fable 5.2) matched nothing in the
  models.dev catalogue — the alias fallback only knew opus, sonnet and haiku — so OpenCode got a
  200K window, an 8K output limit and no cost for a 1M / 128K model. Switching a long conversation
  to it made OpenCode compact before its first turn. Aliases now take the model Claude Code labels
  them with ("Fable 5.2" → `claude-fable-5-2`, "Opus 5.5" for `default`) and fall back to the
  newest of their family, fable and mythos included.
- **A months-old catalogue was used as if fresh.** The plugin read OpenCode's models.dev copy
  whatever its age, and OpenCode's own download (≈7 MB) times out on a slow link, so models
  released since (Fable 5.2, Sonnet 5.5, Haiku 5.5) were missing and their aliases got older
  models' limits and prices. The fresher of OpenCode's copy and the plugin's own is used now; when
  both are over a day old, models.dev is downloaded in the background (up to 3 min, not retried
  for 10 min after a failure) for the next load. `npx … sync` waits for that download.

## [0.18.2] — 2026-12-22

### Fixed

- **Usage limits recognised by their real wording.** "You've hit your session limit · resets …" was not
  taken for a usage limit (only "hit your limit" was), so OpenCode retried it for about 84 s; and any
  "… limit reached" (Claude Code's "Context limit reached · /compact or /clear") or a stray 429 in an
  error's text was reported as a usage limit. Found while porting these fixes to acp-openai-gateway.
- **The file lock removes only its own lock file**, never one another process took over as stale.

## [0.18.1] — 2026-12-22

### Fixed

- **Agents no longer stall after a compaction.** After OpenCode compacts a session, or the bridge
  compacts one past `autoCompactPct`, Claude Code runs a native `/compact` (1.5–3 min on a 300–400k
  context). The next turn waited for it with no output at all, so it looked hung and was often
  cancelled. If the `/compact` passed 3 minutes, the turn went on while the session's output was still
  hidden: its tool calls never reached OpenCode, and the agent waited forever for them.
  - The waiting turn now shows a progress line (a reasoning block refreshed every 15 s).
  - The wait is up to 10 minutes (`claudeCode.compactWaitMs`); past that the `/compact` is cancelled and
    the turn goes on with its output visible.
  - Cancelling the waiting turn no longer cancels the compaction.
  - A cancelled `/compact` is not taken for a finished one.

## [0.18.0] — 2026-12-21

### Added

- **`/restart-acp`: restart the Claude Code agent without restarting OpenCode.** Stops the
  `claude-agent-acp` process (SIGTERM, then SIGKILL after 3 s) after closing every live Claude Code
  session agent-side. Conversations stay linked in the registry, so each one's next message spawns a
  fresh agent and resumes the same Claude Code session, with no history replay. A turn running at
  that moment fails at once with a non-retryable error (send it again). Picks up a new
  `claude-agent-acp`/`claude` binary or a changed environment, and clears a hung agent. The plugin
  reaches the provider's agents through a process-global registry, since OpenCode may load the two
  as separate module instances.

### Security

- **Permission answers are read exactly.** OpenCode V2 hands the `question` answer back as text
  (`"<question>"="<answer>"`), and the bridge searched that whole text for "allow once" / "always
  allow". The question carries the command or path the agent asked about, so `echo "always allow"`
  answered with **Deny** ran (and saved an always-rule). The answer is now read right after the exact
  question asked and must equal one of the dialog's labels; anything else denies.
- **ExitPlanMode with claude-agent-acp ≥ 0.112.** Approving the plan in the dialog rejected it (the
  rendered answer never matched an option, so it went back to Claude as "feedback"), and an `allow`
  rule for `ExitPlanMode` picked the first option the agent lists: auto mode, bypass permissions or
  clear context. The agent's `exit-plan-*` ids are now known: a rule approves with "manually approve
  edits", and the option you pick in the dialog is the one applied.
- **"Always allow" for shell commands.** A chained, piped, substituted or redirected command
  (`git status; curl … | sh`) is no longer offered "Always allow", and a glob rule such as `git *`
  never approves one (it asks instead). For wrappers (`sudo`, `bash`, `python`, `npx`…) the rule is
  the exact command, not `sudo *`.
- **Rules match the real tool name, per project.** claude-agent-acp ≥ 0.112 titles a Bash request
  with the command itself, so the rule key was the command's first word (`git`) instead of `Bash`; the
  name now comes from the agent's `tool_call`. The rules of each OpenCode location are kept apart, so
  two projects configuring the same agent differently no longer overwrite each other. `always.json`
  is re-read when another OpenCode process changes it.

### Fixed

- **A dead agent process no longer hangs OpenCode.** When `claude-agent-acp` died mid-turn the ACP SDK
  never settled its pending requests: the turn waited forever, and every later turn wrote to the dead
  process. The bridge now watches the process and its stream: live turns fail at once (OpenCode retries,
  which starts a new agent that resumes the Claude Code session) and the dead connection is dropped.
- **Readable errors.** Errors the agent returns as JSON-RPC objects reached OpenCode, and the log, as
  `[object Object]` ("onStart error: [object Object]"); they are now Errors with the agent's message.
- **`/restart-acp` covers every turn.** A turn still opening its session fails with the restart error
  instead of hanging; a turn waiting on OpenCode's tools fails when their results come back instead of
  continuing an unfinished tool loop in a new session; the old sessions' `session/close` is awaited
  (1.5 s at most) before the process is stopped; an agent stuck while starting up is stopped too
  instead of making the command wait; and a turn that arrives meanwhile starts the new agent without
  being affected by the old one.
- **A cancelled turn stays cancelled.** Cancelling while the session was still opening (or while a long
  history was being primed) still sent the prompt, so Claude ran a turn nobody read. Text the agent was
  still streaming for a cancelled turn could open a block the next turn never closed.
- **Smaller fixes in the turn lifecycle.** A failed session setup no longer leaks its tool-host listener;
  a tool-less side call (title, summary) no longer replaces the conversation's registry link; resuming a
  session that was just dropped waits for its close; a late end of a turn no longer cancels or closes the
  same Claude Code session resumed by a newer one; a failure inside the prompt handlers still ends the
  stream; calls batched for a failed step are released; a model switch no longer reports the previous
  model's context window.
- **Session titles.** The title hook read OpenCode's title prompt as if it were the user's message and
  dropped the `<message>` block that holds the user's words, so sessions were titled "Here is the first
  message of the conversation:". The title now comes from that block, and a retitle of a longer
  conversation uses its latest user request.
- **Several projects in one OpenCode.** OpenCode V2 loads one plugin instance per location, and some
  state was shared between them:
  - a second project loading while the first registered the provider skipped its own registration;
  - the Claude Code agents imported for one project could remove or overwrite another project's agent
    of the same id;
  - discovery and the project's `.claude/agents` used the server's working directory instead of the
    project's.
- **Shared files under `~/.acp-model-provider`.** `sessions.json`, `always.json` and the caches are
  updated under a lock and written atomically, so two OpenCode processes no longer drop each other's
  links or rules, and a truncated cache file is rewritten instead of blocking every later write.
  Learned context windows are merged with what other processes learned, and a model is only reloaded
  when its announced window really changes.
- **Plugin robustness.**
  - The models.dev fetch at start has a 5 s timeout (and falls back to the last catalogue).
  - The discovery cache key includes the gateway URL and the plugin's `env`.
  - One failing event no longer stops the pairing/revert watcher.
  - Every hook is released on unload even when one fails.
  - `/restart-acp` reports agents that could not be stopped.
  - `/session-import-acp` waits until the agent has streamed the whole session, and works in `preset`
    with a custom `agents` record.
  - Ephemeral agents (discovery, import) close their session before being stopped.
  - Model ids that merely contain "1m" are no longer taken for 1M variants.
  - Memory access no longer treats `<configDir>/projects/../memory` as a project's memory.
- **`nativeSkills` as a list now works.** The list went into Claude Code's `settings` as `skills`, which is
  not a setting Claude Code knows, so it did nothing (the `Skill` tool came with no skills). It now loads
  your skills like `true` (hooks off) and enables only the listed ones through the SDK's `skills` option.
- **ACP layer and packaging.**
  - `maxThinkingTokens` is honoured when `thinking` isn't set; the default `thinking` overrode it.
  - The isolated config dir links the credentials of `CLAUDE_CONFIG_DIR` when that is set, not
    always `~/.claude`.
  - When the agent's MCP runtime goes away, its pending tool calls end like a cancel instead of
    waiting forever.
  - A cancelled call no longer leaves an entry behind in the runtime.
  - Stopping a session releases a pending tool-list refresh at once.
  - `npx opencode-claude-code-acpbridge sync` runs without OpenCode's `@opencode/plugin`, clears the
    custom-agents cache too, and discovers with the same config dir as the plugin.
  - Daily logs are kept 14 days (`ACP_LOG_DAYS`) and their lines stay in order.
  - `ACP_STREAM_CLOSE_TIMEOUT_MS` that isn't a number falls back to the default instead of
    disabling it.
  - `claude` is looked up on the PATH once per process.
- **Models announce their real context window.** The window came from models.dev, which doesn't
  know the account: `acp/haiku` was announced with 200k while Claude Code runs it with 1M, so
  OpenCode's usage meter and compaction were off. The window Claude Code reports at the end of each
  turn (`result.modelUsage[].contextWindow`, forwarded as `usage_update.size`) is now kept per model
  (`context-windows.json`) and applied with a model transform + reload. `/context` is not used: before
  a real request it answers with a provisional figure. New option `contextWindows`: an object sets
  windows by hand, `false` keeps the catalogue figures.

## [0.17.2] — 2026-12-17

### Fixed

- **Concurrent plugin instances no longer storm the ACP agent at startup.** With the 1 h discovery
  cache expired, every instance ran its own `discoverAgent`; when many directories load at once most
  spawns exceeded the 30 s timeout, discovery failed and the `acp` provider registered no models, so
  the Claude Code models disappeared from the picker. Discovery and the custom-agent listing are now
  single-flight per process, the default discovery timeout is 60 s, and a failed discovery falls back
  to the last cached models (TTL ignored) so the provider keeps its models.

## [0.17.1] — 2026-12-17

### Fixed

- **Child/lane sessions no longer report their whole context as uncached input.** A tool-call step
  that ends before any `PromptResponse.usage` (the normal case in a subagent session, which is one
  prompt with many tool steps) had no cache ratios, so `usageNow` billed the full context as
  `input` with `cache.read = cache.write = 0`. OpenCode then priced every step at full input rate
  (a $23 oracle lane that Claude Code's own transcripts show as almost fully cached). The previous
  request's context is now reported as the cached prefix and only the growth as new input; with no
  earlier request the cache split is left unknown instead of zero.

## [0.17.0] — 2026-12-08

### Changed

- **The Claude Code agents exist only in `preset` mode.** With `systemPromptMode: "preset"` the plugin
  injects `claude` (session mode `default`) and `claude-plan` (session mode `plan`, effort variant `high`),
  and the provider serves only them. The mode agents `claude-default`, `claude-acceptedits`,
  `claude-auto`, `claude-dontask` and `claude-bypasspermissions` are no longer created. **Rename**
  `claude-default` to `claude` in your `agents` section and in `opencode run --agent`; `claude-plan` is
  unchanged. A config that still references a retired id gets one log note.
- **Outside `preset` (`pointer`, `replace`, `append`) the clean brain is what every request gets.** No
  agent is injected, any OpenCode agent may use the provider's models, and each request runs with the
  top-level `claudeCode` options only. **Upgrading from 0.16.x:** `claude-default` and the other mode
  agents used to carry the native toolset: Claude's `CLAUDE.md` project memory, your Claude Code skills,
  `Task`, `WebSearch`, `ExitPlanMode`, `NotebookEdit` and MCP resource search. Those are now on only in
  `preset`, through `claude` / `claude-plan`. To have them in `pointer`, `replace` or `append`, set them in
  the top-level `claudeCode` options: `projectMemory: true`, `nativeSkills: true`, `nativeSubagents: true`,
  `resourceSearch: true`, `nativeTools: ["NotebookEdit", "ExitPlanMode", "WebSearch"]`, and the
  `disallowedTools` list the preset agents use (README, "Native features outside preset").
- The session mode of every request outside `preset` is `default` (or `claudeCode.mode`). An agent's `mode`
  is ignored; an explicit `agents` record that sets `options.mode` gets one log note.
- **Memory access** follows the same split: in `preset` the Claude Code agents get it; otherwise the
  requests whose session's latest primary request ran on the provider do.
- **One resolver and one env builder for Claude's config dir.** The `configDir` option, then
  `CLAUDE_CONFIG_DIR` from the plugin's `env` option (an empty value counts as unset), then your
  environment, then `~/.claude`. The agent process, the discovery, the session helpers, the memory
  directory, the transcripts and the agent files all come from there. The memory directory and the agent
  files used to ignore the plugin's `env`.
- **`/session-import-acp` outside `preset`** switches the new session to the provider's model
  (`acp/<agentModel>`), so the first prompt resumes the Claude Code session.
- The usage-limit and reserved-model messages name `claude` / `claude-plan`, not `claude-*`.

### Added

- **Your Claude Code agents are OpenCode subagents** (`claudeAgents`, default `true`, in every mode). The
  agents Claude Code offers are read from their `.md` files:
  - yours: `<configDir>/agents/` (recursively) and `.claude/agents/` in the project; the project's wins;
  - plugins: `plugin:agent` (how Claude Code names them) resolves through
    `<configDir>/plugins/installed_plugins.json` (version 2): the installed plugin's `agents/` folder, read
    directly, one level, from the plugin's own name (its `.claude-plugin/plugin.json`, else the part of its
    marketplace key before `@`). A project-scoped install counts only in its project. Marketplaces and stale
    cache versions are not read. The OpenCode id is the Claude name with `:` turned into `-`.
  - Frontmatter: `name` and `description`, with JSON and single-quote escapes, folded and plain multi-line
    values, and an empty block. The frontmatter `description` wins over the one the agent gives; both are cut
    to the first paragraph before any `<example>`, at most 500 characters. `model` and `tools` are ignored:
    subagents inherit the model like any OpenCode subagent.
  - An id OpenCode or another plugin already has is skipped with a note. The plugin's own agents are updated
    on reload and removed once no longer listed.
  - The agent lists its user and project agents whatever the runtime `settingSources` are: discovery runs
    once with those sources and hooks off, and the runtime sessions keep their own sources. Turn it off with
    `claudeAgents: false`.
- **Discovery cache.** Models, modes and caps are cached once for all projects. The custom-agent listing is
  cached per project, and re-read when the mtimes of the agent directories or `installed_plugins.json`
  change, so a new agent file shows up without waiting for the TTL (nested directories are not watched).
- **Summarized thinking for the agent process:** `CLAUDE_CODE_THINKING_DISPLAY=summarized`, unless your
  environment or the plugin's `env` sets it.

## [0.16.2] — 2026-12-07

### Changed

- **Thinking defaults to `{type:"adaptive", display:"summarized"}`.** Adaptive is the only mode
  on Opus 4.7+ and the 5.x models (there `"enabled"` + `budgetTokens` is rejected), and those models
  default `display` to `"omitted"`, so `"summarized"` is still needed for the reasoning block to
  show in OpenCode. A user-set `claudeCode.thinking` is passed through as before. Because
  `thinking` is part of the session creation profile, sessions created with the old default are
  recreated once.

## [0.16.1] — 2026-12-06

### Changed

- **Tools and instructions updated mid-turn reach the running turn.** When OpenCode changes its tools
  between two steps of a tool loop (an MCP server connects, a skill loads), the live session re-fetches
  its tool list before the tool results go back. Before, the change waited for the next user message.
  - In `pointer` mode, changed instructions ride along as a `<system-update>` in the same turn.
    `preset`, `replace` and `append` apply them from the next turn, as before.
  - A working-directory change mid-turn is logged; it applies to the next session.
  - Ported from acp-openai-gateway.

## [0.16.0] — 2026-12-06

> **Use at your own risk.** The new defaults change what Anthropic's classifier sees, so an
> OpenCode session stays billed to the subscription. Anthropic may consider that against its terms
> and may act on the account. Opt out with `claudeCode.systemPromptMode: "preset"` and
> `stripEnvironment: false`. See the README section "Billing: subscription vs extra usage".

### Added

- **`systemPromptMode: "pointer"`, now the default.** Every session runs under one fixed system
  prompt: `basePrompt` (Claude Code's own instructions without what does not apply) plus a short
  pointer. OpenCode's whole system prompt goes in the first message as `<operator_instructions>`,
  and later changes as `<system-update>` diffs, so it reaches Claude with full fidelity and on the
  subscription.
  - After a compaction, a revert or a resume, the instructions are restated in full.
  - A resume whose instructions are unchanged sends nothing: the registry link keeps their hash
    (`sysHash`).
  - Ported from acp-openai-gateway.
- **`stripEnvironment`** (plugin option, default on). For every provider, it replaces OpenCode's
  `<env>` block and its "environment changed" messages with an instruction to find the environment
  with tools. The temp-dir hint and the paired-machine notice are kept. The working directory it
  announces becomes the Claude Code session's cwd.
- `basePrompt` option for pointer mode (`""` sends the pointer alone).
- `scripts/verify-override-billing.mjs` measures, with OpenCode's real system prompt captured from a
  `context` hook, which modes stay on the subscription.

### Changed

- `preset` is now the opt-out instead of the default.
- Sessions get `PWD` set to their working directory. Before, Claude Code inherited the agent
  process's `PWD`. When OpenCode's directory moves away from a live session's cwd, the prompt names
  the new one.
- In `append`, `replace` and `pointer`, known harness fingerprints in the forwarded text are
  rewritten. One of them is the sentence that introduces OpenCode's `<env>`, which alone made
  Anthropic answer `400 Third-party apps now draw from your extra usage`.
- A registry resume now re-sends the session's system prompt, as forks and re-opens already did.

## [0.15.2] — 2026-12-01

### Fixed

- No OpenCode branding in ACP-facing MCP tool names and context tags.

## [0.15.1] — 2026-11-30

### Fixed

- A finished hidden `/compact` no longer leaves its 3-minute wait timer alive: the timer is
  cleared (and unref'd) once compaction settles. It kept the process running after the work was
  done, and `test/revert.test.mjs` hung for minutes.

## [0.15.0] — 2026-11-28

### Added

- **`/session-import-acp`**: brings a session the agent already has (e.g. one started in Claude Code)
  into OpenCode. With no argument it lists the agent's sessions (`session/list`, so it works with any
  ACP agent; `all` or a filter text narrow it, sessions already in OpenCode are marked). With a session
  id (or a unique prefix of 6+ characters) it replays that session (`session/load`), creates an
  OpenCode session in the same directory on a `claude-*` agent and links it: the first prompt
  **resumes** the agent session (no history replay), and the conversation is posted as a bridge notice
  (text of the user/assistant turns plus one line per tool, last 200 000 characters) so a model of
  another provider can continue it too.
- Registry links can carry `imported`: the first turn resumes at length 0 (the agent session holds
  history OpenCode never sent); the first normal link update drops the flag.

## [0.14.0] — 2026-11-27

### Added

- **`/sessions-acp`** (`all` or a filter text): a table of the OpenCode sessions and the Claude Code
  session each one is linked to, with the `claude --resume` command (and directory) to continue it in
  Claude Code — when OpenCode fails, or to pick a conversation up there. For the current session it
  also lists its earlier Claude Code sessions (forks, replays). Posted as a message that doesn't wake
  the model and never reaches Claude (bridge notice): in a Claude Code session the turn that shows it
  is answered by the bridge itself, empty and free; in another model's session it shows with the next
  prompt.
- The registry keeps the earlier Claude Code sessions of each conversation (`previous`, last 10).

## [0.13.0] — 2026-11-26

### Fixed

- smartRevert with claude-agent-acp ≥ 0.109: its fork copies the transcript with fresh uuids, so
  `resumeSessionAt` (a uuid of the source) no longer existed in the fork and every revert fell back
  to a new session plus full replay. The fork is now cut with the ACP `cursorId` (`smartRevertFork`:
  `auto` by agent version, `cursor`, `resumeSessionAt`). Checkpoints remember the session whose
  transcript holds them, so a second revert after a fork still works.
- In `historyMode: "v2"` the rewind point comes from the anchors, not from the legacy per-message keys.
- Redaction markers (opencode-apex `[SECRET:name:<random iv + ciphertext>]`) change on every request;
  they are normalized out of the history keys, so an old message holding a secret no longer looks
  "diverged" every turn.
- Checkpoints are read with a growing tail window (a 256 KB tail could hold no assistant entry).

### Added

- The registry keeps the history hash and the rewind points of each session: a revert after a
  restart or an idle eviction forks the registered session (`smart-revert`, `source: "registry"`)
  instead of replaying the whole history, and a revert no longer drops the link.
- **Split replay** (`splitReplay`, default on; `splitReplayMinChars`, default 20 000). A full replay
  is one transcript entry, so reverting the prompt that came with it had nowhere to fork: it replayed
  everything again, and every later revert of that prompt did the same. The history now goes first
  as a hidden, context-only turn (tools refused, answer "OK" not shown), then the prompt as a normal
  turn with a checkpoint right before it. Logged as `{"decision":"new","split":<index>}`.
- **Self compaction** (`selfCompact`, default on). Claude Code ignores `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`
  in a forked session (every smartRevert is one) and in a few other cases waits for the model's whole
  window, so those sessions grew towards 1M tokens re-read on every request. When a turn ends with the
  context (`usage_update`) past `autoCompactPct`, the bridge runs a hidden native `/compact`; the next
  turn waits for it. Once per +10 % if it didn't shrink.
- Debug lines explaining why a revert found no rewind point (extent and checkpoints; in the registry
  path, each checkpoint's recorded vs. incoming prefix hash).

## [0.12.0] — 2026-11-25

### Added

- **Claude Code's memory without a permission prompt** (`memoryAccess`, default `true`).
  Claude Code keeps its auto memory in `<configDir>/projects/<project>/memory/`. Under the
  bridge it reads and writes it with OpenCode's tools, so every access asked for
  `external_directory`. The plugin now allows those requests for the Claude Code agents
  through a `permission.evaluate` hook. It only turns `ask` into `allow`, only when every
  requested path is inside a project's memory directory (not the transcripts next to it),
  and a deny you configure still wins, since OpenCode evaluates configured denies first.
  The root follows `configDir` (`~/.claude` by default, or `CLAUDE_CONFIG_DIR`).

## [0.11.4] — 2026-11-06

### Fixed

- **The provider is the same version as the plugin.** The plugin registered its provider
  as `aisdk:opencode-claude-code-acpbridge`, unversioned. OpenCode installs such a spec once,
  into `opencode-claude-code-acpbridge@latest`, and never refreshes it, so upgrading the
  plugin left the provider — the turn handling, recovery and session directory — on whatever
  version was installed first. The provider is now registered pinned to the plugin's own
  version. If you upgraded from an earlier version, every fix since your first install takes
  effect only now.

## [0.11.3] — 2026-11-06

### Fixed

- **Claude Code works in the OpenCode session's directory.** Every session used the
  OpenCode server's working directory (`/home/<user>` for a server run as a service), so
  Claude believed it was there: relative paths, native subagents and skills, project
  `CLAUDE.md`/settings and `claude --resume` all pointed at the wrong place (OpenCode's own
  tools were unaffected). The plugin now passes each session's directory, and the provider
  creates the Claude Code session there. The registry records it, so a session is always
  resumed, forked and re-opened where its transcript is; entries from earlier versions keep
  the server's directory and their context. An explicit `cwd` / `ACP_CWD` still pins every
  session to one directory.

## [0.11.2] — 2026-11-03

### Fixed

- **"continue" after a stopped turn no longer fails.** When a turn was stopped mid tool loop,
  claude-agent-acp 0.31 failed the next prompt at once with the CLI's diagnostic for the
  interrupted cycle (`[ede_diagnostic] result_type=user last_content_type=n/a
  stop_reason=tool_use`); OpenCode retried into the same error and the session looked dead.
  The prompt is now re-sent once on a re-opened session, on the same stream.

### Added

- **Warning when OpenCode drops a second copy of the plugin.** Configured with different
  specs in two configs (e.g. a remote/organization config pinning another version), OpenCode
  runs the first layer's copy and silently ignores the other. The running copy now logs
  which spec runs and which was ignored.

### Changed

- Dependencies updated within their current majors (`@mcpc-tech/acp-ai-provider` 0.3.9;
  dev: `@opencode/plugin` 2.2.5, TypeScript 5.9). `ai` and `@ai-sdk/provider` stay on 6 / 3,
  the majors OpenCode V2 serves to plugins.

## [0.11.1] — 2026-11-02

### Added

- **claude-agent-acp 0.99 support.** That release dropped `session/set_model` and the
  `models` list: models are discovered from, and applied through, the `model` config option
  (the method is still used on agents that have it). Its `_auth/status_update` notices are
  ignored instead of printing an SDK error. On 0.99 discovery lists more models (aliases plus
  full ids) and no `dontAsk` mode, so there is no `claude-dontask` agent.

### Fixed

- **A turn no longer hangs after the usage limit.** A prompt that failed while OpenCode was
  running a tool (the limit hit mid tool loop, or by a background subagent) was dropped, and
  OpenCode stayed "working" forever. The error is now delivered to the next stream of the
  turn, so OpenCode shows the limit message and the turn ends.
- **Turns after a failed one (limit, API/gateway error, failed compaction) run again.**
  claude-agent-acp 0.31 leaves the failed turn's `idle` queued, so the next prompt returned at
  once, empty, while Claude worked on it unread (its tool calls never reached OpenCode). After
  any prompt error the session is now re-opened in a new agent process before the next
  prompt: closed and resumed under the same id (context and prompt cache kept), or forked
  when the resume fails.
- **A prompt the agent ends without running it** (`end_turn`, nothing streamed, zero usage)
  is re-sent once on a re-opened session, on the same stream, instead of finishing empty.
- **Claude Code no longer compacts while idle** (`idleCompaction: false`): that compaction
  runs as a turn no prompt reads, and desynchronised the next one the same way.

## [0.11.0] — 2026-10-26

### Changed — breaking

- **One agent per Claude Code mode.** The plugin injects a `claude-<mode>` agent for every
  session mode the agent reports: `claude-default`, `claude-plan`, `claude-acceptedits`,
  `claude-auto`, `claude-dontask`, `claude-bypasspermissions` (the six known modes when
  discovery has none). They replace `claude-code` and `claude-code-plan`, with no aliases:
  rename those agents in your `agents` section (`claude-code` → `claude-default`,
  `claude-code-plan` → `claude-plan`). The mode only governs Claude's native tools; OpenCode's
  tools keep the agent's OpenCode permissions. Effort stays a model variant; `claude-plan`
  keeps `high`.
- **The `acp` models are paired with the Claude Code agents** (`pairModels`, default `true`).
  OpenCode V2 offers every model to every agent, so the plugin enforces it:
  - selecting an agent or model that breaks the pair moves the session back to a valid model
    (the agent's own, the session's last non-`acp` model, or OpenCode's default `model`);
  - an `acp` request from any other agent fails at once (HTTP 400, `x-should-retry: false`);
  - OpenCode subagents launched from a `claude-*` agent get their own model or the default one
    instead of inheriting `acp`.

  Agents you declare with an `acp/…` model count as Claude Code agents. `pairModels: false`
  restores the old behaviour.
- The usage-limit error now says to switch agent rather than model.

### Fixed

- **Each effort variant started its own agent process.** OpenCode V2 builds a new SDK instance
  for every distinct model `settings`, and the effort variants are settings, so `#high`,
  `#low` and the plain model each spawned a `claude-agent-acp` that resumed the same Claude
  session apart from the others (cache partly cold; going back to a variant found a process
  that had missed the turns in between). Provider instances built from the same agent config
  now share one orchestrator: effort switches live with `setSessionConfigOption`, and the
  model without a variant restores the session's own effort.

## [0.10.1] — 2026-10-23

### Fixed

- **The usage-limit error was retried by OpenCode ≥ 2.1.** OpenCode 2.1 no longer decides
  retries by the wording of the error message: any error it cannot classify is retried,
  about 10 attempts over ~84 s, before the user can switch models. The error is now an
  `APICallError` with HTTP 402 and `x-should-retry: false`. OpenCode classifies that as
  `QuotaExceeded` and fails at once.

### Changed

- Documentation translated to English and rewritten for newcomers; OpenCode V2 only stated
  explicitly.
- Runtime messages (usage-limit error, session notes, mode-change notice) translated to English.
- `@opencode/plugin` peer range narrowed to `^2.0.14` (excludes a future 3.x).

### Added

- MIT `LICENSE` file.
- Load-time compatibility warnings: OpenCode major version, and `claude-agent-acp` older than
  the tested 0.31.
- `prepublishOnly` install check (`scripts/check-install.mjs`).

## [0.10.0] — 2026-10-22 — history sync, concurrency and continuity across models

A full review of the bridge against the OpenCode V2 source, `claude-agent-acp` 0.31 and
**real** recorded sessions. The goal: switch between `acp` and other models in the same
session without losing anything, and reuse the Claude Code session whenever possible.
Everything below is covered by `npm test` (a fake ACP agent plus real V2 prompts) and by the
scripts that run against the real agent.

### Fixed

- **Claude's own reply was resent every turn** as `"Assistant: …"` inside the user message
  (seen in transcripts; the model once called it "a fake message"). The provider now
  recognises its own output (emitted texts, ids carrying its prefix) and does not send it back.
- **Lost messages**: what you typed while the agent was working (a *steer*), and the message
  sent after **interrupting** a tool, were treated as a continuation of the turn and never
  arrived. Now a steer joins the running turn (Claude Code's native queue), and an
  interruption cancels the turn before the new message is sent.
- **Turns by another model attributed to Claude**: they arrived as
  `Assistant: [Called tool …]`, so Claude believed it had made them. They now come wrapped in
  `<other_model_turn>`.
- **Concurrent tool calls dropped** (native subagents running in parallel): the second call
  was lost and the turn hung. Calls are now queued; read-only ones (`readOnlyHint`) are batched
  into one step that OpenCode runs in parallel.
- **Security**: the bridge's `perm_N` ids repeated across processes, so an old answer
  ("Always allow") could approve a new permission. Ids now carry their own prefix and the last
  match wins.
- An old prompt finishing (cancelled or merged) closed the stream of the following turn; text
  from an aborted turn showed up at the start of the next one.
- Two simultaneous calls for the same conversation created two sessions (one orphaned).
- **Usage**: `PromptResponse.usage` is the sum of every request in the turn; reporting it as a
  single request inflated the context size and triggered early compactions. The real context
  occupancy (`usage_update.used`) is reported now, also on tool steps.
- **Sessions were never closed**: each one left a `claude` process running. Now
  `session/close` is sent when a session is discarded, with an idle TTL (15 min; subagents
  2 min) and an LRU of 6.
- **Junk titles** (`<invoke name="Read">`): with `preset`, the title instructions never reached
  Claude. The plugin now titles the session from its first message, without calling the model.
- **OpenCode subagents running on `acp`** (they inherit the parent's model): with no profile,
  every OpenCode tool asked the bridge for permission, and `general` (which has no `question`
  tool) got them denied. Now every agent auto-allows OpenCode's tools, and the bridge denies
  with a reason when the agent cannot ask. Rules are published for every agent.
- Switching to an agent with a different native profile reused the session with the old
  profile; it now **forks** it (`session/fork`), keeping the context.
- Going back from plan to `claude-code` downgraded to `default` the mode chosen when the plan
  was approved.
- Resume after a restart resent the provider's own traffic, and happened even when the
  registry entry belonged to another conversation; the registry is now also updated mid-turn.
- A session lost on the agent side (dead `claude` process) failed on every turn; it is now
  dropped and resumed.
- `mcp-runtime` ignored SIGTERM (registering the handler disables the default exit).

### Added

- **Native compaction**: `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE=75` (`autoCompactPct`) makes Claude
  compact before OpenCode does; if OpenCode compacts, the summary comes from the **live
  session** (before: a full cold replay, 17K+ characters in the recording).
- **`historyMode`** (default `shadow`): a fingerprint made of anchors (user messages + tool ids)
  that is immune to V2 re-rendering (reasoning→text, model switches), transient plan reminders
  and DCP tags. In `shadow` it only logs disagreements; `v2` decides, and also adopts
  OpenCode's checkpoint or catches up with another model's.
- **`smartRevert`** (on by default): a revert forks the session right before the reverted
  message (`resumeSessionAt`) instead of replaying; `false` turns it off.
- **One agent process for every model** of the provider; switching models uses
  `session/set_model` without losing the session.
- **Portable native activity** (`nativeActivity`): Task/WebSearch/Skill leave a `⚙ …` line
  (with its result) in the reply, so any model can see it.
- **ExitPlanMode** with the real options (auto / accept edits / approve each edit / keep
  planning); a typed answer comes back as feedback.
- Claude usage limit → a clear, non-retryable error ("switch models").
- Bounded (~400K characters) and labelled replay; the current request is sent separately.
- V2's initial **Code Mode** catalog is forwarded as context.
- Log file under `~/.acp-model-provider/logs/`, the `ACP_RECORD` recorder,
  `scripts/sanitize-recording.mjs`, the `npm test` suite, `scripts/verify-smart-revert.mjs`.
- Options: `historyMode`, `catchupResultChars`, `parallelTools`, `toolBatchMs`,
  `autoCompactPct`, `nativeActivity(Chars)`, `maxLiveSessions`, `idle/childSessionTtlMs`,
  `smartRevert`; plugin: `titleFromModel`.

### Changed

- Native `Read` is no longer in the default profile (what it read never reached OpenCode's
  history); V2's `read` covers images and PDFs.
- `allowedTools` defaults to `["mcp__opencode"]` for every agent.
- The `claude-code*` agents deny `compress` (opencode-dcp).
- The session registry has an in-memory cache and pruning (30 days / 500 entries).

## [0.9.0] — 2026-10-01 — OpenCode V2

> ⚠️ **0.9.0+ works only with OpenCode V2; for OpenCode V1 stay on 0.8.x.**
>
> The port is a **complete runtime breaking change**: the V1 plugin
> (`export default { id, server }`, `config`/`chat.params` hooks) does not load in OpenCode V2,
> and the V2 plugin (`Plugin.define`) does not load in OpenCode V1.

Port of the plugin and the provider to OpenCode's **V2** plugin runtime.

### Breaking changes

| Area | V1 (0.8.x) | V2 (0.9.0) |
| :--- | :--- | :--- |
| **Plugin runtime** | `export default { id, server }`, `config`/`chat.params` hooks | `Plugin.define({ id, setup })` with the promise API (`setup` returns a cleanup) |
| **Plugin config** | `"plugin": [[pkg, {opts}]]` | `"plugins": [{ "package", "options" }]` |
| **Provider auto-registration** | the `config` hook mutated `cfg.provider.acp` | `provider.transform` registers it as `aisdk:<spec>` (with `options.command`); if you declare `provider.<id>` by hand, it is not overwritten |
| **Per-call injection** | `chat.params` hook → `providerOptions.acp.{ocSession, resumeId, resumeLen}` | `session.hook("context")` → `ocSession`, `ocAgent`, `resumeId`, `resumeLen`, `resumeLastUsage`, `resumeConvKey`, plus the agent's options, per call |
| **Agents (config)** | `agent:` section with `permission` (map `{tool: "allow"\|"deny"\|"ask"\|glob}`) and `disable` | `agents:` section with `permissions` (ruleset array `[{action, resource, effect}]`), `disabled` and `mode: "subagent"\|"primary"\|"all"` |
| **Per-agent options** | `agent.<n>.options` (mode/effort/native*) | `plugins[0].options.agents.<n>.options` (same options, different path) |
| **Permission bridge** | `claude_permission` meta-tool (an `ask` prompt via `ctx.ask`) | emits a **tool call to OpenCode's built-in `question` tool** (dialog `Allow once` / `Always allow` / `Deny`); rules from `agents.<n>.permissions` evaluated in `src/plugin/bridge-rules.ts`, **fail-closed** (deliberately ignores `action:"*"`); `Always allow` is saved in `~/.acp-model-provider/always.json` |
| **Effort variants** | `acp/opus:low` | `acp/opus#low` (`provider/model#variant`) |
| **Revert / compaction** | fingerprint via `chat.params` | `session.revert.committed\|cleared` events → `clearLink` |
| **Local development** | target = a file (`…/dist/index.js`) | target = a **directory path** with a root `index.js` (V2's `Host.resolve` looks for `<dir>/index.*`); files are rejected |
| **CLI** | `opencode run` applied `agent.model` | `opencode run` **without `-m` ignores `agent.model`** (uses the global model); use `-m acp/…` |
| **Requirements** | OpenCode V1 | OpenCode **V2 (`>= 2.0.14`)** and the `@agentclientprotocol/claude-agent-acp` agent (formerly `@zed-industries/claude-agent-acp`) |

Practical migration guide: [MIGRATION_V2.md](MIGRATION_V2.md) and the [README](README.md).

### Added

- **Provider auto-registration as `aisdk:<spec>`** (with `options.command`); if you declare
  `provider.<id>` by hand in config, the plugin no longer overwrites it (new guard).
- **Revert/compaction**: the plugin listens to `session.revert.*` and clears the session link
  → a full replay when the history diverges.
- **Local directory entrypoint**: a root `index.js` re-exports `dist/` (V2's `Host.resolve`
  looks for `<dir>/index.*`); in development, `package` = the directory path.

## [0.8.0] — 2026-08-21

A release focused on **token cost** and **session continuity**. Almost every problem had the
same root cause: the provider recreated the ACP session far too easily, and each recreation
means a full history replay and a cold prompt cache. Now a conversation survives changes of
agent, tools and system prompt while keeping the same Claude Code session.

### ⚠️ Breaking

- **`claudeCode.configDir` now inherits `~/.claude` by default** (previously `"isolated"`).
  Sessions started from OpenCode are now stored in `~/.claude/projects/…`, so **they can be
  resumed natively with `claude --resume <id>`** (the provider prints the id when it creates
  each session). This does **not** bring back the user's ecosystem: `settingSources`, `tools`
  and `strictMcpConfig` still decide what the agent loads; `configDir` only decides where its
  state lives. To get the old behaviour back: `"configDir": "isolated"`. A welcome side effect:
  the credentials symlink is gone, and with it the class of 401 desync bugs.
- **The advertised context limit is no longer inflated to 1M** for the `default` model; only
  the real `[1m]` variants declare it. Advertising 1M kept OpenCode's auto-compaction from ever
  triggering, and the conversation grew without bound.

### Fixed

- **Disproportionate token spend (the main cause).** `sentLen` was set at the start of the
  turn and not updated in the continuation branch, so every turn resent as plain text **all the
  `tool-call`/`tool-result` pairs of the previous turn** (full file dumps, shell output, greps)
  that the agent **already had** in its session. It also invalidated the prompt cache every
  turn. The state now records the fingerprint of the history already sent, and the provider's
  own calls (identified by the host's nonce prefix) are left out of the catch-up; other
  models' results are truncated to 2000 characters.
- **Switching agents destroyed the session and replayed everything.** `systemKey` hashed
  OpenCode's system prompt even with `systemPromptMode: "preset"`, a mode in which that system
  prompt is **never sent to the agent**. Any agent switch, or the churn of OpenCode's dynamic
  blocks (date, `AGENTS.md`, skills), recreated the session over text the agent never saw.
  The system prompt now counts as identity only when it is actually sent, and the
  `claude-code-plan` → build → `claude-code` flow keeps the same ACP session.
- **A change in the tool set no longer recreates the session.** It is applied live to the
  running session through `notifications/tools/list_changed` over the MCP channel.
- **The title/summary model call no longer destroyed the conversation.** It arrives with
  `tools=0` on the same model and session; it is now served by a separate throwaway session.
- **Truncated text and invisible reasoning (same cause).** Text and thinking arrive over ACP
  stdio, while tool calls arrive over the `McpHost` TCP socket, with no guaranteed ordering.
  When a tool call closed the stream, everything still arriving was **silently dropped**, and
  since thinking is emitted right before each tool call, it vanished almost entirely even with
  `effort: max`. Those chunks are now **buffered** and flushed in order into the continuation
  stream.
- **Reverting messages left both sides out of sync.** The provider kept only a counter, so a
  truncated history fell into a silent fallback that resent **the whole** history on top of a
  session that already had it. The history fingerprint is now compared to tell an *append*
  (send only what's new) from a *revert* / *compaction divergence* (new session from the
  truncated history). The plugin also listens to `session.updated` and drops the registered
  link as soon as the revert point moves.
- **Two simultaneous conversations destroyed each other's session.** There was a single
  `TurnState` per model instance, shared by every chat and subagent: each turn switched
  conversation and forced a full replay. There is now **one session per conversation** (with an
  LRU bound), and the agent's callbacks are routed by `sessionId`.
- **`claude-code-plan` had no way out of plan mode.** `ExitPlanMode` was not exposed to the
  agent, it did not see OpenCode's `plan_exit`, and the bridge forced `plan` again every turn:
  a closed loop that left all the already-written `switch_mode` handling dead. `ExitPlanMode`
  is now exposed, and **re-selecting the plan agent by hand re-applies `mode: "plan"`**
  (before, `modeChangedByAgent` was never reset).
- **Approving a plan granted `bypassPermissions`.** The first `allow_*` option offered by the
  agent was picked, and that is the broadest one. `default` (manual approval of edits) is now
  preferred for `switch_mode`.
- **The agent did not use OpenCode's `question` tool.** Its instruction lives in OpenCode's
  system prompt, which is not forwarded with `preset`, and its native `AskUserQuestion` is
  disabled by the ACP agent itself. The `question` tool's **description** now says so
  explicitly (a tool description is not a system prompt: it doesn't affect billing).
- **The agent had no web search.** OpenCode only registers its `websearch` for
  `providerID: "opencode"` (or with exa/parallel), and native `WebSearch` was in
  `disallowedTools`. Native `WebSearch` is now part of the profile.
- **Tool results arrived flattened to text**, losing images and attachments. Structured
  content is now mapped to MCP blocks.
- **A rejected `effort` was silently swallowed**; a warning is now printed to stderr.
- **Cancelling a turn no longer tears down the session**: the turn is cancelled and the session
  (and its cache) is kept for the next message.

### Changed

- **`claude-code` and `claude-code-plan` share exactly the same tool and permission profile**,
  and differ **only** in their initial mode. Before, they also differed in `nativeTools`, which
  left a half-way state: the agent left plan mode on its own (OpenCode does not switch agents
  because of it) and believed it could edit while OpenCode still gave it the restricted
  profile.
- **New option `claudeCode.forwardEnvContext`** (default `true`): forwards the **factual** part
  of OpenCode's system prompt (`<env>`: working directory, workspace root, git, platform, date;
  and `<available_references>`) as user context. With `preset` the system prompt never reaches
  the agent, so it worked without knowing where it was. Only factual blocks are sent, never
  OpenCode's behavioural instructions, so the session stays on the subscription (verified with
  `scripts/verify-billing.mjs`). It is sent in full once per session, then only the delta of
  what changed.
- The Claude Code session id is logged to stderr when the session is created, without needing
  `ACP_DEBUG`, together with the command to resume it.

### Known issues

- The per-turn `usage` breakdown is reported cumulatively by the ACP agent, and some turns may
  show a delta of 0; the session total is correct.

## Changes between 0.7.0 and 0.8.0

These entries were listed as "Unreleased" after 0.7.0 and shipped with 0.8.0.

### Added

- **Proper `ExitPlanMode` handling.** When the agent leaves plan mode (it arrives as a
  `requestPermission` with `toolCall.kind === "switch_mode"`):
  - the **plan** (markdown in `rawInput.plan`) is now **rendered as assistant text** before the
    approval prompt, instead of being buried in the metadata;
  - the permission is labelled consistently as **`ExitPlanMode`** (a
    `permission: { ExitPlanMode: "allow" }` rule is possible; by default it asks);
  - `current_mode_update` is now handled and, once the plan is approved (plan →
    default/acceptEdits), the bridge **stops forcing** the agent's mode again, so the
    implementation continues in the same session instead of going back to plan on the next
    turn.

### Fixed

- **Switching from a normal agent to `claude-code` (ACP) mid-session ignored all previous
  progress.** Both the live reuse of an ACP session (`this.current`, which survives an agent
  switch intact) and the `resume` after a process restart assumed that the only new thing
  since the last ACP turn was the latest user message (`lastUserBlocks`). If another agent
  (e.g. a different model) ran turns in the same OpenCode conversation in between, those turns
  never reached Claude Code: it resumed/reused with its old history plus only the newest
  message, which looked like a fresh session. `TurnState` now keeps `sentLen` (how far the
  agent's knowledge goes), and each send uses `catchUpBlocks`, which rebuilds as a transcript
  (with role prefixes) **everything** that happened from `sentLen` on: one message in the
  normal case, the whole stretch if another agent ran in between.
- **Corrupted tool results (stale/misrouted results).** The `toolCallId` was minted as
  `acp_${counter}` with a counter **per `McpHost`** that **reset to 0** on every ACP session
  reset (tool/system prompt change, new conversation, resume). Within one conversation
  OpenCode resends the whole history; after a reset a new call got `acp_1` again, and
  `detectContinuation` matched it with an **old** tool result in the history: glob returned a
  README, bash returned "background agent task launched", and so on. Each host now uses a
  **random nonce prefix** (`acp_<hex>_${counter}`), so ids never collide across sessions,
  process restarts or resumes.
- **`claude-code-plan`: subagents (`Task`) failed.** The plan agent had no `nativeSubagents`,
  so its `Task` was not Claude Code's native one but OpenCode's forwarded `task`. OpenCode then
  created subagents (`explore`, …) routed to **other providers** (`opencode-go`/`opencode`),
  which failed with *Bad Gateway* / *Insufficient Balance* / *ProviderModelNotFound*.
  `claude-code-plan` now shares the same native feature base as `claude-code` (native
  subagents that run on the subscription and delegate tools to OpenCode), with `mode: "plan"`
  and without the native editing tool (`NotebookEdit`), since plan mode is read-only.

## [0.7.0] — 2026-06-27

Native Claude Code capabilities inside OpenCode, with a **permission bridge** that keeps
OpenCode in charge of every action ("native power without breaking anything").

### Added

- **Permission bridge**: when the agent uses a **native** Claude tool (Skill, Read,
  NotebookEdit, Task, MCP resource search), its `requestPermission` (ACP) is routed to
  **OpenCode's `ask` prompt** through the `claude_permission` meta-tool. The prompt shows the
  **native tool** and the action; it supports **"Allow always"** and **per-tool glob rules**
  (`permission: { Bash: { "git *": "allow" }, Skill: { "*": "ask" } }`).
- **Native feature toggles** in `claudeCode` (they compose the SDK options; with all of them
  off you get the clean brain): `nativeTools`, `resourceSearch`, `nativeSubagents` (a subagent
  that delegates to OpenCode), `nativeSkills`, `projectMemory`, `skillShell`, `allowedTools`.
  Verified: **all of them keep the subscription** (0 extra usage).
- **Hybrid model**: common tools (bash/read/write/edit/grep/…) are orchestrated by OpenCode
  without double permission prompts (`allowedTools: ["mcp__opencode"]`); the better native
  tools go through the bridge.
- Native **`Read`** tool enabled in the `claude-code` agent (multimodal reading:
  images/PDF/notebooks).
- Verification scripts (`scripts/`): `verify-billing.mjs`, `spike-permission-bridge.mjs`.

### Changed

- The `claude-code` agent moves from `mode: "bypassPermissions"` to **`mode: "default"`** (so
  the bridge can act). The classic clean brain is still available (`mode: "bypassPermissions"`
  with no toggles).

### Fixed

- **`host closed`**: `onCancel` no longer tears down the session while a deferred tool call or
  permission is in flight (OpenCode cancels the stream when it pauses for the `ask`); a
  **watchdog** releases it if the continuation never arrives.
- **Auth desync (401)**: the credentials symlink of the isolated config dir is **re-linked on
  every start** (the agent could replace it with a stale file when refreshing the token).
- The bridge **fails closed** (denies on an ambiguous verdict); `endTurn`/reuse **drain**
  pending permissions so the agent is never left hanging.
- `claude_permission` is **filtered out of the host** (the agent no longer sees it as
  `mcp__opencode__claude_permission`).
- The agent no longer tries common native tools it cannot run (`disallowedTools`
  Bash/Write/Edit/…).

## [0.6.0]

### Changed

- **Renamed**: `acp-model-provider` → **`opencode-claude-code-acpbridge`** (a plugin dedicated
  to using Claude Code inside OpenCode).

### Added

- `strictMcpConfig` (default `true`): ignores the claude.ai account connectors
  (Gmail/Drive/Supabase/…).
- `thinking` defaults to `{type:"enabled", display:"summarized"}`: the **reasoning block** is
  visible in OpenCode.
- **Session resume across processes** (`sessions.json` registry + `unstable_resumeSession`).
- **Token usage reporting** (mapping of ACP's `PromptResponse.usage`).

## [0.5.x]

### Added

- **Provider auto-registration** (minimal config): discovers the agent's models and injects
  `provider.acp` with models.dev metadata.
- **Injected agents** `claude-code` / `claude-code-plan`, with per-agent mode/effort changed
  live; the user's config in `opencode.json` takes precedence (merge).
- **Subscription billing** (`systemPromptMode: "preset"`): 0 extra usage.
- Complete documentation (README + `docs/DEVELOPMENT.md` + `examples/`).
