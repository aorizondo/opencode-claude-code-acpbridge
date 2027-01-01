// LanguageModelV3 orchestrator: backs an OpenCode model with the Claude Code ACP
// agent while keeping OpenCode as the tool executor ("OpenCode orquesta").
//
// Session strategy (efficiency + prompt caching):
//  - The AI SDK is stateless: OpenCode resends the FULL prompt every doStream.
//  - We keep a PERSISTENT ACP session PER CONVERSATION and send only what the
//    agent hasn't seen yet. The agent holds its own side (its answers + the
//    tool-results it received over MCP) and reuses Claude's prompt cache, which
//    lives and dies with the session — so NOT recreating the session is exactly
//    the same thing as preserving the cache.
//  - What it has seen: a fingerprint of the history already sent (history.ts,
//    `historyMode`), plus its own output — answers it emitted and ids it minted —
//    which OpenCode stores and sends back next turn and is never forwarded again.
//  - Turns of ANOTHER model in between are caught up, labelled as such. A different
//    agent or tool set keeps the session; another creation profile forks it; another
//    acp model is a set_model. Only a genuine divergence (revert, compaction) starts
//    over — and even those can fork back (`smartRevert`) or be caught up on (`v2`).
//
// Tool flow: when the agent calls an MCP tool, the host fires onToolCall → we
// emit a `tool-call` with the REAL OpenCode tool name, finish `tool-calls`, and
// leave the MCP tools/call DEFERRED; the next doStream brings OpenCode's
// tool-result → we resolve it and the same agent turn continues. Calls issued
// together share a step; calls arriving while the stream is closed are queued.
// Text/thinking arriving meanwhile is BUFFERED, never dropped. Whatever the user
// wrote in between (steer) is delivered into the running turn; an interrupt stops it.
import { spawn, type ChildProcess } from "node:child_process";
import { Writable, Readable } from "node:stream";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ClientSideConnection, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { APICallError } from "@ai-sdk/provider";
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3StreamPart,
  LanguageModelV3GenerateResult,
  LanguageModelV3Usage,
  LanguageModelV3Content,
} from "@ai-sdk/provider";
import { McpHost, type McpToolDef } from "../acp/mcp-host.js";
import { agentEnv, buildClaudeCodeOptions, claudeConfigDirOf, claudeStateFileOf, type ClaudeCodeControl } from "../acp/claude-config.js";
import { BASE_PROMPT, POINTER_PROMPT } from "../acp/base-prompt.js";
import { sanitizeHarnessText, systemUpdate } from "../acp/harness.js";
import { hostToolName, prefixToolNames, toolAliases } from "./tool-names.js";
import { setLink, updateUsage } from "../plugin/sessions.js";
import { addAlwaysRule, evaluate as evaluateBridge, isCompoundCommand } from "../plugin/bridge-rules.js";
import { DEBUG, logger } from "../log.js";
import { record, recording, sanitizePrompt } from "./recorder.js";
import {
  anchorsHash, anchorsOf, classifyAnchors, endsWithBridgeNotice, bridgeNoticeText, classifyHistory, firstUserText, hashText, historyOf, isTransient, knownExtent, msgKey,
  pickCheckpoint, prefixHash, seenDespiteEdits, sentEnd, sharedExtent, stripInjected, systemText, verifiedCheckpoint, verifiedCheckpoints, type Checkpoint, type HistoryKind, type SentEnd,
} from "./history.js";
import { lastAssistantUuid, lastRequest, transcriptPath, userAfter } from "./transcript.js";
import { CARRY_REASONING_CHARS, isAccountNotice, reasoningNote, signedInOrg, unreadableReasoning } from "./account.js";

const log = logger("acp-orchestrator");
const dbg = log.dbg;
/** Always-on notices (session lifecycle) — the user needs these without ACP_DEBUG. */
const note = log.note;

/** Max live conversations (LRU, `maxLiveSessions`); older idle ones are closed. Each one
 *  is a Claude Code process (~250-400 MB) plus its MCP runtime. */
const MAX_LIVE_SESSIONS = 6;
/** Idle time before a resumable session is closed (`idleSessionTtlMs`). Coming back
 *  costs a process start: Anthropic keeps the prompt cache ~1 h on subscriptions. */
const IDLE_TTL_MS = 15 * 60_000;
/** Same for subagent sessions (`childSessionTtlMs`): rarely continued. */
const CHILD_TTL_MS = 2 * 60_000;
/** A turn still waiting on OpenCode after this long was abandoned. */
const ABANDONED_TTL_MS = 2 * 60 * 60_000;
/** Cap on a foreign tool-result replayed as text during catch-up (`catchupResultChars`).
 *  Big enough that switching back from another model doesn't lose what it read. */
const CATCHUP_RESULT_CHARS = 8000;
/** Ceiling for a full-history replay into a new session (~100k tokens): beyond it the
 *  oldest turns are dropped — a 656k-char replay was seen in the wild. */
const REPLAY_BUDGET_CHARS = 400_000;
/** A cache this close to its end counts as gone: opening a copy of the session takes seconds. */
const CACHE_MARGIN_MS = 60_000;
/** A full replay smaller than this goes out in one prompt (re-replaying it is cheap). */
const SPLIT_REPLAY_MIN_CHARS = 20_000;
/** Longest a context-only replay turn may take before the replay is sent whole instead. */
const PRIME_TIMEOUT_MS = 5 * 60_000;
/** Tope del buffer `pending` (chunks emitidos sin controller vivo): sin cap un turno
 *  largo con el stream cerrado lo haría crecer sin límite (OOM). */
const MAX_PENDING_PARTS = 1000;
/** System-prompt blocks worth forwarding to the agent as FACTUAL context (never as
 *  a system prompt — that would make Anthropic bill the session as extra usage). */
const CONTEXT_TAGS = ["env", "available_references"];
/** Bound on the hashes of emitted text kept per session (`ownTexts`). */
const MAX_OWN_TEXTS = 500;
/** How long a read-only tool-call waits for parallel siblings before its step closes. */
const TOOL_BATCH_MS = 40;
/** OpenCode V2 tools that are safe to run in parallel: announced to the agent with MCP
 *  `readOnlyHint`, so Claude Code issues them concurrently and they share one step. */
const PARALLEL_TOOLS = ["read", "glob", "grep", "webfetch", "websearch", "skill", "subagent"];
/** Native tools whose completion is not worth a line (the bridge shows them already). */
const NATIVE_SILENT = new Set(["ExitPlanMode", "EnterPlanMode", "TodoWrite"]);
/** Native tools whose RESULT matters to whoever continues the conversation. */
const NATIVE_WITH_RESULT = new Set(["Task", "Agent", "WebSearch", "WebFetch", "Skill"]);
/** Cap on a native tool result written into the answer (`nativeActivityChars`). */
const NATIVE_RESULT_CHARS = 2000;
/** How long the next turn waits for a native /compact still running. */
/** Longest wait for a running native `/compact` (see `awaitCompaction`); `claudeCode.compactWaitMs`. */
const COMPACT_WAIT_MS = 600_000;
/** How often the compaction progress line is refreshed on the waiting turn's stream. */
const COMPACT_PROGRESS_MS = 15_000;
/** Lead-in when OpenCode's checkpoint is caught up into this session, whoever summarized it: the last
 *  messages were not in what OpenCode asked to summarize, and another model may have run meanwhile. */
const CHECKPOINT_NOTE =
  "<context_update>\n(OpenCode compacted this conversation. Its checkpoint follows: a summary of everything and the " +
  "last messages, which may tell what happened after your last turn, also with another model. " +
  "Keep what you remember; use it to catch up on what you did not see.)\n</context_update>";
/** Session updates only a turn that actually runs produces (not the command/config
 *  notices an agent sends on its own). */
const TURN_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update", "usage_update", "plan"]);
/** How long a turn being replaced may take to wind down after a cancel. */
const SETTLE_MS = 5000;
/** The `# Code Mode` section of OpenCode's system prompt (up to the next top-level
 *  heading or tag block), or "" when Code Mode is off. */
function codeModeSection(system: string): string {
  const start = system.search(/^# Code Mode\s*$/m);
  if (start < 0) return "";
  const rest = system.slice(start);
  const end = rest.slice(1).search(/^(# (?!#)|<[a-z_-]+>)/m);
  return (end < 0 ? rest : rest.slice(0, end + 1)).trim();
}

/** OpenCode's record of a tool the user interrupted (or that never got a result):
 *  V2 sends it as a TEXT output that opens with `{"error":{"type":"aborted",…}`. (A result that
 *  only quotes one further on, like this file when the agent reads it, is a result.) */
function isInterrupted(output: any): boolean {
  const v = output?.value;
  const text = (typeof v === "string" ? v : v != null ? JSON.stringify(v) : "").trim();
  if (/^\{\s*"error"\s*:\s*\{[^{}]*"type"\s*:\s*"aborted"/.test(text)) return true;
  return /^(Tool execution interrupted|Tool result missing)/.test(text);
}

/** A tool call in `hist` by its id: the part that makes it, and the one with its result. */
function partsOf(hist: any[], toolCallId: string): any[] {
  return hist.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((p) => p?.toolCallId === toolCallId && (p.type === "tool-call" || p.type === "tool-result"));
}

/** Whether the agent cuts a fork at an ACP cursor (see `forkByCursor`). `auto` decides by the
 *  agent's version: the cursor fork arrived in claude-agent-acp 0.109; an agent that doesn't
 *  report one keeps the `resumeSessionAt` way. */
export function forkUsesCursor(setting: string | undefined, version: unknown): boolean {
  if (setting === "cursor") return true;
  if (setting === "resumeSessionAt") return false;
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ""));
  if (!m) return false;
  return Number(m[1]) > 0 || Number(m[2]) >= 109;
}

function ownTextKey(text: string): string {
  return hashText(stripInjected(text).trim());
}

export interface ACPModelConfig {
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  modelId?: string;
  claudeCode?: ClaudeCodeControl;
  streamCloseTimeoutMs?: number;
  claudeExecutable?: string;
  /** Test seam: an in-process agent instead of spawning `command`. */
  transport?: () => { input: WritableStream<Uint8Array>; output: ReadableStream<Uint8Array>; close?: () => void };
}

type StreamController = ReadableStreamDefaultController<LanguageModelV3StreamPart>;

interface TurnState {
  /** Key this state is filed under in `sessions` (ocSession ?? convKey). */
  key: string;
  host: McpHost;
  /** Prefix of every toolCallId minted by `host` — identifies OUR OWN calls. */
  idPrefix: string;
  sessionId: string;
  /** Directory Claude Code works in: the OpenCode session's, or — for a session resumed
   *  from the registry — the one it was created in. Fixed for the session's lifetime
   *  (forks and re-opens find its transcript there). */
  cwd: string;
  convKey: string;
  toolsKey: string;
  systemKey: string;
  /** Hash of creation params that force a fresh session if changed (thinking/systemPromptMode). */
  cfgKey: string;
  /** `_meta` the agent session was opened with (options, system prompt). A fork for a side call is
   *  opened with the same one, so it reads the same prompt cache. */
  meta?: any;
  /** Answers one side call and is closed then, however it ended (see `startSide`). The registry
   *  entry, the model and the compaction of the conversation are none of its business. */
  oneShot?: boolean;
  /** Of a side call: the key of the conversation it is about. */
  sideOf?: string;
  /** The agent process still runs the model and effort of `meta`: nothing changed them since. */
  asOpened: boolean;
  /** Runtime config already applied via setSessionMode/setSessionConfigOption (no reset needed). */
  appliedMode?: string;
  appliedEffort?: string;
  /** `appliedModel` when `appliedEffort` was applied: another model may have dropped it. */
  effortModel?: string;
  /** The session's own effort before any variant changed it (`configOptions.effort`):
   *  restored when the user goes back to the model without a variant. Unknown for a session
   *  opened with a variant. */
  defaultEffort?: string;
  /** Model last applied with session/set_model: switching opus ↔ sonnet keeps the
   *  session (and its transcript) instead of spawning another agent. */
  appliedModel?: string;
  /** The agent's own `model` option as it last reported it: a change the bridge didn't ask for
   *  is Claude Code switching by itself (see `onAgentModel`). */
  agentModel?: string;
  /** A model change of ours is on its way: the agent's report of it is no switch. */
  settingModel?: boolean;
  /** Claude Code left the requested model by itself: `from` as OpenCode asks for it, `to` as the
   *  session runs. `followed`: OpenCode's session was moved to `to`, so asking for `from` again is
   *  the user's choice; until then it only means OpenCode doesn't know. */
  modelSwitch?: { from?: string; to: string; followed: boolean };
  /** OpenCode being moved after the switches so far (see `onAgentModel`). */
  following?: Promise<void>;
  /** OpenCode model id of the latest turn: the window Claude Code reports belongs to it. */
  ocModel?: string;
  /** A `usage_update.size` arrived since the latest prompt was sent (see `reportContextWindow`). */
  sizeThisPrompt?: boolean;
  /** Mode REQUESTED on the previous turn. When the request itself changes (the user
   *  reselects the plan agent), `modeChangedByAgent` is cleared so the new request wins. */
  requestedMode?: string;
  /** Set once the AGENT switches its own mode mid-session (ExitPlanMode approved:
   *  plan → default/acceptEdits). Tells the bridge to stop re-forcing the agent's
   *  configured mode on later turns, so the plan-exit sticks and implementation proceeds. */
  modeChangedByAgent?: boolean;
  /** `PromptResponse.usage` of the last turn: the SUM over every request of the turn
   *  (claude-agent-acp), so only its cache/output RATIOS are meaningful per request. */
  lastUsage?: any;
  /** Context occupancy of the latest request (`usage_update.used`): what OpenCode
   *  must see to decide on compaction. 0 right after a compaction. */
  contextUsed?: number;
  /** Context window of the session (`usage_update.size`). */
  contextSize?: number;
  /** Context size (input part) reported by the last `finish` of this session: the prefix
   *  the next request of the session finds already cached. Lets a step with no cache
   *  ratios (a fresh/child session mid-turn, before any PromptResponse.usage) still split
   *  its input instead of billing the whole context as uncached. */
  lastReportedInput?: number;
  /** Context occupancy when acpbridge last ran a `/compact` on its own (see selfCompact). */
  selfCompactedAt?: number;
  /** OpenCode session id — kept so end-of-turn can persist `lastUsage` to the registry. */
  ocSession?: string;
  /** Session of an OpenCode subagent (`x-parent-session-id`): short idle TTL. */
  isChild?: boolean;
  /** The OpenCode agent of this turn has the `question` tool (unknown → assume yes). */
  hasQuestion?: boolean;
  /** OpenCode agent driving this turn (`claude`, `claude-plan`, …), for logs
   *  and for the notice shown when the agent leaves plan mode on its own. */
  ocAgent?: string;
  /** Whose permission rules apply (`ocRulesScope`: the OpenCode location the plugin instance serves):
   *  two projects may configure the same agent id differently. */
  rulesScope?: string;
  /** One key per NON-SYSTEM message the ACP agent has already been told about.
   *  Comparing this against the incoming prompt distinguishes a normal append from
   *  a REVERT (prompt is a strict prefix) or a compaction (histories diverge). */
  sentKeys: string[];
  /** Same knowledge as anchors (historyMode shadow/v2): user messages + tool-call ids. */
  sentAnchors: string[];
  /** How the history it comes from ended: proof that nothing was undone when plugins changed old messages. */
  sentEnd?: SentEnd;
  /** `<system-reminder>`s already forwarded (they move around; send each once). */
  sentTransient: Set<string>;
  /** Factual context (OpenCode's `<env>` …) already sent, to send only deltas after. */
  lastContextBlock?: string;
  /** `pointer` mode: the client's system text (sanitized, trimmed) as the agent last learnt it.
   *  Undefined until the first prompt of the session carries it (see pointerBlocks). */
  lastSystem?: string;
  /** `hashText` of `lastSystem` whenever the agent's transcript was last given it (the
   *  operator's block, a restatement or a `<system-update>`). Kept in the registry, so a resume
   *  with unchanged instructions sends nothing. Cleared with `lastSystem` (see forgetSystem). */
  sysHash?: string;
  /** Created by a resume or a registry fork rather than fresh: the agent knows the operator's
   *  instructions only from its transcript, so they are restated once (see pointerBlocks). */
  resumed?: boolean;
  controller: StreamController | null;
  /** Stream parts produced while no controller was attached (the stream is closed
   *  between a tool-call and its continuation). Flushed into the next controller —
   *  dropping them is what truncated text and hid the reasoning block. */
  pending: LanguageModelV3StreamPart[];
  pendingTools: Set<string>;
  /** Permission bridge: question toolCallId → resolver of the deferred ACP
   *  requestPermission. The agent waits on the Promise while the user answers
   *  the `question` dialog; the tool-result (allow/deny) resolves it. */
  pendingPermissions: Map<string, (output: any) => void>;
  textId: string | null;
  reasoningId: string | null;
  /** Id prefixes this session minted (its own host's, plus those of the process it was
   *  resumed from). A tool-call/result carrying one of them is the agent's OWN traffic. */
  ownPrefixes: string[];
  /** Hashes of every text/reasoning block emitted to OpenCode: lets the next turn tell
   *  the agent's own answer (already in its session) from another model's. */
  ownTexts: Set<string>;
  /** Text accumulated per open text/reasoning block id (for `ownTexts`). */
  textAcc: Map<string, string>;
  /** All answer text of the current step, in order — matched as a whole too, should
   *  OpenCode ever store a step's text blocks as one part. */
  stepText: string;
  /** Generation of the latest `session/prompt` sent. A completion from an older one
   *  (cancelled, or merged by the agent's prompt queue) must not touch the stream. */
  gen: number;
  /** Settles when the latest prompt resolves — awaited before replacing a turn. */
  inflight: Promise<void> | null;
  /** The prompt finished while no stream was attached: finish the next one with it. */
  doneResp: any | null;
  /** Same for a FAILED prompt (usage limit, API error…): the next stream of the turn
   *  fails with it. Dropping it left OpenCode waiting on a turn that was already over. */
  doneErr: unknown;
  /** A prompt failed agent-side. claude-agent-acp stops reading the turn at the error and
   *  leaves its trailing `idle` queued: the next prompt would take it as its own end and
   *  return at once, empty, while the real answer runs unread. The session is re-opened
   *  in a new agent process (context kept) before the next prompt. */
  resync: boolean;
  /** Content updates received since the latest prompt was sent (see `isStale`). */
  genEvents: number;
  /** The session, while it is the copy a retry made (see `askedAgain`) and hasn't answered: the next try makes another
   *  one and deletes it, or a network that is down would leave a copy of the conversation per try. */
  retryCopy?: string;
  /** Re-open the session in place with the profile of the latest turn (`reopener`). */
  reopen: ((why: string) => Promise<boolean>) | null;
  /** The turn was aborted (stream cancelled / tool interrupted): its tail is discarded. */
  aborted: boolean;
  /** Tool-calls / permission questions collected for the step being closed. */
  stepItems: StepItem[];
  stepTimer: ReturnType<typeof setTimeout> | null;
  /** smartRevert: for each user message that opened a turn (its history index), the
   *  uuid of Claude's last transcript entry BEFORE it — where a revert can fork back to. */
  checkpoints: Checkpoint[];
  /** Native tool calls in flight (Task/Agent, WebSearch, Skill…), by ACP toolCallId. */
  nativeCalls: Map<string, { toolName?: string; title?: string; parent?: string }>;
  /** A native `/compact` is running after an OpenCode compaction (v2): its output is
   *  hidden and the next turn waits for it. */
  compacting: Promise<void> | null;
  hidden: boolean;
  /** A context-only replay turn is running (split replay): tool calls are refused. */
  priming?: boolean;
  /** OpenCode's latest compaction left this session as big as it was (summarized in a fork, or the
   *  native `/compact` that follows didn't work): its checkpoint opens a new one. */
  uncompacted?: boolean;
  /** The call being answered is OpenCode's compaction, not a turn (see `supersede`). */
  summarizing?: boolean;
  /** The Claude organization it last ran under (see carriedReasoning). Undefined in one just opened: its transcript says.
   *  Empty: another one, as Claude Code has just told. */
  org?: string;
  /** At the last change of account it was sent the summaries of its thinking under the other one. */
  carried?: boolean;
  /** Run once the current prompt finishes (after its `finish`). */
  afterTurn: (() => void) | null;
  /** Calls that arrived while no stream was attached (parallel subagents, a permission
   *  asked while OpenCode runs the previous step): emitted with the next continuation. */
  queuedItems: StepItem[];
  lastActive: number;
}

/** State of a session nothing has been sent to yet. */
function newState(
  init: Pick<TurnState, "key" | "host" | "idPrefix" | "sessionId" | "cwd" | "convKey" | "toolsKey" | "controller" | "ownPrefixes"> & Partial<TurnState>,
): TurnState {
  return {
    systemKey: "",
    cfgKey: "",
    asOpened: true,
    sentKeys: [],
    sentAnchors: [],
    sentTransient: new Set(),
    pending: [],
    pendingTools: new Set(),
    pendingPermissions: new Map(),
    textId: null,
    reasoningId: null,
    ownTexts: new Set(),
    textAcc: new Map(),
    stepText: "",
    gen: 0,
    inflight: null,
    doneResp: null,
    doneErr: null,
    resync: false,
    genEvents: 0,
    reopen: null,
    aborted: false,
    stepItems: [],
    stepTimer: null,
    queuedItems: [],
    nativeCalls: new Map(),
    checkpoints: [],
    compacting: null,
    hidden: false,
    afterTurn: null,
    lastActive: Date.now(),
    ...init,
  };
}

/** One tool-call (or bridged permission question) of the step sent to OpenCode. */
interface StepItem {
  id: string;
  toolName: string;
  input: string;
  /** Visible text emitted right before the call (the plan of an ExitPlanMode). */
  preface?: string;
  /** Read-only tool: wait briefly for siblings issued in parallel. */
  parallel?: boolean;
}

/** Mutable handle so the stream's `cancel` callback can reach the state that
 *  `onStart` resolves asynchronously. */
interface TurnRef {
  t: TurnState | null;
  /** OpenCode cancelled this stream: a turn still being set up must not send its prompt. */
  cancelled?: boolean;
  /** Called on cancel: ends a wait the turn is in (a running compaction). */
  onCancel?: () => void;
}

interface Continuation {
  t: TurnState;
  results: Array<{ toolCallId: string; result: unknown; output: any }>;
  /** History index of the last message carrying one of `results`. */
  lastResultAt: number;
  /** Messages after the results: a steered user message, a `<system-update>`,
   *  a subagent result, the max-steps prefill… The agent hasn't seen any of them. */
  extras: any[];
  /** A result says the tool was interrupted: the user aborted the turn. */
  aborted: boolean;
}

/** What the user answered in the bridged permission dialog. `always` persists an
 *  allow-rule (see bridge-rules.ts); anything ambiguous resolves as a denial. */
interface PermissionVerdict {
  approved: boolean;
  always: boolean;
}

/** Dialog labels — also the exact answers the verdict accepts (see `questionVerdict`). */
const ALLOW_ONCE = "Allow once";
const ALWAYS_ALLOW = "Always allow";
const DENY = "Deny";
/** The question of the ExitPlanMode dialog (see `askPlanApproval`). */
const PLAN_QUESTION = "Approve the plan above?";

/** What Claude Code does with a tool of the bridge. OpenCode already cuts long results, just above the 50,000 characters
 *  from which Claude Code keeps one in a file and shows 2 KB of it: this is the most it allows. And no tool is left
 *  for later, to be searched for first, however many there are. */
const TOOL_META = { "anthropic/maxResultSizeChars": 500_000, "anthropic/alwaysLoad": true };

/** A tool-result output that is an error (OpenCode RejectedError and the like). */
export function isErrorToolOutput(output: any): boolean {
  const ty = output?.type;
  return ty === "error-text" || ty === "error-json" || ty === "error" || (ty === "text" && isFailedTool(output.value));
}

/** A failed tool as OpenCode hands it to this kind of provider, which gets no error type: as text. Nothing but that exact
 *  shape, or what a tool prints would pass for its failure. */
function isFailedTool(text: unknown): boolean {
  if (typeof text !== "string" || !text.startsWith('{"error":{')) return false;
  try {
    const { error, content, ...rest } = JSON.parse(text);
    return typeof error?.type === "string" && typeof error.message === "string" && Array.isArray(content) && !Object.keys(rest).length;
  } catch { return false; }
}

/** The files of a tool's result: OpenCode takes them out of it and sends them in a user message of their own, after the
 *  results of the step. Undefined when `m` is no such message. */
function toolFiles(m: any): any[] | undefined {
  const [label, ...files] = m?.role === "user" && Array.isArray(m.content) ? m.content : [];
  return label?.text === "Attached media from tool result:" && files.length && files.every((p: any) => p?.type === "file") ? files : undefined;
}
/** What OpenCode leaves in a result that was nothing but files. */
const FILES_ASIDE = "Media attached in the following user message.";

/** A tool-result output as plain text. */
export function toolOutputText(output: any): string {
  if (!output) return "";
  if (output.type === "text" || output.type === "error-text") return String(output.value ?? "");
  if (output.type === "json" || output.type === "error-json") return JSON.stringify(output.value);
  if (output.type === "content") return (output.value as any[]).map((c) => (c.type === "text" ? c.text : "")).join("");
  return typeof output === "string" ? output : JSON.stringify(output);
}

/** Answer labels compared loosely: case, surrounding space, `_`/`-` and repeated spaces. */
function normLabel(s: string): string {
  return String(s ?? "").trim().toLowerCase().replace(/[_-]+/g, " ").replace(/\s+/g, " ");
}

/** End of OpenCode V2's model-facing text for a `question` answer (core tool/plugin/question.ts
 *  `toModelContent`): `User has answered your questions: "<question>"="<answer>". You can now continue…`. */
const ANSWER_TAIL = `". You can now continue`;

/** The answer the user gave to OUR question: typed output (`{ answers: [["…"]] }`) first, else
 *  the text OpenCode renders for the model, read right after the exact question we asked. Never a
 *  search over the whole output: the question carries agent-controlled text (a command, a path),
 *  so `echo "always allow"` answered with Deny used to read as an approval. Undefined when no
 *  answer can be read (dismissed, error, unknown shape): the caller fails closed. */
export function questionAnswer(output: any, question: string): string | undefined {
  if (!output || isErrorToolOutput(output)) return undefined;
  const answers = output?.value?.answers;
  if (Array.isArray(answers)) {
    const first = answers[0];
    const cand = Array.isArray(first) ? first[0] : first;
    if (typeof cand === "string") return cand;
    // Should OpenCode ever type the answer (an object with a stable id), prefer that.
    if (cand && typeof cand === "object") {
      const stable = (cand as any).label ?? (cand as any).value ?? (cand as any).text ?? (cand as any).optionId ?? (cand as any).id;
      if (typeof stable === "string") return stable;
    }
    return undefined;
  }
  // The rendered text as such, whatever type it is tagged with (JSON-encoding it would escape the quotes).
  const text = typeof output?.value === "string" ? output.value : toolOutputText(output);
  const head = `"${question}"="`;
  const at = text.indexOf(head);
  if (at < 0) return undefined;
  const rest = text.slice(at + head.length);
  const end = rest.lastIndexOf(ANSWER_TAIL);
  if (end >= 0) return rest.slice(0, end);
  return rest.endsWith('"') ? rest.slice(0, -1) : undefined;
}

/** Approve a bridged permission ONLY when the answer to our question is exactly one of the
 *  allow labels. Errors, dismissals, typed answers and anything unreadable deny. */
export function questionVerdict(output: any, question: string): PermissionVerdict {
  const answer = normLabel(questionAnswer(output, question) ?? "");
  if (answer && answer === normLabel(ALWAYS_ALLOW)) return { approved: true, always: true };
  if (answer && answer === normLabel(ALLOW_ONCE)) return { approved: true, always: false };
  return { approved: false, always: false };
}

/** First words that run whatever follows them: "always allow `sudo *`" would approve anything,
 *  so for these the rule is the exact command. */
const COMMAND_WRAPPERS = new Set([
  "sudo", "doas", "su", "env", "nohup", "timeout", "time", "nice", "xargs", "exec", "eval", "command", "builtin",
  "sh", "bash", "zsh", "fish", "dash", "ksh", "python", "python3", "node", "deno", "bun", "perl", "ruby", "php",
  "npx", "bunx", "pnpx", "uvx", "ssh",
]);

/** ExitPlanMode answers that never hand out more than "ask me about edits": claude-agent-acp ≥ 0.112
 *  ids first, then the older bare mode ids. Its elevated choices (auto, bypass, clear context) are
 *  `allow_always` and listed FIRST, so picking the first allow option granted the broadest one. */
const SAFE_PLAN_EXITS = ["exit-plan-default", "default", "exit-plan-accept-edits", "acceptEdits"];

function emptyUsage(): LanguageModelV3Usage {
  return {
    inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: undefined, text: undefined },
  } as LanguageModelV3Usage;
}

/** ACP turn `Usage` → `LanguageModelV3Usage` (so OpenCode shows the token consumption). */
function mapUsage(u: any): LanguageModelV3Usage {
  if (!u || typeof u !== "object") return emptyUsage();
  const noCache = u.inputTokens ?? undefined;
  const cacheRead = u.cachedReadTokens ?? undefined;
  const cacheWrite = u.cachedWriteTokens ?? undefined;
  const inTotal = (noCache ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    inputTokens: { total: inTotal || undefined, noCache, cacheRead, cacheWrite },
    outputTokens: { total: u.outputTokens ?? undefined, text: u.outputTokens ?? undefined },
  } as LanguageModelV3Usage;
}

/** Usage accounting (claude-agent-acp 0.31): `PromptResponse.usage` is the SUM over
 *  every API request of the turn — neither per request nor per session — so it is
 *  only used for ratios; the context size comes from `usage_update.used` (see
 *  `usageNow`). Subtracting snapshots (≤0.8) or reporting the sum as-is (0.9 working
 *  tree) both misled OpenCode's auto-compaction. */

async function collectGenerate(stream: ReadableStream<LanguageModelV3StreamPart>): Promise<LanguageModelV3GenerateResult> {
  const content: LanguageModelV3Content[] = [];
  let text = "";
  let finishReason: LanguageModelV3GenerateResult["finishReason"] = { unified: "stop", raw: undefined };
  let usage: LanguageModelV3Usage = emptyUsage();
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value.type === "text-delta") text += value.delta;
    else if (value.type === "tool-call") content.push(value as any);
    else if (value.type === "finish") { finishReason = value.finishReason; usage = value.usage; }
  }
  if (text) content.unshift({ type: "text", text } as any);
  return { content, finishReason, usage, warnings: [] };
}

/** The call comes from an OpenCode subagent session (V2 sends the parent's id). */
function isChildCall(options: LanguageModelV3CallOptions): boolean {
  const h = options.headers ?? {};
  return !!(h["x-parent-session-id"] ?? h["X-Parent-Session-Id"]);
}

/** Identity of what a session is CREATED with (`_meta.claudeCode.options` + system
 *  prompt mode). Model, effort and mode are applied live, so they don't count. */
/** The system prompt mode a session runs under: `pointer` unless the config names another one. */
/** The session's OpenCode tools (its toolsKey: the names, sorted, comma-joined). */
function toolNamesOf(t: TurnState): string[] {
  return t.toolsKey ? t.toolsKey.split(",") : [];
}

/** Another model's call in the history, named as Claude has the tool (when it has it). */
function tagName(t: TurnState | null, name: string): string {
  return t && toolNamesOf(t).includes(name) ? hostToolName(name) : name;
}

function systemModeOf(ctrl: ClaudeCodeControl): NonNullable<ClaudeCodeControl["systemPromptMode"]> {
  return ctrl.systemPromptMode ?? "pointer";
}

function profileKey(ctrl: ClaudeCodeControl, systemMode: string): string {
  const { model: _m, effort: _e, ...creation } = buildClaudeCodeOptions(ctrl);
  return hashText(JSON.stringify({ o: creation, s: systemMode }));
}

/** `_meta.claudeCode.options` for a session working in `cwd`: the clean brain (plus `extra`),
 *  with `PWD` set to that directory. Without it Claude Code takes PWD from the agent process
 *  (the OpenCode service's directory) while its cwd is the session's. Kept out of
 *  `buildClaudeCodeOptions`, so a directory never changes the creation profile (profileKey). */
function sessionOptions(ctrl: ClaudeCodeControl, cwd: string, extra?: Record<string, unknown>): Record<string, any> {
  const base: Record<string, any> = { ...buildClaudeCodeOptions(ctrl), ...(extra ?? {}) };
  return { ...base, env: { ...(base.env ?? {}), PWD: cwd } };
}

/** Message + structured data of an ACP error (`RequestError.data.errorKind`, details). */
function safeJson(v: unknown): string {
  try { return JSON.stringify(v) ?? ""; } catch { return ""; }
}

/** Readable text of any failure: an Error, or the plain JSON-RPC object the ACP SDK rejects with. */
function errorText(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "");
  const e = err as any;
  const text = [e.message, e.data !== undefined ? safeJson(e.data) : ""].filter(Boolean).join(" ");
  return text || safeJson(err) || String(err);
}

/** The agent process (or its connection) went away. Worded like the agent's own "process exited
 *  unexpectedly", which `onPromptError` already treats as "forget the session, resume next turn". */
function agentGoneError(why: string): Error {
  return new Error(`Claude Code agent process exited unexpectedly (${why}). The next message starts it again and resumes the Claude Code session.`);
}

/** Ends every request still waiting on one connection (see `guardConnection`). */
interface ConnectionLoss {
  error: Error | null;
  readonly waiting: Set<(err: Error) => void>;
}

function failRequests(loss: ConnectionLoss, err: Error) {
  if (loss.error) return;
  loss.error = err;
  for (const reject of loss.waiting) reject(err);
  loss.waiting.clear();
}

/** A connection whose pending requests fail when `loss` fires. The ACP SDK leaves them pending
 *  forever when the agent's stream ends, so a dead agent hung every live turn (and a restart, every
 *  turn still being set up). Each request leaves the waiting set as soon as it settles (a race with
 *  one shared promise kept every past request alive); fire-and-forget calls get a no-op handler. */
function guardConnection<T extends object>(raw: T, loss: ConnectionLoss): T {
  return new Proxy(raw, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result = value.apply(target, args);
        if (!result || typeof (result as any).then !== "function") return result;
        const guarded = new Promise((resolve, reject) => {
          if (loss.error) { reject(loss.error); return; }
          loss.waiting.add(reject);
          (result as Promise<unknown>).then(
            (v) => { loss.waiting.delete(reject); resolve(v); },
            (e) => { loss.waiting.delete(reject); reject(e); },
          );
        });
        guarded.catch(() => { /* awaited callers still get the rejection */ });
        return guarded;
      };
    },
  });
}

/** Resolve after `p` settles or after `ms`, whichever is first (never rejects). */
function settleWithin(p: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
    p.then(() => { clearTimeout(timer); resolve(); }, () => { clearTimeout(timer); resolve(); });
  });
}

/** How long a restart waits for `session/close` to reach the agent. */
const CLOSE_WAIT_MS = 1500;

/** Why a session was copied, for the note: the copy a retry makes is deleted if it fails too. */
const RETRY = "asked again after an error";
/** What the agent is told when a request brings nothing it doesn't have (Claude Code's own words for it). */
const GO_ON = { type: "text", text: "Continue from where you left off." } as const;

/** The last message of the prompt is a tool result: the call continues a tool loop. */
function endsWithToolResult(prompt: LanguageModelV3CallOptions["prompt"]): boolean {
  const msgs = (prompt as any[]).filter((m) => m?.role !== "system");
  return msgs.length > 0 && msgs[msgs.length - 1].role === "tool";
}

/** The CLI's diagnostic for a cycle interrupted before Claude answered (the turn was
 *  stopped mid tool loop): `[ede_diagnostic] result_type=user last_content_type=n/a`.
 *  claude-agent-acp 0.31 fails the NEXT prompt with it, so it describes an earlier turn,
 *  not the prompt that receives it. (0.99 swallows only its `stop_reason=null` form.) */
export function isInterruptedCycle(err: unknown): boolean {
  const raw = errorText(err);
  return /\[ede_diagnostic\]/.test(raw) && /\bresult_type=user\b/.test(raw) && /\blast_content_type=n\/a\b/.test(raw);
}

/** An error that ends the turn at once, with its text. OpenCode >= 2.1 retries any error it cannot
 *  classify (about 10 attempts over ~84 s) but not an HTTP one with `x-should-retry: false`, and since
 *  2.6 it shows what the response body says, not the error's own message ("Provider request failed
 *  with HTTP 402"). (APICallError.isInstance matches by a global symbol, so the host's AI SDK copy
 *  accepts it.) */
function finalError(statusCode: number, message: string, cause?: unknown): APICallError {
  return new APICallError({
    message,
    url: "acp://claude-code",
    requestBodyValues: {},
    statusCode,
    responseHeaders: { "x-should-retry": "false" },
    responseBody: JSON.stringify({ error: { message } }),
    isRetryable: false,
    cause,
  });
}

/** Claude's usage/rate limit, rewritten so the user knows to switch models — and in
 *  words OpenCode's retry classifier doesn't match ("try again", "overloaded"…), so it
 *  isn't retried in a loop against an exhausted subscription. */
export function limitError(err: unknown): APICallError | undefined {
  const raw = errorText(err);
  // Real limits only: "usage limit reached|<epoch>", "you've hit your session/weekly limit",
  // rate_limit_error, billing_error, out of (extra) usage — not any "limit reached" ("Context limit
  // reached · /compact") nor a stray 429 in some output.
  if (!/usage limit|hit your (?:\w+ )?limit|rate[ _-]?limit|billing_error|out of (?:extra )?usage|quota exceeded/i.test(raw)) return undefined;
  const epoch = raw.match(/\|(\d{10})\b/)?.[1];
  const resets = raw.match(/resets? (?:at )?([^.,;\n"{]+)/i)?.[1]?.trim();
  const when = epoch ? new Date(Number(epoch) * 1000).toLocaleString() : resets;
  // 402: OpenCode classifies it as QuotaExceeded.
  return finalError(402, `Claude Code: usage limit reached${when ? ` (resets: ${when})` : ""}. Switch to another model in OpenCode to continue; the Claude Code session is kept for when you come back.`, err);
}

/** A request from an agent other than the Claude Code ones: the plugin pairs this
 *  provider's models with its Claude Code agents (see plugin/pairing.ts) and flags the
 *  call with `pairedAgent: false`. */
export function pairingError(agent: unknown, modelId: string): APICallError {
  return finalError(400, `Claude Code: the model ${modelId} is reserved for the Claude Code agents (claude, claude-plan), and agent "${String(agent ?? "?")}" cannot use it. Switch to a Claude Code agent, or pick another model for this agent.`);
}

/** Current value of a session config option (`effort`, `model`), as new/resume and updates report it. */
function configOption(res: any, id: string): string | undefined {
  const options = res?.configOptions;
  const opt = Array.isArray(options) ? options.find((o: any) => o?.id === id) : undefined;
  return typeof opt?.currentValue === "string" ? opt.currentValue : undefined;
}
/** The session's own effort as the agent answers it on opening. Opened with one, it shows that. */
const ownEffort = (res: any, meta: any) => meta?.claudeCode?.options?.effort === undefined ? configOption(res, "effort") : undefined;
/** Value of the `effort` option that leaves it to Claude Code. */
const OWN_EFFORT = "default";

/** What `restart()` stopped. */
export interface RestartReport {
  /** An agent process (or transport) was running. */
  hadProcess: boolean;
  /** Live conversations closed (each resumes on its next turn). */
  sessions: number;
  /** Of those, turns that were running and got failed. */
  interrupted: number;
  pid?: number;
}

/** Every orchestrator in this OpenCode process. Global, not module state: OpenCode loads the
 *  provider (`aisdk:<spec>`) and the plugin separately, so they may not share module instances,
 *  and `/restart-acp` (plugin) has to reach the provider's agents. */
const ORCHESTRATORS = Symbol.for("opencode-claude-code-acpbridge.orchestrators");
export function liveOrchestrators(): Set<{ restart(): Promise<RestartReport> }> {
  const g = globalThis as any;
  return (g[ORCHESTRATORS] ??= new Set());
}

/** Listeners of the context window Claude Code reports per OpenCode model id (the plugin's
 *  `contextWindows`). Process-global for the same reason as the orchestrators. */
const WINDOW_LISTENERS = Symbol.for("opencode-claude-code-acpbridge.contextWindowListeners");
export function contextWindowListeners(): Set<(modelId: string, size: number) => void> {
  const g = globalThis as any;
  return (g[WINDOW_LISTENERS] ??= new Set());
}
function reportContextWindow(modelId: string, size: number) {
  for (const fn of contextWindowListeners()) { try { fn(modelId, size); } catch { /* listener's problem */ } }
}

/** Claude Code moved a session to another model by itself: its safeguards declined a request and it
 *  went on with a fallback (Sonnet 5.6 → Sonnet 5), or a `/model` was typed as a prompt. */
export interface ModelSwitch {
  /** OpenCode session. */
  sessionID: string;
  /** Model id OpenCode asked for, and the one the session runs on from now on. */
  from: string;
  to: string;
}
/** Who moves OpenCode's session to the model Claude Code went on with (the plugin's
 *  `followModelSwitch`): true when it did. Process-global for the same reason as the orchestrators. */
const SWITCH_LISTENERS = Symbol.for("opencode-claude-code-acpbridge.modelSwitchListeners");
export function modelSwitchListeners(): Set<(change: ModelSwitch) => Promise<boolean>> {
  const g = globalThis as any;
  return (g[SWITCH_LISTENERS] ??= new Set());
}
/** One listener per open project: the first that moves the session ends it. */
async function reportModelSwitch(change: ModelSwitch): Promise<boolean> {
  for (const fn of [...modelSwitchListeners()]) {
    try { if (await fn(change)) return true; } catch { /* listener's problem */ }
  }
  return false;
}

/** A turn failed by `/restart-acp`: the user decides when to send it again. */
export function restartError(): APICallError {
  return finalError(409, "Claude Code: the agent was restarted (/restart-acp) while this turn ran. Send your message again to continue; the Claude Code session is resumed.");
}

/** The agent refused to open the session in its folder: it was deleted (a removed worktree) while
 *  OpenCode had it open, and trying again doesn't bring it back. */
function folderError(err: unknown): APICallError | undefined {
  // The agent's own sentence: `errorText` would add the error's data to the folder's name.
  const folder = String((err as any)?.message ?? err).match(/`cwd` (?:does not exist|is not a directory)[^:]*: (.+)/)?.[1];
  if (!folder) return undefined;
  return finalError(400, `Claude Code: this session's folder is not there any more (${folder}). Create it again or move the session to another folder, then send your message again.`, err);
}

/** What a failed stream hands OpenCode: the bridge's classified errors as they are (usage limit,
 *  pairing, restart, folder gone), anything else as an Error with a readable message. A plain
 *  JSON-RPC object showed — and was logged — as "[object Object]". */
export function streamError(err: unknown): unknown {
  if (APICallError.isInstance(err)) return err;
  return limitError(err) ?? folderError(err) ?? (err instanceof Error ? err : new Error(errorText(err) || "Claude Code agent error"));
}

/** SIGTERM, then SIGKILL if the process is still there after `graceMs`. */
function stopProcess(child: ChildProcess, graceMs = 3000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* gone */ }
      resolve();
    }, graceMs);
    timer.unref?.();
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    try { child.kill("SIGTERM"); } catch { clearTimeout(timer); resolve(); }
  });
}

/** Total text size of a prompt (diagnostics). */
function blocksChars(blocks: any[]): number {
  let n = 0;
  for (const b of blocks) n += typeof b?.text === "string" ? b.text.length : 0;
  return n;
}


export class ACPOrchestratorModel implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "acp";
  readonly modelId: string;
  readonly supportedUrls: Record<string, RegExp[]> = {};

  private agent: ChildProcess | null = null;
  private closeTransport: (() => void) | null = null;
  private connection: any = null;
  private connecting: Promise<void> | null = null;
  /** Live conversations, keyed by OpenCode sessionID (or the conversation hash).
   *  ONE state per conversation: a single shared state made two open chats — or a
   *  subagent — tear each other's session down and replay the history every turn. */
  private readonly sessions = new Map<string, TurnState>();
  /** Same states indexed by ACP sessionId, to route agent-initiated callbacks. */
  private readonly byAcpSession = new Map<string, TurnState>();
  /** Per-conversation lock for session lookup/creation (see `startFresh`). */
  private readonly locks = new Map<string, Promise<void>>();
  /** Per-call model override (see `doStream`). */
  private readonly callModel = new WeakMap<object, string>();
  /** Conversations whose latest request hit Claude's usage limit, which can be one model's only (see `cachedRun`). */
  private readonly outOfUsage = new Set<string>();
  private idSeq = 0;
  private promptCaps: Record<string, boolean> = {};
  /** The agent merges a prompt sent mid-turn into the running turn (claude-agent-acp). */
  private promptQueueing = false;
  /** How a fork is cut at a checkpoint: by ACP `cursorId` (claude-agent-acp ≥ 0.109: the fork
   *  copies the transcript with FRESH uuids, so `resumeSessionAt` of the source no longer
   *  exists in it) or by `resumeSessionAt` in the creation options (older agents). */
  private forkByCursor = false;
  /** The agent can delete a session with its transcript (`session/delete`). */
  private sessionDelete = false;
  /** The agent has no session/set_model: models go through the `model` config option. */
  private modelByConfig = false;
  /** Bumped on every connection, restart and agent loss: callbacks and setups of an older
   *  connection see another value and stand down. */
  private epoch = 0;
  /** Fails every request still waiting on the current connection (see `guardConnection`). */
  private failConnection: ((err: Error) => void) | null = null;
  /** OpenCode sessions whose turn was waiting on OpenCode's tools when `/restart-acp` ran: the
   *  continuation bringing those results has no agent turn left to finish, so it fails once. */
  private readonly restartedSessions = new Set<string>();

  constructor(private readonly config: ACPModelConfig) {
    this.modelId = config.modelId ?? "claude-code";
    liveOrchestrators().add(this);
  }

  // ---- LanguageModelV3 ------------------------------------------------------

  async doStream(
    options: LanguageModelV3CallOptions,
    /** Model for THIS call when one orchestrator (one agent process) serves several
     *  OpenCode models — see `ACPModelView`. */
    modelId?: string,
  ): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart>; warnings: never[] }> {
    if (modelId) this.callModel.set(options, modelId);
    const po = this.providerOptions(options);
    if (po.pairedAgent === false) throw pairingError(po.ocAgent, this.callModel.get(options) ?? this.modelId);
    // A turn woken only by a note the bridge posted for the user (`/sessions-acp`): answered
    // here, empty, without calling the agent — the note is for the user, not for Claude.
    if (endsWithBridgeNotice(options.prompt)) {
      dbg(`bridge notice only — turn answered without the agent`);
      const stream = new ReadableStream<LanguageModelV3StreamPart>({
        start: (controller) => {
          controller.enqueue({ type: "stream-start", warnings: [] });
          // The UIs show a synthetic message by its description only: the note goes out as
          // this turn's answer (it starts with the marker too, so it never reaches Claude).
          const text = bridgeNoticeText(options.prompt);
          if (text) {
            const id = `notice-${Date.now()}`;
            controller.enqueue({ type: "text-start", id });
            controller.enqueue({ type: "text-delta", id, delta: text });
            controller.enqueue({ type: "text-end", id });
          }
          controller.enqueue({ type: "finish", usage: emptyUsage(), finishReason: { unified: "stop", raw: "bridge-notice" } });
          controller.close();
        },
      });
      return { stream, warnings: [] };
    }
    if (recording()) {
      record(this.convId(options), {
        kind: "call",
        modelId: this.callModel.get(options) ?? this.modelId,
        ocAgent: po.ocAgent,
        poKeys: Object.keys(po),
        headers: Object.fromEntries(Object.entries(options.headers ?? {}).filter(([k]) => /^x-/i.test(k))),
        tools: (options.tools ?? []).map((x: any) => x.name),
        toolChoice: options.toolChoice,
        prompt: sanitizePrompt(options.prompt as any[]),
      });
    }
    const ocSession = typeof po.ocSession === "string" ? po.ocSession : undefined;
    const step = po.requestKind !== "generate" && po.requestKind !== "compaction"; // of the conversation, not next to it
    if (step && ocSession && this.restartedSessions.delete(ocSession) && endsWithToolResult(options.prompt)) {
      dbg(`${ocSession}: tool results for a turn stopped by /restart-acp — failing the continuation`);
      throw restartError();
    }
    // A side call may hold results the running turn waits for: they are not its to deliver.
    const continuation = step ? this.detectContinuation(options.prompt, options) : null;
    const ref: TurnRef = { t: continuation?.t ?? null };
    const stream = new ReadableStream<LanguageModelV3StreamPart>({
      start: (controller) => void this.onStart(controller, options, continuation, ref),
      cancel: () => this.onCancel(ref),
    });
    return { stream, warnings: [] };
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    return collectGenerate(stream);
  }

  // ---- turn lifecycle -------------------------------------------------------

  private async onStart(
    controller: StreamController,
    options: LanguageModelV3CallOptions,
    continuation: Continuation | null,
    ref: TurnRef,
  ) {
    try {
      controller.enqueue({ type: "stream-start", warnings: [] });

      // (1) Continuation of a deferred tool-call OR a bridged permission — resume
      // the same agent turn.
      if (continuation?.aborted && continuation.extras.length) {
        // The user interrupted the turn while a tool ran and then wrote again: OpenCode
        // records the tool as `aborted` and appends the new message. Resolving the tool
        // would continue the OLD turn and swallow that message — stop the turn instead,
        // then handle the prompt as a fresh turn whose tail is the new message.
        const t = continuation.t;
        this.decide(options, { decision: "interrupted", session: t.sessionId, results: continuation.results.map((r) => r.toolCallId), extras: continuation.extras.length });
        this.abortTurn(t, "tool interrupted by the user");
        await this.settle(t);
        this.markKnown(t, historyOf(options.prompt).slice(0, continuation.lastResultAt + 1));
        continuation = null;
      }
      if (continuation) {
        const t = continuation.t;
        ref.t = t;
        t.controller = controller;
        t.lastActive = Date.now();
        // Everything in this prompt is known to the agent once this branch is done: its
        // own tool-calls, the results it receives right now and the extras delivered
        // below. Recording them is what stops the next turn from replaying them.
        this.markKnown(t, historyOf(options.prompt));
        // Text/thinking that arrived while the stream was closed goes out FIRST, in
        // order, so nothing the agent said before calling the tool is lost.
        this.flushPending(t);
        // Tools, instructions or directory OpenCode changed since the last step: the live
        // session takes them before the results go back (see applyMidTurnChanges).
        const changed = await this.applyMidTurnChanges(t, options, continuation.extras.length > 0);
        // Cancelled while the agent re-fetched the tools: abortTurn already ran and rejected the
        // pending calls. Nothing more goes out; the stream is closed unless the cancel closed it.
        if (changed.stale) {
          try { controller.close(); } catch { /* already cancelled */ }
          return;
        }
        this.decide(options, {
          decision: "continuation", session: t.sessionId,
          results: continuation.results.map((r) => r.toolCallId), extras: continuation.extras.length,
          ...(changed.toolsChanged ? { toolsChanged: true } : {}),
          ...(changed.sysBlocks.length ? { systemUpdate: true } : {}),
        });
        // Steered message / update: queued into the RUNNING turn, exactly like typing
        // while Claude Code works (claude-agent-acp `promptQueueing`). The original
        // prompt then resolves early; the generation guard keeps it off this stream.
        // Without queueing it rides on the last tool result instead.
        // Keep the registry in step mid-turn too: a restart now resumes right here
        // instead of replaying every tool round-trip since the user's message.
        this.persistLink(t, t.sentKeys.length, t.sentAnchors);
        const extraBlocks = [
          ...changed.sysBlocks,
          ...this.carriedReasoning(t),
          ...(continuation.extras.length ? this.midTurnBlocks(t, continuation.extras) : []),
        ];
        const results = continuation.results;
        const lastTool = results.map((r) => !t.pendingPermissions.has(r.toolCallId)).lastIndexOf(true);
        const piggyback = extraBlocks.length > 0 && !this.promptQueueing && lastTool >= 0;
        results.forEach(({ toolCallId, result, output }, i) => {
          const permResolve = t.pendingPermissions.get(toolCallId);
          if (permResolve) {
            // Permission bridge: the user's `question` answer came back as the
            // tool-result → resolve the deferred requestPermission.
            t.pendingPermissions.delete(toolCallId);
            permResolve(output);
            return;
          }
          t.pendingTools.delete(toolCallId);
          t.host.resolveToolCall(toolCallId, piggyback && i === lastTool ? this.appendToResult(result, extraBlocks) : result);
        });
        if (extraBlocks.length && !piggyback) {
          if (this.cancelledBeforePrompt(ref, t)) return;
          this.sendPrompt(t, extraBlocks);
        }
        // The prompt already failed (usage limit hit while OpenCode ran the step): nothing
        // will continue this turn — fail it now instead of leaving OpenCode waiting.
        if (t.doneErr) this.failFromDone(t);
        // Calls that arrived while OpenCode ran the previous step go out now as the next one.
        else if (t.queuedItems.length) {
          t.stepItems.push(...t.queuedItems);
          t.queuedItems = [];
          this.closeStep(t);
        } else if (t.doneResp && !(extraBlocks.length && !piggyback)) this.finishFromDone(t);
        return;
      }

      // Serialized per conversation: two calls racing for the same key (title + first
      // turn in programmatic use, a retry) must not both create a session — the loser
      // would be orphaned with its Claude Code process. A side question neither waits for the
      // conversation nor makes it wait.
      const side = this.providerOptions(options).requestKind === "generate"
        || (await this.withLock(this.convId(options), () => this.startFresh(controller, options, ref)));
      if (side) await this.startSide(controller, options, ref);
    } catch (err) {
      dbg(`onStart error: ${errorText(err)}`);
      try { controller.enqueue({ type: "error", error: streamError(err) }); } catch { /* ignore */ }
      try { controller.close(); } catch { /* ignore */ }
    }
  }

  /** Enqueue if a stream is attached; otherwise BUFFER. The stream is closed between
   *  a tool-call and its continuation, and text/thought chunks keep arriving on the
   *  (independent) ACP stdio channel meanwhile — dropping them truncated answers and
   *  hid the reasoning block entirely. */
  private emit(t: TurnState, part: LanguageModelV3StreamPart) {
    if (t.hidden) return; // native /compact chatter ("Compacting…") is not part of the answer
    this.trackOwnText(t, part);
    if (t.controller) {
      try { t.controller.enqueue(part); return; } catch { /* closed underneath us */ }
    }
    t.pending.push(part);
    // Cap anti-OOM: con el controller cerrado mucho rato `pending` crecería sin
    // límite — se descartan los chunks más antiguos.
    if (t.pending.length > MAX_PENDING_PARTS) {
      t.pending.splice(0, t.pending.length - MAX_PENDING_PARTS);
      dbg(`pending overflow (>${MAX_PENDING_PARTS}) — dropped the oldest parts`);
    }
  }

  /** A turn that is not a continuation: reuse the live session (append), or create /
   *  resume one. Runs under the conversation lock. True when the call is no step of the
   *  conversation after all: `startSide` answers it, out of the lock. */
  private async startFresh(controller: StreamController, options: LanguageModelV3CallOptions, ref: TurnRef): Promise<true | void> {
    await this.ensureConnected();
    const tools = this.convertTools(options.tools);
    const ctrl = this.effectiveCtrl(options);
    const po = this.providerOptions(options);
    const ocSession: string | undefined = po.ocSession;
    const convKey = hashText(firstUserText(options.prompt));
    const toolsKey = tools.map((x) => x.name).sort().join(",");
    // The system prompt is part of the session identity ONLY when it actually
    // travels. Under `preset` (the opt-out from the `pointer` default) OpenCode's system is never sent
    // (see buildSystemPromptMeta), so hashing it would tear the session down —
    // and replay the whole history — every time OpenCode swaps agents or its
    // dynamic blocks (date, AGENTS.md, skills) shift. The factual part of that
    // system is forwarded separately as user context (see contextBlocks).
    const systemMode = systemModeOf(ctrl);
    // `pointer` is fixed too: the client's text changes as a `<system-update>`, never by dropping the
    // session. Its base prompt is part of the identity: another base is a new session, not a silent swap.
    const systemKey = systemMode === "preset" ? "preset"
      : systemMode === "pointer" ? `pointer:${hashText(ctrl.basePrompt ?? BASE_PROMPT)}`
      : hashText(systemText(options.prompt));
    // Params baked into newSession's _meta (thinking/systemPromptMode) can't change
    // mid-session → a change forces a fresh session. mode/effort are applied at
    // runtime via set_mode/set_config_option instead (no reset needed).
    const cfgKey = profileKey(ctrl, systemMode);
    const hist = historyOf(options.prompt);
    const keys = hist.map((m) => msgKey(m));

    const key = ocSession ?? convKey;
    const live = this.sessions.get(key);
    const mode = this.historyMode(ctrl);
    // OpenCode compacted (this session, or another model before switching back): the
    // history now starts at its `<conversation-checkpoint>`.
    const checkpoint = firstUserText(options.prompt).startsWith("<conversation-checkpoint>");

    // An OpenCode compaction request: the live session holds the whole conversation
    // with a warm cache — summarizing there costs a normal turn, not a cold replay of
    // everything into a throwaway session. Busy (OpenCode also compacts in the background of a
    // turn) or not live, it is answered on the side: the conversation's session is its turns'.
    // So is the conversation reduced to one text, without its tools: OpenCode sends that when the
    // history doesn't fit any more, which is what the live session holds.
    if (po.requestKind === "compaction") {
      const reduced = tools.length === 0 && live?.toolsKey !== "";
      const able = live && !reduced && !this.outOfUsage.has(key); // its model can write it
      return able && (await this.serveCompaction(live, controller, options, ref, mode)) ? undefined : true;
    }
    // A caller that doesn't say what the request is (programmatic use): one without tools, next to
    // a live conversation that has them, is a title or a summary. A genuinely tool-less
    // conversation keeps reusing its own session.
    if (po.requestKind === undefined && tools.length === 0 && live && live.toolsKey !== "") return true;

    let t = this.sessions.get(key);
    // Still answering a compaction: the turn takes the session over. That call ends with an error
    // (OpenCode retries it, on the side then); left as it was, its stream never ended.
    if (t?.controller) this.supersede(t);
    // A live session dropped below is closed asynchronously; resuming the same Claude Code
    // session waits for that close (else the late close could hit the resumed one).
    let droppedId: string | undefined;
    let droppedClose: Promise<unknown> | undefined;
    // The connection this setup started on: a restart or a dead agent in between ends it.
    const epoch = this.epoch;
    // The history opens with another message: OpenCode compacted it, or the id is another conversation's
    // now — unless the agent's last tool call is still there: then a plugin changed that message.
    const reopened = !!t && t.convKey !== convKey;
    const edited = reopened && mode !== "legacy" && !(checkpoint && t!.uncompacted) && seenDespiteEdits(t!.sentEnd, hist) !== undefined;
    const newCheckpoint = checkpoint && mode === "v2" && reopened && !edited;
    let outgrown = false;
    // Nothing of this conversation was ever answered: its session has only the message that failed.
    let startOver = false;
    if (t && edited) t.convKey = convKey;
    else if (t && reopened && !newCheckpoint) {
      // key reused for another conversation (or compacted, outside v2)
      if (checkpoint && mode !== "legacy") this.decide(options, { decision: "shadow-checkpoint", session: t.sessionId });
      else this.decide(options, { decision: "drop", session: t.sessionId, reason: "another conversation under the same id", sent: t.sentKeys.length, keys: keys.length });
      droppedId = t.sessionId;
      droppedClose = this.endTurn(t);
      t = undefined;
    }

    // (2) Reuse the live session whenever we can — this is what keeps the cache warm.
    if (t) {
      let drop: string | null = null;
      if (t.compacting && !(newCheckpoint && t.uncompacted)) {
        await this.awaitCompaction(t, controller, ref);
        if (ref.cancelled) return;
      }
      // Kept, a session OpenCode compacted without would stay as big as it was, and have OpenCode
      // compact again at every step.
      if (newCheckpoint && t.uncompacted) {
        drop = "OpenCode compacted the conversation, not this session";
        outgrown = true;
      }
      else if (t.systemKey !== systemKey) drop = "system prompt changed";
      else if (t.cfgKey !== cfgKey) {
        // Another agent profile (native tools, allowed tools, setting sources…): those are
        // fixed at creation. Fork the live session with the new profile — same context,
        // no replay — instead of starting over; only a failed fork falls back to that.
        const cls = this.classify(t, hist, keys, ctrl);
        if (cls.kind !== "append" || !(await this.forkInPlace(t, ctrl, tools, options.prompt, cfgKey))) {
          drop = "creation config changed";
        }
      }
      // The message that failed, asked again: the session has it, unanswered, and with one more Claude would read it
      // twice — or once per try, while the network is down. It goes back to right before that message.
      let cut: Checkpoint | undefined;
      const again = !drop && t.resync ? this.askedAgain(t, hist, keys, ctrl) : undefined;
      if (again !== undefined) {
        const cp = t.checkpoints.find((c) => c.at === again);
        if (cp && (await this.forkInPlace(t, ctrl, tools, options.prompt, cfgKey, undefined, RETRY, cp))) cut = cp;
        // The session's very first prompt: there is nothing before it to go back to.
        else if (again === 0 && t.gen <= 1 && !t.resumed) {
          drop = "asked again before any answer";
          startOver = true;
        }
      }
      // The previous prompt failed agent-side: talk to a new agent process, not to the one
      // still holding that turn's leftovers (see `resync`).
      if (!drop && t.resync && !(await this.reopenInPlace(t, ctrl, tools, options.prompt, cfgKey, "recovering after an agent error"))) {
        drop = "agent session out of sync";
      }
      if (!drop) {
        // A changed tool set is applied to the LIVE session (MCP list_changed)
        // rather than forcing a new one.
        if (t.toolsKey !== toolsKey) {
          t.host.setTools(tools);
          t.toolsKey = toolsKey;
          const runtime = t.host.hasRuntime;
          // A cancel while the agent re-fetches reaches this turn only through `ref`, so it is
          // set for the wait. `t.aborted` may already be true from an earlier cancel: compare it.
          const wasAborted = t.aborted;
          ref.t = t;
          const fetched = await t.host.notifyToolsChanged();
          ref.t = null;
          if (this.sessions.get(t.key) !== t || (t.aborted && !wasAborted)) {
            try { controller.close(); } catch { /* already cancelled */ }
            return;
          }
          dbg(`tools changed (${tools.length}) — refreshed in place, session kept${fetched ? "" : runtime ? " — agent did not re-fetch in time" : " — no runtime connected"}`);
        }
        let cls = cut ? this.rewindTo(t, hist, cut) : this.classify(t, hist, keys, ctrl, options);
        // v2: OpenCode's checkpoint replaced the history. Keep the session, and tell it the checkpoint.
        let lead: any[] = cut?.at === 0 && checkpoint ? [{ type: "text", text: CHECKPOINT_NOTE }] : [];
        if (cls.kind !== "append" && newCheckpoint) {
          this.decide(options, { decision: "checkpoint-keep", session: t.sessionId });
          cls = { kind: "append", fromIndex: 0 };
          lead = [{ type: "text", text: CHECKPOINT_NOTE }];
          t.convKey = convKey;
        }
        // smartRevert: the user rewound to a message that opened a turn of this session →
        // fork the session at Claude's state right before it. Nothing is replayed and the
        // shared prefix stays cached; anything unexpected falls back to a new session.
        if (cls.kind !== "append" && ctrl.smartRevert !== false) {
          // Anchors (not the legacy per-message keys) locate the rewind point in v2/shadow-v2:
          // the legacy key of an old, re-rendered message would put it far too early.
          const cur = t;
          const legacyAt = classifyHistory(cur.sentKeys, keys).fromIndex;
          const cp = mode === "v2"
            ? pickCheckpoint(cur.checkpoints, sharedExtent(cur.sentAnchors, hist))
            : cur.checkpoints.find((c) => c.at === legacyAt);
          if (!cp) dbg(`smartRevert: no checkpoint for the rewind (extent ${mode === "v2" ? sharedExtent(cur.sentAnchors, hist) : legacyAt}, hist ${hist.length}, checkpoints [${cur.checkpoints.map((c) => c.at).join(",")}])`);
          if (cp && (await this.forkInPlace(t, ctrl, tools, options.prompt, cfgKey, undefined, "revert", cp))) {
            cls = this.rewindTo(t, hist, cp, false);
            this.decide(options, { decision: "smart-revert", session: t.sessionId, at: cp.at, uuid: cp.uuid, from: cp.sid });
          }
        }
        if (cls.kind === "append" && cls.edited) t.checkpoints = verifiedCheckpoints(t.checkpoints, hist);
        if (cls.kind !== "append") {
          drop = cls.kind === "revert" ? "history reverted" : "history diverged (compaction/rollback)";
        } else {
          const live = t;
          ref.t = live;
          dbg(`reuse session ${live.sessionId} — ${keys.length - cls.fromIndex} new msg(s) (cache-friendly)`);
          // A fresh user turn: a prior turn that is still running or was abandoned
          // (continuation never arrived) is stopped first, so it can neither hang the
          // agent nor leak its leftovers into this answer.
          if (live.inflight || live.pendingTools.size || live.pendingPermissions.size) {
            this.abortTurn(live, "superseded by a new user turn");
            await this.settle(live);
          }
          live.pending = [];
          live.doneResp = null;
          live.doneErr = null;
          live.summarizing = false;
          live.reopen = this.reopener(live, ctrl, tools, options.prompt, cfgKey);
          live.controller = controller;
          live.lastActive = Date.now();
          live.isChild = isChildCall(options);
          if (ocSession) live.ocSession = ocSession;
          if (po.ocAgent) live.ocAgent = String(po.ocAgent);
          live.hasQuestion = typeof po.hasQuestion === "boolean" ? po.hasQuestion : undefined;
          live.rulesScope = typeof po.ocRulesScope === "string" ? po.ocRulesScope : undefined;
          live.ocModel = this.callModel.get(options) ?? this.modelId;
          await this.applySessionConfig(live, ctrl);
          // The tail opens with the agent's OWN previous answer (V2 stores it after we
          // sent the prompt): it already has it, so it isn't sent back.
          const rawTail = hist.slice(cls.fromIndex);
          const tail = this.dropOwnLead(live, rawTail);
          const news = this.blocksFor(tail, live);
          const blocks = [
            ...this.contextBlocks(live, options.prompt, ctrl),
            ...this.carriedReasoning(live),
            ...lead,
            ...(news.length ? news : this.againBlocks(hist)),
            ...this.cwdNote(live, po),
          ];
          this.decide(options, {
            decision: "reuse", session: live.sessionId, from: cls.fromIndex, sent: live.sentKeys.length,
            keys: keys.length, tail: tail.length, ownSkipped: rawTail.length - tail.length, chars: blocksChars(blocks),
            ...(cut ? { again: true } : {}),
          });
          if (ctrl.smartRevert !== false) this.recordCheckpoint(live, hist, cls.fromIndex);
          this.markKnown(live, hist);
          this.persistLink(live, hist.length, live.sentAnchors);
          if (this.cancelledBeforePrompt(ref, live)) return;
          this.sendPrompt(live, blocks);
          return;
        }
      }
      dbg(`dropping session ${t.sessionId} — ${drop}`);
      {
        const at = this.classify(t, hist, keys, ctrl).fromIndex;
        this.decide(options, {
          decision: "drop", session: t.sessionId, reason: drop, at, sent: t.sentKeys.length, keys: keys.length,
          sentKey: t.sentKeys[at], inKey: keys[at],
        });
      }
      droppedId = t.sessionId;
      droppedClose = this.endTurn(t);
      t = undefined;
    }

    // (3) Need a session: new conversation, or the history diverged, or a
    // resumable session from a new process. Set up the MCP host once.
    // Unique per-host prefix so minted toolCallIds NEVER collide with ids from a
    // previous session still present in OpenCode's replayed history (a fresh host is
    // created on every session reset). A random nonce is robust across resets, process
    // restarts and resume — unlike a per-host counter, which restarts at 0.
    const idPrefix = `acp_${randomBytes(5).toString("hex")}_`;
    const host = new McpHost("host", idPrefix);
    await host.start();
    host.setTools(tools);
    const serverConfig = host.getServerConfig();

    // Try to RESUME a registered Claude Code session (new process, no live state,
    // history grew rather than diverged) → no history replay (saves tokens). Else
    // create a fresh session and replay the full history.
    const resumeId: string | undefined = po.resumeId;
    let resumeLen: number = typeof po.resumeLen === "number" ? po.resumeLen : 0;
    const resumePrefixes: string[] = Array.isArray(po.resumeIdPrefixes) ? po.resumeIdPrefixes.map(String) : [];
    const resumeCps: Checkpoint[] = Array.isArray(po.resumeCheckpoints)
      ? po.resumeCheckpoints.filter((c: any) => c && typeof c.uuid === "string" && typeof c.sid === "string" && typeof c.at === "number")
      : [];
    let sessionId: string | undefined;
    let replayFull = true;
    let defaultEffort: string | undefined;
    let agentModel: string | undefined;
    let meta: any;
    let carriedCps: Checkpoint[] = [];
    // Calls the resumed session made whose results nobody took back to it.
    let late: string[] = [];
    // The registry's `sysHash` of a plain resume (not a fork: a fork is cut at a checkpoint, and
    // the stored hash describes the latest state): the operator's instructions it holds.
    let seedSysHash: string | undefined;
    // The registry proves what the agent session holds: a history without it was rewound, and
    // resuming would bring the undone turns back.
    const held = resumeId ? this.registeredExtent(po, hist) : undefined;
    // A registry entry for a DIFFERENT conversation (first message changed: compaction,
    // or a reused id) must not be resumed — the agent would carry the wrong context.
    const sameConv = !po.resumeConvKey || po.resumeConvKey === convKey || (!!held?.edited && !outgrown);
    if (!sameConv) dbg(`resumeConvKey mismatch (registry=${po.resumeConvKey} current=${convKey}) — not resuming`);
    // Claude Code works in the OpenCode session's directory. A registered session is
    // resumed where it was created: its transcript lives under that directory's slug, and
    // entries from before the registry kept one were all created in the default.
    let cwd = this.sessionCwd(po);
    if (resumeId && sameConv && !startOver && (resumeLen > 0 || po.resumeImported === true)) {
      const resumeCwd = typeof po.resumeCwd === "string" && po.resumeCwd ? po.resumeCwd : this.defaultCwd();
      const rewound = !held;
      if (held) resumeLen = held.len;
      // As long as what the session holds: the same request again. Without a proof, maybe a revert.
      if (held && (hist.length > resumeLen || typeof po.resumeSentHash === "string")) {
        try {
          // Re-apply the clean-brain options and the system prompt on resume too. Without the
          // options the agent falls back to its defaults (--tools default, --setting-sources=user,
          // project,local, no --strict-mcp-config) and the resumed session regains native tools +
          // the claude.ai connectors; without the prompt it loses the session's system prompt.
          meta = this.sessionMeta(options.prompt, ctrl, tools, resumeCwd);
          const unanswered = this.lateCalls(hist, resumeLen, resumePrefixes);
          const closing = this.takeOver(resumeId, unanswered);
          if (droppedClose && resumeId === droppedId) closing.push(droppedClose);
          if (closing.length) await settleWithin(Promise.all(closing), SETTLE_MS);
          const resumed = await this.conn.unstable_resumeSession({
            sessionId: resumeId,
            cwd: resumeCwd,
            mcpServers: [serverConfig],
            _meta: meta,
          } as any);
          sessionId = resumeId;
          replayFull = false;
          cwd = resumeCwd;
          late = unanswered;
          carriedCps = held.edited ? verifiedCheckpoints(resumeCps, hist) : resumeCps;
          seedSysHash = typeof po.resumeSysHash === "string" ? po.resumeSysHash : undefined;
          defaultEffort = ownEffort(resumed, meta);
          agentModel = configOption(resumed, "model");
          dbg(`resume ${resumeId} (oc=${ocSession ?? "?"}) — no history replay`);
        } catch (e) {
          dbg(`resume ${resumeId} failed (${errorText(e)}) — fresh session`);
        }
      } else if (rewound && ctrl.smartRevert !== false) {
        // Rewound while no process held the session (restart, idle eviction): fork the
        // transcript at the newest rewind point the history still matches.
        const cp = verifiedCheckpoint(resumeCps, hist);
        if (!cp) {
          // Why no rewind point matched: each checkpoint's recorded prefix hash against the incoming one.
          const anchors = anchorsOf(hist);
          const seen = resumeCps.map((c) => {
            const n = anchors.filter((x) => x.at < c.at).length;
            return `${c.at}:${c.h ?? "-"}→${anchorsHash(anchors.slice(0, n).map((x) => x.key))}`;
          });
          dbg(`smartRevert: no registry checkpoint matches (hist ${hist.length}, sent ${resumeLen}, ${po.resumeSentHash}→${prefixHash(hist, resumeLen)}; checkpoints ${seen.join(" ") || "none"})`);
        }
        if (cp) {
          meta = this.sessionMeta(options.prompt, ctrl, tools, resumeCwd);
          try {
            const forked = await this.forkSessionAt(resumeId, resumeCwd, [serverConfig], meta, cp);
            if (!forked?.sessionId) throw new Error("fork returned no sessionId");
            sessionId = forked.sessionId;
            replayFull = false;
            cwd = resumeCwd;
            resumeLen = cp.at;
            carriedCps = resumeCps.filter((c) => c.at < cp.at);
            defaultEffort = ownEffort(forked, meta);
            agentModel = configOption(forked, "model");
            this.decide(options, { decision: "smart-revert", session: sessionId, at: cp.at, uuid: cp.uuid, from: cp.sid, source: "registry" });
            note(`session ${cp.sid} → fork ${sessionId} (revert after a restart, context kept) — resumable with: claude --resume ${sessionId}`);
          } catch (e) {
            dbg(`fork of ${cp.sid} at ${cp.uuid} failed (${errorText(e)}) — fresh session`);
          }
        }
      }
    }
    if (!sessionId) {
      meta = this.sessionMeta(options.prompt, ctrl, tools, cwd);
      let session: any;
      try {
        session = await this.conn.newSession({
          cwd,
          mcpServers: [serverConfig],
          _meta: meta,
        });
      } catch (e) {
        host.stop(); // its listener would stay open forever
        throw e;
      }
      sessionId = session.sessionId;
      defaultEffort = ownEffort(session, meta);
      agentModel = configOption(session, "model");
      dbg(`model=${session.models?.currentModelId ?? "?"} (requested: ${ctrl.model ?? "default"}, mode: ${ctrl.mode ?? "default"}, effort: ${ctrl.effort ?? "default"}) — tools(${tools.length})`);
    }

    if (!sessionId) { host.stop(); throw new Error("failed to create or resume an ACP session"); }
    // Restarted (or the agent died) while this session was being opened: it belongs to the old
    // process, and the turn fails like the others did.
    if (epoch !== this.epoch) {
      host.stop();
      throw this.connectionEnd ?? agentGoneError("connection replaced");
    }
    // The ACP sessionId IS the Claude Code session id: surfacing it lets the user
    // pick the conversation back up natively.
    note(`session ${sessionId}${replayFull ? "" : " (resumed)"} — resumable with: claude --resume ${sessionId}`);

    t = newState({
      key,
      host,
      idPrefix,
      sessionId,
      cwd,
      convKey,
      toolsKey,
      systemKey,
      cfgKey,
      meta,
      ocSession,
      ocAgent: po.ocAgent ? String(po.ocAgent) : undefined,
      hasQuestion: typeof po.hasQuestion === "boolean" ? po.hasQuestion : undefined,
      rulesScope: typeof po.ocRulesScope === "string" ? po.ocRulesScope : undefined,
      isChild: isChildCall(options),
      defaultEffort,
      agentModel,
      resumed: !replayFull,
      sysHash: seedSysHash,
      // Resume path: carry the persisted snapshot over so the registry keeps a
      // value even if the resumed session never completes another turn.
      lastUsage: replayFull ? undefined : po.resumeLastUsage,
      // Full replay covers the whole history; a bare resume only covers up to what
      // the registry last recorded — the rest still needs sending below.
      sentKeys: replayFull ? [] : keys.slice(0, resumeLen),
      sentAnchors: replayFull ? [] : anchorsOf(hist.slice(0, resumeLen)).map((a) => a.key),
      controller,
      ownPrefixes: [idPrefix, ...(replayFull ? [] : resumePrefixes)],
      checkpoints: carriedCps,
    });
    ref.t = t;
    t.reopen = this.reopener(t, ctrl, tools, options.prompt, cfgKey);
    host.onToolCall((c) => this.onToolCall(t!, c));
    host.onToolCancelled((id) => this.onToolCancelled(t!, id));
    this.sessions.set(key, t);
    this.byAcpSession.set(sessionId, t);
    this.evictIdleSessions();
    this.startSweeper();
    t.ocModel = this.callModel.get(options) ?? this.modelId;
    await this.applySessionConfig(t, ctrl, { justOpened: true });
    // The state of the agent before the tail goes out: where a later revert can rewind to.
    if (!replayFull && ctrl.smartRevert !== false) this.recordCheckpoint(t, hist, resumeLen);
    // Resume: the registry may lag behind (process died mid-turn), and the agent's own
    // last answer follows the recorded point — the resumed session already has it.
    const tail = replayFull ? hist : this.dropOwnLead(t, hist.slice(resumeLen));
    if (DEBUG && !replayFull) dbg(`resume — catch-up ${tail.length} msg(s)`);
    const ctxBlocks = this.contextBlocks(t, options.prompt, ctrl);
    // After the context blocks: the stored `sysHash` says what the transcript now holds.
    this.persistLink(t, hist.length, anchorsOf(hist).map((a) => a.key), sentEnd(hist));
    const lateBlocks = this.waitingBlocks(t, hist, late);
    const news = this.blocksFor(tail, t, replayFull ? "replay" : "tail");
    const promptBlocks = [
      ...ctxBlocks,
      ...this.carriedReasoning(t),
      ...lateBlocks,
      ...(news.length ? news : lateBlocks.length ? [GO_ON] : this.againBlocks(hist)),
      ...this.cwdNote(t, po),
    ];
    // Split replay: a replayed history is ONE transcript entry, so a later revert to the
    // prompt that came with it had nowhere to fork and replayed everything again (and again).
    // The history goes first as a hidden, context-only turn; the prompt follows as a normal
    // turn, with a checkpoint right before it.
    const split = replayFull ? this.replaySplit(hist, ctrl, promptBlocks) : -1;
    if (split > 0) {
      const histBlocks = [...ctxBlocks, ...this.replayBlocks(hist.slice(0, split), t, true)];
      this.decide(options, {
        decision: "new", session: sessionId, keys: keys.length, tail: tail.length,
        chars: blocksChars(promptBlocks), split, primeChars: blocksChars(histBlocks),
      });
      this.markKnown(t, hist);
      if (this.cancelledBeforePrompt(ref, t)) return;
      if (await this.primeReplay(t, histBlocks)) {
        this.recordCheckpoint(t, hist, split);
        this.persistLink(t, hist.length, anchorsOf(hist).map((a) => a.key));
        if (this.cancelledBeforePrompt(ref, t)) return;
        this.sendPrompt(t, [...this.blocksFor(hist.slice(split), t, "tail"), ...this.cwdNote(t, po)]);
        return;
      }
      if (t.aborted || this.cancelledBeforePrompt(ref, t)) return;
      note(`session ${sessionId}: context-only replay turn failed — sending the whole replay at once`);
      this.sendPrompt(t, promptBlocks);
      return;
    }
    this.decide(options, {
      decision: replayFull ? "new" : "resume", session: sessionId, keys: keys.length,
      tail: tail.length, ...(late.length ? { late } : {}), chars: blocksChars(promptBlocks),
    });
    this.markKnown(t, hist);
    if (this.cancelledBeforePrompt(ref, t)) return;
    this.sendPrompt(t, promptBlocks);
  }

  /** A request that carries the conversation's id but is no step of it: a side question (`/btw`, any
   *  `session.generate`), a compaction its live session can't take, a title. It is answered in a
   *  session of its own, closed as soon as it has answered: a fork of the conversation's (whole
   *  context, warm cache, whatever the original is doing) that gets only what the agent hasn't seen,
   *  or, with nothing to fork, a new one that gets the request's history. The conversation — its
   *  session, its running turn, its registry entry — is only read, so this needs no lock. */
  private async startSide(controller: StreamController, options: LanguageModelV3CallOptions, ref: TurnRef) {
    await this.ensureConnected();
    const epoch = this.epoch;
    const po = this.providerOptions(options);
    const ctrl = this.effectiveCtrl(options);
    const tools = this.convertTools(options.tools);
    const hist = historyOf(options.prompt);
    const convKey = hashText(firstUserText(options.prompt));
    const conv: string = po.ocSession ?? convKey;
    const live = this.sessions.get(conv);
    if (live && po.requestKind === "compaction") live.uncompacted = true;
    // Without the conversation's tools a request is complete in itself: a title, or a compaction
    // OpenCode already reduced to text.
    const source = po.requestKind === "generate" || tools.length ? this.sideSource(live, po, hist, convKey) : undefined;
    const asked = { model: ctrl.model, effort: ctrl.effort };
    let own = source && po.requestKind === "compaction" ? this.cachedRun(conv, live, source, ctrl) : undefined;
    if (own) Object.assign(ctrl, own);
    const idPrefix = `acp_${randomBytes(5).toString("hex")}_`;
    const host = new McpHost("host", idPrefix);
    let session: any;
    let meta: any;
    let cwd = source?.cwd ?? this.sessionCwd(po);
    let forked = false;
    try {
      await host.start();
      if (source) {
        // The live session's own tools and prompt, not this request's: they open the cached prefix.
        host.setTools(live ? [...live.host.toolList] : tools);
        meta = this.sessionMeta(options.prompt, ctrl, tools, cwd);
        if (live?.meta) {
          const { model, effort } = meta.claudeCode.options;
          meta = { ...live.meta, claudeCode: { ...live.meta.claudeCode, options: { ...live.meta.claudeCode.options, model, effort } } };
        }
        try {
          session = await this.forkSessionAt(source.id, cwd, [host.getServerConfig()], meta);
          forked = !!session?.sessionId;
        } catch (e) {
          dbg(`fork of ${source.id} for a side call failed (${errorText(e)}) — new session`);
        }
      }
      if (!forked) {
        if (own) { Object.assign(ctrl, asked); own = undefined; } // no copy, no cache to read
        cwd = this.sessionCwd(po);
        host.setTools(tools);
        meta = this.sessionMeta(options.prompt, ctrl, tools, cwd);
        session = await this.conn.newSession({ cwd, mcpServers: [host.getServerConfig()], _meta: meta });
      }
      if (!session?.sessionId) throw new Error("failed to create an ACP session");
      if (epoch !== this.epoch) throw this.connectionEnd ?? agentGoneError("connection replaced");
    } catch (e) {
      host.stop();
      throw e;
    }
    const t = newState({
      key: `${conv}:side:${idPrefix}`,
      host,
      idPrefix,
      sessionId: session.sessionId,
      cwd,
      convKey,
      toolsKey: host.toolList.map((x) => x.name).sort().join(","),
      oneShot: true,
      sideOf: conv,
      // Its process was started on them: nothing left to apply, and the window it reports is not the asked model's.
      ...(own ? { appliedModel: own.model, appliedEffort: own.effort, effortModel: own.model, ocModel: live?.ocModel }
        : { ocModel: this.callModel.get(options) ?? this.modelId }),
      meta,
      agentModel: configOption(session, "model"),
      controller,
      ownPrefixes: [idPrefix, ...(forked ? source!.prefixes : [])],
      ownTexts: new Set(forked ? live?.ownTexts : []),
      sentTransient: new Set(forked ? live?.sentTransient : []),
      org: live?.org,
    });
    ref.t = t;
    host.onToolCall((c) => this.onToolCall(t, c));
    this.sessions.set(t.key, t);
    this.byAcpSession.set(t.sessionId, t);
    try {
      if (this.cancelledBeforePrompt(ref, t)) return;
      // In `default` mode whatever would change something asks first, and is refused.
      await this.applySessionConfig(t, { ...ctrl, mode: "default" });
      const blocks = forked
        ? [
          ...(po.requestKind === "compaction" ? this.carriedReasoning(t) : []), // its summary is what remains
          ...this.waitingBlocks(t, hist, source!.waiting), ...this.unseenBlocks(t, hist, source!.from),
        ]
        : [...this.contextBlocks(t, options.prompt, ctrl), ...this.blocksFor(hist, t, "replay")];
      this.decide(options, {
        decision: "side", request: po.requestKind ?? "no tools", session: t.sessionId,
        ...(forked ? { fork: source!.id, from: source!.from } : {}), ...(own ? { model: own.model, effort: own.effort, asked: asked.model } : {}),
        keys: hist.length, chars: blocksChars(blocks),
      });
      if (this.cancelledBeforePrompt(ref, t)) return;
      this.sendPrompt(t, blocks);
    } catch (e) {
      this.endTurn(t);
      throw e;
    }
  }

  /** The model and effort the conversation ran on last, while the cache it wrote is alive: a copy of it that runs on the
   *  same reads that cache, and any other model or effort writes the whole conversation again (see `compactionModel`).
   *  The transcript's model, not the name the session asks for: `opus` can mean a newer one by now. */
  private cachedRun(
    conv: string, live: TurnState | undefined, source: { id: string; cwd: string }, ctrl: ClaudeCodeControl,
  ): { model: string; effort?: string } | undefined {
    if (ctrl.compactionModel === "requested" || this.outOfUsage.has(conv)) return undefined;
    const last = lastRequest(transcriptPath(this.claudeConfigDir(), source.cwd, source.id));
    if (!last || Date.now() - last.at > last.cacheMs - CACHE_MARGIN_MS) return undefined;
    return { model: last.model, effort: live ? live.appliedEffort : last.effort };
  }

  /** What a side call can fork: the live session, else the registered one. `from`: where what it
   *  hasn't seen starts in `hist`; `waiting`: its calls still to be answered. Undefined when neither
   *  holds this conversation. */
  private sideSource(
    live: TurnState | undefined, po: Record<string, any>, hist: any[], convKey: string,
  ): { id: string; cwd: string; from: number; waiting: string[]; prefixes: string[] } | undefined {
    if (live) {
      let from = knownExtent(live.sentAnchors, hist);
      if (live.inflight && live.genEvents === 0) {
        // Nothing has come back for its prompt yet, which may not be in the transcript the fork
        // copies: those messages go along. If it is its first one, there is nothing to copy.
        if (live.gen <= 1 && !live.resumed) return undefined;
        let sent = hist.length;
        while (sent > 0 && hist[sent - 1].role === "user") sent--;
        from = Math.min(from, sent);
      }
      return from > 0 ? { id: live.sessionId, cwd: live.cwd, from, waiting: [...live.pendingTools], prefixes: live.ownPrefixes } : undefined;
    }
    const held = this.registeredExtent(po, hist);
    if (!po.resumeId || (po.resumeConvKey && po.resumeConvKey !== convKey && !held?.edited)) return undefined;
    const from = held?.len ?? (typeof po.resumeLen === "number" ? po.resumeLen : 0);
    const prefixes: string[] = Array.isArray(po.resumeIdPrefixes) ? po.resumeIdPrefixes.map(String) : [];
    return {
      id: String(po.resumeId),
      cwd: typeof po.resumeCwd === "string" && po.resumeCwd ? po.resumeCwd : this.defaultCwd(),
      from,
      waiting: this.lateCalls(hist, from, prefixes),
      prefixes,
    };
  }

  /** OpenCode cancelled the stream while the turn was being set up (session opening, priming):
   *  the prompt must not go out, or the agent runs a turn nobody reads. */
  private cancelledBeforePrompt(ref: TurnRef, t: TurnState): boolean {
    if (!ref.cancelled) return false;
    dbg(`stream cancelled before the prompt of ${t.sessionId} went out`);
    // Nothing of this turn reached the agent: a native /compact it may be running goes on.
    this.abortTurn(t, "stream cancelled before the prompt", { agent: !t.compacting });
    if (t.oneShot) this.endTurn(t);
    return true;
  }

  /** Where a full replay is split (index of the trailing user messages = the new prompt), or
   *  -1: only when smartRevert is on, the history ends with the user's prompt and what comes
   *  before it is worth a fork point (`splitReplayMinChars`, default 20 000). */
  private replaySplit(hist: any[], ctrl: ClaudeCodeControl, blocks: any[]): number {
    if (ctrl.smartRevert === false || ctrl.splitReplay === false) return -1;
    let cut = hist.length;
    while (cut > 0 && hist[cut - 1].role === "user") cut--;
    if (cut === 0 || cut === hist.length) return -1;
    return blocksChars(blocks) >= (ctrl.splitReplayMinChars ?? SPLIT_REPLAY_MIN_CHARS) ? cut : -1;
  }

  /** Context-only turn (output hidden, tools refused): the replayed history lands in the
   *  agent's session as a turn of its own. False when it didn't end normally in time. */
  private async primeReplay(t: TurnState, blocks: any[]): Promise<boolean> {
    t.hidden = true;
    t.priming = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<"timeout">((r) => { timer = setTimeout(() => r("timeout"), PRIME_TIMEOUT_MS); });
      const prompt = this.conn.prompt({ sessionId: t.sessionId, prompt: blocks });
      // Busy while the context-only turn runs: a turn or a cancel arriving now waits for it
      // (`settle`, the reuse path) instead of sending a second prompt to the same session.
      const tracked: Promise<void> = Promise.resolve(prompt).then(() => {}, () => {});
      t.inflight = tracked;
      void tracked.then(() => { if (t.inflight === tracked) t.inflight = null; });
      const resp: any = await Promise.race([prompt, timeout]);
      if (resp === "timeout") {
        try { await this.conn.cancel({ sessionId: t.sessionId }); } catch { /* ignore */ }
        return false;
      }
      dbg(`context-only replay turn of ${t.sessionId}: ${resp?.stopReason}`);
      return resp?.stopReason === "end_turn";
    } catch (e) {
      dbg(`context-only replay turn of ${t.sessionId} failed (${errorText(e)})`);
      return false;
    } finally {
      if (timer) clearTimeout(timer);
      t.hidden = false;
      t.priming = false;
    }
  }

  /** Directory Claude Code keeps its projects (and transcripts) in. */
  private claudeConfigDir(): string {
    return claudeConfigDirOf(this.config.claudeCode ?? {}, this.config.env);
  }

  /** The Claude account signed in now, unless it is the one `t` was last sent something under. */
  private newAccount(t: TurnState): string | undefined {
    const ctrl = this.config.claudeCode ?? {};
    const org = (ctrl.carryReasoning ?? true) ? signedInOrg(claudeStateFileOf(ctrl, this.config.env)) : undefined;
    return org === t.org ? undefined : org;
  }

  /** After a change of Claude account: the summaries of what Claude thought in this session under the other one, which it
   *  can't read from now on (see account.ts). Once per change. */
  private carriedReasoning(t: TurnState): any[] {
    const org = this.newAccount(t);
    if (!org) return [];
    const summaries = unreadableReasoning(transcriptPath(this.claudeConfigDir(), t.cwd, t.sessionId), org, t.org !== undefined);
    t.org = org;
    t.carried = summaries.length > 0;
    if (!t.carried) return [];
    const max = this.config.claudeCode?.carryReasoning ?? true;
    const text = reasoningNote(summaries, max === true ? CARRY_REASONING_CHARS : Number(max));
    note(`session ${t.sessionId}: the Claude account changed — handing over the summaries of its reasoning (${text.length} chars)`);
    return [{ type: "text", text }];
  }

  /** `session/fork`. Without `at`: the whole session of `sessionId`. With a checkpoint: the
   *  session the checkpoint was taken in (`at.sid`), cut right before the turn that followed it.
   *  Throws when the point can't be located (the caller falls back to a new session). */
  private async forkSessionAt(sessionId: string, cwd: string, mcpServers: any[], meta: any, at?: Checkpoint): Promise<any> {
    const params: any = { sessionId: at?.sid ?? sessionId, cwd, mcpServers, _meta: meta };
    if (at) {
      if (this.forkByCursor) {
        const user = userAfter(transcriptPath(this.claudeConfigDir(), cwd, at.sid), at.uuid);
        if (!user) throw new Error(`no prompt after transcript entry ${at.uuid} of ${at.sid}`);
        params.cursorId = `before:${user}`;
      } else {
        // On a copy: the session keeps `meta` for later forks, which are not cut here.
        params._meta = { ...meta, claudeCode: { ...meta.claudeCode, options: { ...meta.claudeCode?.options, resumeSessionAt: at.uuid } } };
      }
    }
    return this.conn.unstable_forkSession(params);
  }

  /** Swap `t` onto a fork of its ACP session created with the current profile. The
   *  fork carries the whole transcript, so what `t` knows (sentKeys, own output) still
   *  holds; it gets its own MCP host. The old session is closed. */
  private async forkInPlace(
    t: TurnState, ctrl: ClaudeCodeControl, tools: McpToolDef[],
    prompt: LanguageModelV3CallOptions["prompt"], cfgKey: string, extra?: Record<string, unknown>,
    why = "agent profile changed", at?: Checkpoint,
  ): Promise<boolean> {
    if (t.inflight || t.pendingTools.size || t.pendingPermissions.size) {
      this.abortTurn(t, why);
      await this.settle(t);
    }
    const idPrefix = `acp_${randomBytes(5).toString("hex")}_`;
    const host = new McpHost("host", idPrefix);
    try {
      await host.start();
      host.setTools(tools);
      const meta = this.sessionMeta(prompt, ctrl, tools, t.cwd, extra);
      const res = await this.forkSessionAt(t.sessionId, t.cwd, [host.getServerConfig()], meta, at);
      if (!res?.sessionId) throw new Error("fork returned no sessionId");
      const old = { id: t.sessionId, host: t.host };
      this.byAcpSession.delete(old.id);
      t.sessionId = res.sessionId;
      t.host = host;
      t.idPrefix = idPrefix;
      t.ownPrefixes = [idPrefix, ...t.ownPrefixes].slice(0, 8);
      t.cfgKey = cfgKey;
      t.meta = meta;
      t.asOpened = true;
      t.appliedMode = undefined; // re-applied on the fork by applySessionConfig
      t.appliedEffort = undefined;
      t.appliedModel = undefined;
      t.agentModel = configOption(res, "model");
      t.resync = false; // a fork is a new agent process: nothing of the old one is queued
      t.org = undefined; // cut at a revert, it can end before the account changed
      host.onToolCall((c) => this.onToolCall(t, c));
      host.onToolCancelled((id) => this.onToolCancelled(t, id));
      this.byAcpSession.set(t.sessionId, t);
      old.host.stop();
      this.closeAcpSession(old.id, old.id === t.retryCopy);
      t.retryCopy = why === RETRY ? t.sessionId : undefined;
      note(`session ${old.id} → fork ${t.sessionId} (${why}, context kept) — resumable with: claude --resume ${t.sessionId}`);
      return true;
    } catch (e) {
      host.stop();
      dbg(`fork of ${t.sessionId} failed (${errorText(e)}) — new session instead`);
      return false;
    }
  }

  /** `reopenInPlace` bound to the latest turn's profile, with its mode/model/effort
   *  re-applied — for a recovery that happens outside `startFresh`. */
  private reopener(
    t: TurnState, ctrl: ClaudeCodeControl, tools: McpToolDef[],
    prompt: LanguageModelV3CallOptions["prompt"], cfgKey: string,
  ): (why: string) => Promise<boolean> {
    return async (why) => {
      // `ctrl` is the turn's request, made before Claude Code may have switched models in it.
      const running = t.modelSwitch?.to;
      const now = running ? { ...ctrl, model: running } : ctrl;
      if (!(await this.reopenInPlace(t, now, tools, prompt, cfgKey, why))) return false;
      await this.applySessionConfig(t, now, { running, justOpened: true });
      return true;
    };
  }

  /** Re-open `t`'s agent session in a NEW agent process under the same id: close it and
   *  resume it from its transcript. Whatever the old process still had queued is gone, and
   *  unlike a fork no transcript copy is written (a retry loop would write one per try).
   *  Falls back to a fork when the resume fails. */
  private async reopenInPlace(
    t: TurnState, ctrl: ClaudeCodeControl, tools: McpToolDef[],
    prompt: LanguageModelV3CallOptions["prompt"], cfgKey: string, why: string,
  ): Promise<boolean> {
    if (t.inflight || t.pendingTools.size || t.pendingPermissions.size) {
      this.abortTurn(t, why);
      await this.settle(t);
    }
    const idPrefix = `acp_${randomBytes(5).toString("hex")}_`;
    const host = new McpHost("host", idPrefix);
    try {
      await host.start();
      host.setTools(tools);
      // Awaited: resuming an id the agent still holds would hand back the same process.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.resolve(this.conn.extMethod?.("session/close", { sessionId: t.sessionId })).catch(() => { /* older agent */ }),
        new Promise<void>((r) => { timer = setTimeout(r, SETTLE_MS); }),
      ]);
      clearTimeout(timer);
      const meta = this.sessionMeta(prompt, ctrl, tools, t.cwd);
      const res = await this.conn.unstable_resumeSession({
        sessionId: t.sessionId,
        cwd: t.cwd,
        mcpServers: [host.getServerConfig()],
        _meta: meta,
      });
      const oldHost = t.host;
      t.host = host;
      t.idPrefix = idPrefix;
      t.ownPrefixes = [idPrefix, ...t.ownPrefixes].slice(0, 8);
      t.cfgKey = cfgKey;
      t.meta = meta;
      t.asOpened = true;
      t.appliedMode = undefined; // re-applied on the new process by applySessionConfig
      t.appliedEffort = undefined;
      t.appliedModel = undefined;
      t.agentModel = configOption(res, "model");
      t.defaultEffort = ownEffort(res, meta) ?? t.defaultEffort;
      t.resync = false;
      host.onToolCall((c) => this.onToolCall(t, c));
      host.onToolCancelled((id) => this.onToolCancelled(t, id));
      oldHost.stop();
      note(`session ${t.sessionId} re-opened in a new agent process (${why}, context kept)`);
      return true;
    } catch (e) {
      host.stop();
      dbg(`re-open of ${t.sessionId} failed (${errorText(e)}) — forking instead`);
      return this.forkInPlace(t, ctrl, tools, prompt, cfgKey, undefined, why);
    }
  }

  /** OpenCode sends again the request that failed, with nothing new in it: where the message it failed on starts in `hist`
   *  (0: it is all there is). Undefined when there is something new, or Claude had gone on with its tools since: then it
   *  has to go on from there (see `againBlocks`). */
  private askedAgain(t: TurnState, hist: any[], keys: string[], ctrl: ClaudeCodeControl): number | undefined {
    const { kind, fromIndex } = this.classify(t, hist, keys, ctrl);
    if (kind !== "append" || fromIndex < hist.length) return undefined;
    let at = hist.length;
    while (at > 0 && hist[at - 1].role === "user") at--;
    // A cut by entry would leave out the results right before the message (see `forkSessionAt`).
    return at === hist.length || (hist[at - 1]?.role === "tool" && !this.forkByCursor) ? undefined : at;
  }

  /** `t` was cut at `cp`: it has what came before, and `hist` goes on from there. `factual`: see `forgetSystem`. */
  private rewindTo(t: TurnState, hist: any[], cp: Checkpoint, factual = true): { kind: HistoryKind; fromIndex: number; edited?: boolean } {
    this.forgetSystem(t, factual);
    this.markKnown(t, hist.slice(0, cp.at));
    t.checkpoints = t.checkpoints.filter((c) => c.at < cp.at);
    return { kind: "append", fromIndex: cp.at };
  }

  /** Remember where this turn starts (index of its first user message) and Claude's
   *  last transcript entry before it. */
  private recordCheckpoint(t: TurnState, hist: any[], from: number) {
    let at = from;
    while (at < hist.length && hist[at].role !== "user") at++;
    if (at >= hist.length || t.checkpoints.some((c) => c.at === at)) return;
    const uuid = lastAssistantUuid(transcriptPath(this.claudeConfigDir(), t.cwd, t.sessionId));
    if (uuid) t.checkpoints.push({ at, uuid, sid: t.sessionId, h: prefixHash(hist, at) });
  }

  /** Keep the registry in step: where the agent session is up to (length + proof) and its
   *  rewind points, so a new process can resume it — or fork it at a revert. */
  private persistLink(t: TurnState, len: number, anchorKeys: readonly string[], end = t.sentEnd) {
    // Linking a side call's session would replace the conversation's own link, checkpoints and all.
    if (!t.ocSession || t.oneShot) return;
    setLink(t.ocSession, t.sessionId, len, t.convKey, t.ownPrefixes, t.cwd, {
      sentHash: anchorsHash(anchorKeys),
      sentEnd: end,
      checkpoints: t.checkpoints.slice(-48),
      sysHash: t.sysHash,
    });
  }

  /** Free the agent-side session (its Claude Code process and MCP servers). The client
   *  SDK has no method for it; the agent implements `session/close`. `forGood`: with its
   *  transcript, for a session nobody will resume — a fork is a full copy of the conversation's,
   *  and one per side call would fill the disk and `claude --resume`. */
  private closeAcpSession(sessionId: string, forGood = false, conn = this.connection): Promise<void> {
    const method = forGood && this.sessionDelete ? "session/delete" : "session/close";
    try {
      return Promise.resolve(conn?.extMethod?.(method, { sessionId })).then(() => {}, () => { /* older agent */ });
    } catch {
      return Promise.resolve();
    }
  }

  /** Answer OpenCode's compaction request inside the live session (it already holds
   *  the conversation and its cache): only the summary instruction is sent, after any turn
   *  of another model the agent hasn't seen (the summary would lack it). In v2 the
   *  session then compacts itself natively, and goes on with OpenCode's checkpoint.
   *  Returns false when the session is busy (V2 can compact mid tool loop). */
  private async serveCompaction(
    t: TurnState, controller: StreamController, options: LanguageModelV3CallOptions, ref: TurnRef, mode: string,
  ): Promise<boolean> {
    if (t.compacting) {
      await this.awaitCompaction(t, controller, ref);
      if (ref.cancelled) return true;
    }
    if (t.inflight || t.pendingTools.size || t.pendingPermissions.size || t.queuedItems.length) return false;
    ref.t = t;
    t.controller = controller;
    t.pending = [];
    t.doneResp = null;
    t.lastActive = Date.now();
    t.summarizing = true;
    t.uncompacted = false; // left by one OpenCode gave up on: the /compact that follows this one decides
    this.decide(options, { decision: "compaction-live", session: t.sessionId, mode });
    t.afterTurn = mode === "v2" ? () => this.nativeCompact(t, true) : null;
    if (this.cancelledBeforePrompt(ref, t)) return true;
    const hist = historyOf(options.prompt);
    this.sendPrompt(t, [...this.carriedReasoning(t), ...this.unseenBlocks(t, hist, knownExtent(t.sentAnchors, hist))]);
    return true;
  }

  /** Claude Code compacts at `autoCompactPct` on its own — except in a fork (it ignores
   *  CLAUDE_AUTOCOMPACT_PCT_OVERRIDE there) and in a few other cases where it waits for the
   *  model's whole window. Every request re-reads the context, so a session left to grow
   *  to ~1M is the most expensive kind. After a turn whose context is past the threshold,
   *  the session is compacted here (hidden `/compact`; the next turn waits for it). */
  private selfCompact(t: TurnState) {
    const ctrl = this.config.claudeCode ?? {};
    const pct = ctrl.autoCompactPct ?? 75;
    const used = t.contextUsed, size = t.contextSize;
    if (!pct || ctrl.selfCompact === false || !used || !size || t.compacting || t.hidden) return;
    if (used < (size * pct) / 100) return;
    // Condensed now, what it thought under another account would be left out: it gets that with the next prompt.
    if (this.newAccount(t)) return;
    // Didn't shrink last time: try again only once it has grown another 10 %.
    if (t.selfCompactedAt && used < t.selfCompactedAt * 1.1) return;
    t.selfCompactedAt = used;
    note(`session ${t.sessionId}: context ${used}/${size} past ${pct}% — compacting it (native /compact)`);
    this.nativeCompact(t);
  }

  /** Native `/compact` of the live session, output hidden. `inStep`: it follows OpenCode's own
   *  compaction (see `uncompacted`). */
  private nativeCompact(t: TurnState, inStep = false) {
    t.hidden = true;
    t.gen++;
    const done = this.conn
      .prompt({ sessionId: t.sessionId, prompt: [{ type: "text", text: "/compact" }] })
      .then(
        (resp: any) => {
          // Cancelled (a turn could not wait any longer): nothing was compacted.
          if (resp?.stopReason === "cancelled") {
            dbg(`native /compact of ${t.sessionId} cancelled`);
            if (inStep) t.uncompacted = true;
            return;
          }
          // The agent's own compaction: the summary replaces what it held of the instructions.
          this.forgetSystem(t);
        },
        (e: any) => {
          note(`native /compact of ${t.sessionId} failed (${errorText(e)}) — the session is re-opened on the next turn`);
          t.resync = true;
          if (inStep) t.uncompacted = true;
        },
      )
      .finally(() => {
        t.hidden = false;
        if (t.compacting === done) t.compacting = null;
      });
    t.compacting = done;
  }

  private async withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => { release = r; });
    const chained = prev.then(() => mine);
    this.locks.set(key, chained);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.locks.get(key) === chained) this.locks.delete(key);
    }
  }

  /** Remember the text of every block we emit: OpenCode stores each block as one part of
   *  the assistant message it sends back next turn, which is how `dropOwnLead` knows the
   *  agent already has it. */
  private trackOwnText(t: TurnState, part: LanguageModelV3StreamPart) {
    switch (part.type) {
      case "text-delta":
      case "reasoning-delta":
        t.textAcc.set(part.id, (t.textAcc.get(part.id) ?? "") + part.delta);
        if (part.type === "text-delta") t.stepText += part.delta;
        break;
      case "finish":
        if (t.stepText.trim()) t.ownTexts.add(ownTextKey(t.stepText));
        t.stepText = "";
        break;
      case "text-end":
      case "reasoning-end": {
        const text = t.textAcc.get(part.id);
        t.textAcc.delete(part.id);
        if (text) t.ownTexts.add(ownTextKey(text));
        if (t.ownTexts.size > MAX_OWN_TEXTS) t.ownTexts.delete(t.ownTexts.values().next().value!);
        break;
      }
    }
  }

  private isOwnId(t: TurnState, id: unknown): boolean {
    const s = String(id ?? "");
    return t.ownPrefixes.some((p) => s.startsWith(p));
  }

  /** Strip the agent's own output from the head of a tail: the assistant/tool messages
   *  before the next user message, as long as they carry only our ids and (when this
   *  process emitted them) only text we emitted. A message that fails the check — another
   *  model's turn — stops the skip, so it still reaches the agent. After a restart there
   *  is no emitted text to compare, and the position alone decides. */
  private dropOwnLead(t: TurnState, tail: any[]): any[] {
    let i = 0;
    for (; i < tail.length; i++) {
      const m = tail[i];
      if (m.role === "user" || m.role === "system" || !Array.isArray(m.content)) break;
      const joined = m.content.filter((p: any) => p?.type === "text").map((p: any) => String(p.text ?? "")).join("");
      const wholeOwn = !!joined.trim() && t.ownTexts.has(ownTextKey(joined));
      const own = m.content.every((p: any) => {
        if (p?.type === "tool-call" || p?.type === "tool-result") return this.isOwnId(t, p.toolCallId);
        if (p?.type === "text" || p?.type === "reasoning") {
          const text = String(p.text ?? "");
          return !text.trim() || t.ownTexts.size === 0 || t.ownTexts.has(ownTextKey(text)) || (p.type === "text" && wholeOwn);
        }
        return true;
      });
      if (!own) break;
    }
    return tail.slice(i);
  }

  /** Everything in `hist` is now known to the agent (both fingerprints). */
  private markKnown(t: TurnState, hist: any[]) {
    t.sentKeys = hist.map((m) => msgKey(m));
    t.sentAnchors = anchorsOf(hist).map((a) => a.key);
    t.sentEnd = sentEnd(hist);
  }

  private historyMode(ctrl: ClaudeCodeControl): "legacy" | "shadow" | "v2" {
    return ctrl.historyMode ?? (process.env.ACP_HISTORY_MODE as ClaudeCodeControl["historyMode"]) ?? "shadow";
  }

  /** Legacy per-message keys or anchors, per `historyMode`. In `shadow` (the default
   *  while the anchor fingerprint proves itself on real sessions) both are computed, the
   *  legacy one decides, and every disagreement is logged for review. */
  private classify(
    t: TurnState, hist: any[], keys: string[], ctrl: ClaudeCodeControl, options?: LanguageModelV3CallOptions,
  ): { kind: HistoryKind; fromIndex: number; edited?: boolean } {
    const mode = this.historyMode(ctrl);
    const legacy = classifyHistory(t.sentKeys, keys);
    if (mode === "legacy") return legacy;
    const anchors = classifyAnchors(t.sentAnchors, anchorsOf(hist));
    // Cut points are comparable only for appends (for a divergence each scheme reports a
    // different landmark), so only a different kind — or a different cut — is evidence.
    const differs = legacy.kind !== anchors.kind || (legacy.kind === "append" && legacy.fromIndex !== anchors.fromIndex);
    if (options && differs) {
      this.decide(options, {
        decision: "shadow-diff", mode, session: t.sessionId,
        legacy: `${legacy.kind}@${legacy.fromIndex}`, anchors: `${anchors.kind}@${anchors.fromIndex}`,
        legacyKey: [t.sentKeys[legacy.fromIndex], keys[legacy.fromIndex]],
      });
    }
    const cls = mode === "v2" ? anchors : legacy;
    if (cls.kind === "append" || anchors.kind === "append") return cls;
    const seen = seenDespiteEdits(t.sentEnd, hist);
    return seen === undefined ? cls : { kind: "append", fromIndex: seen, edited: true };
  }

  /** How many messages of `hist` the registered session holds, by the proof the registry keeps of what it
   *  was sent; undefined: some of it was undone, and resuming the session would bring it back. `edited`:
   *  other plugins changed messages before that point. An entry without a proof is taken at its word. */
  private registeredExtent(po: Record<string, any>, hist: any[]): { len: number; edited: boolean } | undefined {
    const len = typeof po.resumeLen === "number" ? po.resumeLen : 0;
    if (typeof po.resumeSentHash !== "string" || prefixHash(hist, len) === po.resumeSentHash) return { len, edited: false };
    const seen = Array.isArray(po.resumeSentEnd?.users) ? seenDespiteEdits(po.resumeSentEnd, hist) : undefined;
    return seen === undefined ? undefined : { len: seen, edited: true };
  }

  /** Send a prompt as the session's newest generation. Completions of older ones — a
   *  cancelled turn, or the original prompt the agent resolves early when it merges a
   *  queued one — are ignored instead of closing the stream of the current turn. */
  private sendPrompt(t: TurnState, blocks: any[], retry = true) {
    // An empty prompt (nothing new to say) may legitimately run nothing.
    if (!blocks.some((b) => b?.type !== "text" || b.text)) retry = false;
    const gen = ++t.gen;
    t.aborted = false;
    t.sizeThisPrompt = false;
    t.doneResp = null;
    t.doneErr = null;
    t.genEvents = 0;
    const settled = this.conn
      .prompt({ sessionId: t.sessionId, prompt: blocks })
      .then(
        (resp: any) => {
          if (gen !== t.gen) { dbg(`stale prompt completion ignored (gen ${gen} < ${t.gen}, ${resp?.stopReason})`); return; }
          if (retry && this.isStale(t, resp)) return this.recoverStale(t, blocks);
          this.onPromptDone(t, resp);
        },
        (err: any) => {
          if (gen !== t.gen) { dbg(`stale prompt error ignored (gen ${gen} < ${t.gen})`); return; }
          if (retry && t.genEvents === 0 && isInterruptedCycle(err)) return this.recoverStale(t, blocks);
          this.onPromptError(t, err);
        },
      )
      // A failure inside the handlers (finishing, recovering) still ends the stream, and the
      // turn is never left "in flight" for good (the sweeper skips in-flight sessions).
      .catch((err: any) => {
        dbg(`prompt handling failed: ${errorText(err)}`);
        if (gen === t.gen) { try { this.onPromptError(t, err); } catch { /* nothing left to close */ } }
      })
      .finally(() => { if (t.inflight === settled) t.inflight = null; });
    t.inflight = settled;
  }

  /** The agent ended the prompt on a turn-over left queued by an EARLIER turn (see
   *  `resync`): `end_turn` with nothing streamed and a usage of exactly zero — a turn that
   *  ran always bills a request. An agent that reports no usage is never flagged. */
  private isStale(t: TurnState, resp: any): boolean {
    const u = resp?.usage;
    if (resp?.stopReason !== "end_turn" || t.genEvents > 0 || !u || typeof u !== "object") return false;
    return !(u.inputTokens || u.outputTokens || u.cachedReadTokens || u.cachedWriteTokens);
  }

  /** The prompt "finished" (or failed) without running and its real turn now runs unread.
   *  Stop it, re-open the session and send the prompt again on the SAME stream, so OpenCode
   *  only sees a slower answer instead of an empty one or an error. Once per prompt. */
  private async recoverStale(t: TurnState, blocks: any[]) {
    note(`session ${t.sessionId}: the agent ended a turn it never ran (leftover of an earlier turn) — re-opening the session`);
    // Stop the unread run (agent-side cancel, its calls released) but keep the stream.
    const { controller, afterTurn } = t;
    this.abortTurn(t, "turn the agent never ran");
    t.aborted = false;
    t.afterTurn = afterTurn;
    // reopenInPlace checks for a busy turn synchronously, before its first await: hide
    // this one from that check only. Kept in flight otherwise, so a user turn arriving
    // meanwhile waits for the recovery (and cancels it) instead of racing it.
    const inflight = t.inflight;
    t.inflight = null;
    const reopening = t.reopen?.("recovering a turn the agent never ran");
    t.inflight = inflight;
    const ok = (await reopening) ?? false;
    if (this.sessions.get(t.key) !== t || t.aborted) return; // ended, or the user cancelled meanwhile
    t.controller = controller;
    if (ok) this.sendPrompt(t, blocks, false);
    else this.onPromptError(t, new Error("Claude Code: the agent session went out of sync and could not be re-opened. Send the message again."));
  }

  /** Wait (bounded) for a hidden /compact; the timer is cleared and unref'd so a finished
   *  compaction never leaves a long handle keeping the process alive. True when it settled;
   *  a cancel of the waiting stream (`ref`) ends the wait early. */
  private async waitCompacting(p: Promise<unknown>, ms = this.compactWaitMs(), ref?: TurnRef): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    const done = p.then(() => { settled = true; }, () => { settled = true; });
    const cancelled = ref ? new Promise<void>((r) => { ref.onCancel = r; if (ref.cancelled) r(); }) : null;
    await Promise.race([done, new Promise<void>((r) => { timer = setTimeout(r, ms); timer.unref?.(); }), ...(cancelled ? [cancelled] : [])]);
    clearTimeout(timer);
    if (ref) ref.onCancel = undefined;
    return settled;
  }

  private compactWaitMs(): number {
    const ms = this.config.claudeCode?.compactWaitMs;
    return typeof ms === "number" && ms > 0 ? ms : COMPACT_WAIT_MS;
  }

  /** A turn arriving while the session runs its native /compact (after OpenCode's compaction, or
   *  the bridge's own past `autoCompactPct`) waits for it — a large context takes minutes — and
   *  shows that on its stream as a progress line, refreshed while it lasts: a silent wait read as
   *  a hung agent (and the turn got cancelled). Past `compactWaitMs` the compaction is cancelled:
   *  the session's output is hidden while it runs, so a turn sent then had its tool calls hidden
   *  too, and the agent waited forever for tools OpenCode never saw. */
  private async awaitCompaction(t: TurnState, controller: StreamController, ref: TurnRef): Promise<void> {
    const compacting = t.compacting;
    if (!compacting) return;
    const id = `compact${++this.idSeq}`;
    const started = Date.now();
    const show = (part: LanguageModelV3StreamPart) => {
      this.trackOwnText(t, part);
      try { controller.enqueue(part); } catch { /* cancelled */ }
    };
    show({ type: "reasoning-start", id });
    show({ type: "reasoning-delta", id, delta: "Claude Code is compacting this conversation's context (a large session takes a few minutes)…" });
    const progress = setInterval(() => {
      show({ type: "reasoning-delta", id, delta: ` ${Math.round((Date.now() - started) / 1000)}s` });
    }, COMPACT_PROGRESS_MS);
    progress.unref?.();
    let settled = false;
    let stopped = false;
    try {
      settled = await this.waitCompacting(compacting, this.compactWaitMs(), ref);
      if (!settled && !ref.cancelled) {
        stopped = true;
        note(`session ${t.sessionId}: native /compact still running after ${Math.round(this.compactWaitMs() / 1000)}s — cancelled so the turn can go on`);
        try { await this.conn.cancel({ sessionId: t.sessionId }); } catch { /* gone: the turn reports it */ }
        settled = await this.waitCompacting(compacting, 10_000);
        // Whatever the agent does with it now, this turn's output must reach OpenCode.
        t.hidden = false;
        if (t.compacting === compacting) t.compacting = null;
      }
    } finally {
      clearInterval(progress);
      show({ type: "reasoning-delta", id, delta: stopped ? " — taking too long, cancelled; the conversation goes on uncompacted." : settled ? " — done." : "" });
      show({ type: "reasoning-end", id });
    }
  }

  /** Wait (bounded) for the running prompt to settle — e.g. after a cancel. */
  private async settle(t: TurnState, ms = SETTLE_MS) {
    const p = t.inflight;
    if (!p) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([p, new Promise<void>((r) => { timer = setTimeout(r, ms); })]);
    clearTimeout(timer);
  }

  /** Stop the current turn for good: cancel it agent-side, unblock everything it waits
   *  on (deferred tool calls, bridged permissions) and drop what it still produces. */
  private abortTurn(t: TurnState, why: string, opts: { agent?: boolean } = {}) {
    dbg(`abort turn of ${t.sessionId} (${why})`);
    t.aborted = true;
    if (opts.agent !== false) {
      try { this.connection?.cancel?.({ sessionId: t.sessionId }); } catch { /* ignore */ }
    }
    for (const id of t.pendingTools) t.host.rejectToolCall(id, "Tool execution interrupted by the user");
    t.pendingTools.clear();
    this.drainPermissions(t);
    t.controller = null;
    t.textId = null;
    t.reasoningId = null;
    t.textAcc.clear();
    t.pending = [];
    t.doneResp = null;
    t.doneErr = null;
    if (t.stepTimer) { clearTimeout(t.stepTimer); t.stepTimer = null; }
    t.stepItems = [];
    t.queuedItems = [];
    t.nativeCalls.clear();
    t.afterTurn = null; // it belonged to that turn (the native /compact after a compaction)
    if (t.carried) t.org = ""; // did Claude Code still take the summaries in? Its transcript says
  }

  /** The user's turn takes over a session that is still answering another call, whose stream ends
   *  here with an error (a cut answer would pass for a whole one). OpenCode retries a compaction's,
   *  not a turn's: sent again, it would take the session back from the newer one. */
  private supersede(t: TurnState) {
    const controller = t.controller;
    const why = "Claude Code: the conversation's next turn arrived before this request was answered.";
    const error = t.summarizing ? new Error(why) : finalError(409, why);
    this.abortTurn(t, "superseded by a new user turn");
    try {
      controller?.enqueue({ type: "error", error });
      controller?.close();
    } catch { /* already closed */ }
  }

  /** The prompt completed while no stream was attached: close the current one with it. */
  private finishFromDone(t: TurnState) {
    const resp = t.doneResp;
    t.doneResp = null;
    this.onPromptDone(t, resp);
  }

  private flushPending(t: TurnState) {
    if (!t.controller || t.pending.length === 0) return;
    const parts = t.pending;
    t.pending = [];
    dbg(`flushing ${parts.length} buffered chunk(s) into the continuation stream`);
    for (const p of parts) {
      try { t.controller.enqueue(p); } catch { /* ignore */ }
    }
  }

  private onPromptDone(t: TurnState, resp: { stopReason?: string; usage?: any }) {
    // After a completed turn the agent's latest `usage_update.size` is the window Claude Code
    // really used (`result.modelUsage[].contextWindow`): the plugin announces it to OpenCode.
    // Only a size the agent sent for THIS prompt (its last one follows the turn's result, with the
    // window Claude Code really used): a seed from the session's opening may be a placeholder.
    if (!t.aborted && resp && resp.stopReason !== "cancelled" && t.sizeThisPrompt && t.contextSize) {
      // Of the model that ran: Claude Code may have left the requested one (see `onAgentModel`).
      const ran = t.modelSwitch?.to ?? t.ocModel;
      if (ran) reportContextWindow(ran, t.contextSize);
    }
    if (!t.controller) {
      // Finished while detached. After an abort that's just the cancellation landing;
      // otherwise keep it, so the next stream of this turn can still be finished.
      if (!t.aborted && resp?.stopReason !== "cancelled") t.doneResp = resp;
      return;
    }
    if (t.stepItems.length) { this.closeStep(t); t.doneResp = resp; return; }
    this.closeBlocks(t);
    this.flushPending(t);
    const turn = resp?.usage; // sum over the turn's requests (see usageNow)
    if (!t.oneShot) this.outOfUsage.delete(t.key);
    t.retryCopy = undefined;
    if (turn) {
      t.lastUsage = turn;
      if (t.ocSession && !t.oneShot) updateUsage(t.ocSession, turn); // survive process restarts
    }
    if (DEBUG && turn) dbg(`usage(turn): in=${turn.inputTokens} out=${turn.outputTokens} cacheR=${turn.cachedReadTokens} cacheW=${turn.cachedWriteTokens}`);
    const finish: LanguageModelV3StreamPart = {
      type: "finish",
      usage: this.usageNow(t, turn),
      finishReason: { unified: resp?.stopReason === "max_tokens" ? "length" : "stop", raw: resp?.stopReason },
    };
    this.trackOwnText(t, finish);
    try {
      t.controller.enqueue(finish);
      t.controller.close();
    } catch { /* ignore */ }
    t.controller = null; // keep the session for the next turn (delta)
    t.lastActive = Date.now();
    const after = t.afterTurn;
    t.afterTurn = null;
    after?.();
    if (t.oneShot) queueMicrotask(() => this.endTurn(t));
    else if (!after) this.selfCompact(t);
  }

  private onPromptError(t: TurnState, err: unknown) {
    // The agent dropped the session (its Claude Code process died): talking to it again
    // would fail every turn. Forget it here; the next turn resumes the transcript.
    if (t.oneShot) queueMicrotask(() => this.endTurn(t));
    else if (/process exited unexpectedly|session not found/i.test(errorText(err))) {
      note(`session ${t.sessionId} lost agent-side — the next turn resumes it`);
      queueMicrotask(() => this.endTurn(t));
    } else {
      t.resync = true;
    }
    t.afterTurn = null; // a compaction that failed: OpenCode compacted nothing
    if (limitError(err)) this.outOfUsage.add(t.sideOf ?? t.key);
    dbg(`prompt error: ${errorText(err)}`);
    // Failed while OpenCode runs a step (the stream is closed between a tool-call and its
    // continuation): kept for the continuation, which would otherwise wait forever.
    if (!t.controller) { if (!t.aborted) t.doneErr = err; return; }
    // The agent's turn is over: calls still batched for this step would never be answered.
    if (t.stepTimer) { clearTimeout(t.stepTimer); t.stepTimer = null; }
    for (const it of [...t.stepItems, ...t.queuedItems]) {
      if (t.pendingTools.delete(it.id)) t.host.rejectToolCall(it.id, "The turn failed");
    }
    t.stepItems = [];
    t.queuedItems = [];
    this.drainPermissions(t);
    try {
      t.controller.enqueue({ type: "error", error: streamError(err) });
      t.controller.close();
    } catch { /* ignore */ }
    t.controller = null;
  }

  /** The prompt failed while no stream was attached: fail the current one with it. */
  private failFromDone(t: TurnState) {
    const err = t.doneErr;
    t.doneErr = null;
    this.flushPending(t);
    this.onPromptError(t, err);
  }

  /** Fired by the MCP host when the agent calls an OpenCode tool. The call is NOT
   *  resolved here: it waits for OpenCode to run the tool and send the continuation. */
  private onToolCall(t: TurnState, call: { toolCallId: string; name: string; args: Record<string, unknown> }) {
    if (t.aborted) { t.host.rejectToolCall(call.toolCallId, "Turn aborted"); return; }
    if (t.priming) { t.host.rejectToolCall(call.toolCallId, "Context-only turn: no tools now. Reply with exactly: OK"); return; }
    // OpenCode runs no tool for a side call: it only reads the text.
    if (t.oneShot) { t.host.rejectToolCall(call.toolCallId, "No tools can run for this request. Answer it in text, from what you already know."); return; }
    dbg(`agent → tool-call ${call.name} (${call.toolCallId}) → emit to OpenCode`);
    t.pendingTools.add(call.toolCallId);
    // `call.args` puede traer refs circulares/BigInt → JSON.stringify lanzaría y
    // tumbaría el turno: degradar a marcador en vez de crashear.
    let inputJson: string;
    try {
      inputJson = JSON.stringify(call.args ?? {});
    } catch (e) {
      dbg(`tool-call ${call.name}: args no serializables (${errorText(e)}) — input="<serialization error>"`);
      inputJson = '"<serialization error>"';
    }
    this.addStepItem(t, { id: call.toolCallId, toolName: call.name, input: inputJson, parallel: this.parallelTools().includes(call.name) });
  }

  /** The agent cancelled a call: if OpenCode hasn't been given it yet, it never will be.
   *  (An already emitted one stays pending so its continuation is still recognised.) */
  private onToolCancelled(t: TurnState, toolCallId: string) {
    const queued = (items: StepItem[]) => items.filter((it) => it.id !== toolCallId);
    const before = t.queuedItems.length + t.stepItems.length;
    t.queuedItems = queued(t.queuedItems);
    t.stepItems = queued(t.stepItems);
    if (t.queuedItems.length + t.stepItems.length < before) t.pendingTools.delete(toolCallId);
    dbg(`agent cancelled tool-call ${toolCallId}`);
  }

  private parallelTools(): string[] {
    return this.config.claudeCode?.parallelTools ?? PARALLEL_TOOLS;
  }

  /** Collect a call into the current step. Serial tools close the step at once; a
   *  read-only one waits TOOL_BATCH_MS for the siblings Claude Code issues in parallel,
   *  so OpenCode gets them in ONE step and runs them in parallel too. With no stream
   *  attached the call is queued for the next continuation — never dropped. */
  private addStepItem(t: TurnState, item: StepItem) {
    if (!t.controller) { t.queuedItems.push(item); return; }
    t.stepItems.push(item);
    if (!item.parallel) { this.closeStep(t); return; }
    if (!t.stepTimer) {
      t.stepTimer = setTimeout(() => this.closeStep(t), this.config.claudeCode?.toolBatchMs ?? TOOL_BATCH_MS);
      t.stepTimer.unref?.();
    }
  }

  /** Usage for a `finish`: the CURRENT context size (OpenCode reads input + cache +
   *  output of the last step as the prompt size when deciding to compact), split into
   *  cache read/write/no-cache with the ratios of the turn's totals. The turn totals
   *  themselves are a sum over all its requests — reporting them inflated the context
   *  N-fold and triggered compactions early. */
  private usageNow(t: TurnState, turn?: any): LanguageModelV3Usage {
    const used = t.contextUsed;
    if (used === undefined) return turn ? mapUsage(turn) : emptyUsage(); // agent without usage_update
    if (used === 0) {
      t.lastReportedInput = undefined;
      // just compacted: tiny but non-zero, so OpenCode keeps this step as its anchor
      return { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 0, text: 0 } } as LanguageModelV3Usage;
    }
    const ratios = turn ?? t.lastUsage ?? {};
    const out = Math.min(turn?.outputTokens ?? 0, used);
    const input = used - out;
    const nc = ratios.inputTokens ?? 0, cr = ratios.cachedReadTokens ?? 0, cw = ratios.cachedWriteTokens ?? 0;
    const all = nc + cr + cw;
    const prev = t.lastReportedInput;
    t.lastReportedInput = input;
    if (!all) {
      // No cache ratios yet: a fresh (child/lane) session mid-turn, or an agent reporting
      // zeros. Never bill the whole context as uncached. What the session already sent on
      // its previous request is the cached prefix of this one (provider prefix cache);
      // only the growth is new input. With no earlier request (or the context shrank,
      // e.g. an agent-side compaction) the split is unknown: report the total alone.
      if (prev !== undefined && prev > 0 && prev <= input) {
        return {
          inputTokens: { total: input, noCache: input - prev, cacheRead: prev, cacheWrite: 0 },
          outputTokens: { total: out, text: out },
        } as LanguageModelV3Usage;
      }
      return {
        inputTokens: { total: input, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
        outputTokens: { total: out, text: out },
      } as LanguageModelV3Usage;
    }
    const cacheRead = Math.round((input * cr) / all);
    const cacheWrite = Math.round((input * cw) / all);
    return {
      inputTokens: { total: input, noCache: Math.max(0, input - cacheRead - cacheWrite), cacheRead, cacheWrite },
      outputTokens: { total: out, text: out },
    } as LanguageModelV3Usage;
  }

  /** Emit the collected calls and end the stream with ONE `tool-calls` finish (OpenCode
   *  rejects a second finish in a step). */
  private closeStep(t: TurnState) {
    if (t.stepTimer) { clearTimeout(t.stepTimer); t.stepTimer = null; }
    const items = t.stepItems;
    t.stepItems = [];
    if (!items.length) return;
    if (!t.controller) { t.queuedItems.push(...items); return; }
    this.closeBlocks(t);
    for (const it of items) {
      if (it.preface) {
        const id = `plan${++this.idSeq}`;
        this.emit(t, { type: "text-start", id });
        this.emit(t, { type: "text-delta", id, delta: it.preface });
        this.emit(t, { type: "text-end", id });
      }
      this.emit(t, { type: "tool-input-start", id: it.id, toolName: it.toolName });
      this.emit(t, { type: "tool-input-delta", id: it.id, delta: it.input });
      this.emit(t, { type: "tool-input-end", id: it.id });
      this.emit(t, { type: "tool-call", toolCallId: it.id, toolName: it.toolName, input: it.input });
    }
    this.emit(t, { type: "finish", usage: this.usageNow(t), finishReason: { unified: "tool-calls", raw: "tool_use" } });
    try { t.controller?.close(); } catch { /* ignore */ }
    t.controller = null; // DO NOT resolve yet — wait for the continuation doStream
  }

  // ---- permission bridge -----------------------------------------------------

  /** Map approve/reject to one of the options the agent offered (by kind/optionId). */
  private permOutcome(params: any, approved: boolean): { outcome: any } {
    const opts: any[] = params?.options ?? [];
    if (!opts.length) return { outcome: { outcome: "cancelled" } };
    if (!approved) {
      const rej = opts.find((o) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId === "reject");
      return rej ? { outcome: { outcome: "selected", optionId: rej.optionId } } : { outcome: { outcome: "cancelled" } };
    }
    // Approving an ExitPlanMode must NOT silently hand out bypass/auto/clear-context: the agent
    // lists those first. Approving a plan means "go ahead, still asking me about edits".
    if (params?.toolCall?.kind === "switch_mode") {
      for (const id of SAFE_PLAN_EXITS) {
        const safe = opts.find((o) => o.optionId === id);
        if (safe) return { outcome: { outcome: "selected", optionId: safe.optionId } };
      }
    }
    // A one-off approval first: an `allow_always` option makes the agent write a rule of its own.
    const opt = opts.find((o) => o.kind === "allow_once")
      ?? opts.find((o) => o.kind === "allow_always" || o.optionId === "allow")
      ?? opts[0];
    return opt ? { outcome: { outcome: "selected", optionId: opt.optionId } } : { outcome: { outcome: "cancelled" } };
  }

  /** Tool name the agent wants permission for. The ACP toolCall carries NO bare
   *  name — `title` is a human label like "Read /path", "Write /path", "Skill" — so
   *  we take the first token. This becomes the permission key, so per-tool rules
   *  (`permission: { Read: … }`) match. The full title travels separately as metadata. */
  private permToolName(toolCall: any, t?: TurnState): string {
    // ExitPlanMode surfaces as a `switch_mode` permission — give it a stable, rule-able
    // name so the prompt reads clearly and `permission: { ExitPlanMode: … }` matches.
    if (toolCall?.kind === "switch_mode") return "ExitPlanMode";
    // The real name: the request's own `_meta` (subagent / MCP calls), else the `tool_call`
    // the agent announced just before asking (claude-agent-acp ≥ 0.112 titles a Bash request
    // with the command itself, so its first token was `git`, not `Bash`).
    const known = toolCall?._meta?.claudeCode?.toolName
      ?? (toolCall?.toolCallId ? t?.nativeCalls.get(String(toolCall.toolCallId))?.toolName : undefined);
    if (typeof known === "string" && known) return known;
    const title = String(toolCall?.title ?? "").trim();
    return title.split(/\s+/)[0] || String(toolCall?.kind ?? "") || "tool";
  }

  /** Extract the markdown plan from an ExitPlanMode (`switch_mode`) tool call: it rides
   *  in `rawInput.plan`, with the tool-call text content as a fallback. */
  private planText(toolCall: any): string {
    const raw = toolCall?.rawInput;
    if (raw && typeof raw === "object" && typeof (raw as any).plan === "string") return (raw as any).plan;
    const content: any[] = Array.isArray(toolCall?.content) ? toolCall.content : [];
    return content
      .map((c) => (c?.type === "content" && c.content?.type === "text" ? c.content.text : typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
  }

  /** ACP requestPermission → the agent's own rules first, then the `question` dialog.
   *  Deferred: returns a Promise the agent awaits until the verdict comes back as
   *  the `question` tool-result (resolved in onStart's continuation branch). */
  private onRequestPermission(params: any): Promise<{ outcome: any }> {
    const t = this.byAcpSession.get(String(params?.sessionId ?? ""));
    // Sin turno vivo (crash/reinicio, turno abortado) — denegar es más seguro que aprobar
    // a ciegas. Con el stream cerrado por un paso de tools, la pregunta se encola.
    // Una llamada lateral (`oneShot`) solo contesta: no actúa ni pregunta.
    if (!t || t.aborted || t.oneShot) return Promise.resolve(this.permOutcome(params, false));
    const toolCall = params?.toolCall;
    const native = this.permToolName(toolCall, t);
    const target = this.bridgeTarget(toolCall);
    const agent = t.ocAgent ?? "default";
    // (1) allow/deny rules answer outright — no dialog, same as a native tool
    // OpenCode would resolve itself.
    const rules = evaluateBridge(agent, native, target.pattern, { shell: toolCall?.kind === "execute", scope: t.rulesScope });
    dbg(`requestPermission(${native} → ${target.pattern}) agent=${agent} rules=${rules}`);
    if (rules === "allow") return Promise.resolve(this.permOutcome(params, true));
    if (rules === "deny") return Promise.resolve(this.permOutcome(params, false));
    // An agent without `question` (OpenCode's `general` subagent denies it) can't show
    // the dialog: the call would just fail. Deny now, with nothing left hanging.
    if (t.hasQuestion === false) {
      dbg(`requestPermission(${native}) → denied: agent ${agent} has no question tool`);
      return Promise.resolve(this.permOutcome(params, false));
    }
    // (2) "ask": raise a `question` dialog and wait for its tool-result.
    // Own prefix: unique across processes (a bare counter restarts at 0 and collided
    // with old `perm_N` answers still in the history) and recognised as own traffic.
    const callId = `${t.idPrefix}perm_${++this.idSeq}`;
    dbg(`requestPermission(${native}) → bridge as question (${callId})`);
    if (toolCall?.kind === "switch_mode") return this.askPlanApproval(t, callId, params);
    const question = `${native}: ${toolCall?.title ?? target.pattern}`;
    return new Promise<{ outcome: any }>((resolve) => {
      t.pendingPermissions.set(callId, (output: any) => {
        const verdict = questionVerdict(output, question);
        if (verdict.approved && verdict.always && target.always) addAlwaysRule(agent, native, target.always);
        resolve(this.permOutcome(params, verdict.approved));
      });
      this.emitPermissionCall(t, callId, question, target);
    });
  }

  /** ExitPlanMode: offer the agent's OWN choices (auto / accept edits / approve each
   *  edit / keep planning) instead of a generic allow/deny that always meant "approve
   *  each edit". A typed answer means "keep planning, and here's why": the plan is
   *  rejected and the text reaches the agent as a message, so it revises the plan. */
  private askPlanApproval(t: TurnState, callId: string, params: any): Promise<{ outcome: any }> {
    const options: any[] = (params?.options ?? []).filter((o: any) => o?.optionId && o?.name);
    const isReject = (o: any) => o.kind === "reject_once" || o.kind === "reject_always" || o.optionId === "reject" || o.optionId === "plan";
    const reject = options.find(isReject);
    const input = JSON.stringify({
      questions: [{
        question: PLAN_QUESTION,
        header: "Plan",
        options: options.map((o) => ({
          label: String(o.name),
          description: isReject(o) ? "Reject and keep refining the plan (or type what to change)" : "Approve the plan and start implementing",
        })),
      }],
    });
    return new Promise<{ outcome: any }>((resolve) => {
      t.pendingPermissions.set(callId, (output: any) => {
        const picked = questionAnswer(output, PLAN_QUESTION);
        const norm = normLabel(picked ?? "");
        const match = norm ? options.find((o) => normLabel(String(o.name)) === norm) : undefined;
        if (match) { resolve({ outcome: { outcome: "selected", optionId: match.optionId } }); return; }
        resolve(reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } });
        // A typed answer is feedback on the plan; no readable answer (dismissed, error) is a plain "no".
        const feedback = String(picked ?? "").trim();
        if (feedback && norm !== "unanswered" && !t.aborted) this.sendPrompt(t, [{ type: "text", text: `Feedback on the proposed plan — keep planning and revise it:\n${feedback}` }]);
      });
      this.addStepItem(t, { id: callId, toolName: "question", input, preface: this.planText(params?.toolCall) || undefined });
    });
  }

  /** Action target of a native request (command / skill / path), plus the glob an
   *  "Always allow" would persist. Shell commands collapse to their first token
   *  (`git status` → `git *`); a request with no real target persists nothing, so
   *  the dialog never offers a broad rule that would auto-approve everything. */
  private bridgeTarget(toolCall: any): { pattern: string; always?: string } {
    const raw: any = toolCall?.rawInput;
    const inp = raw && typeof raw === "object" ? raw : {};
    const text = String(
      (inp.command ?? inp.skill ?? inp.name ?? inp.notebook_path ?? inp.file_path ?? inp.path) ||
      (typeof raw === "string" ? raw : "") ||
      toolCall?.title ||
      "",
    ).trim();
    let always: string | undefined = text || undefined;
    if (toolCall?.kind === "execute" && text) {
      const first = text.split(/\s+/)[0];
      // A chained/redirected command gets no "always" (a glob would approve the whole chain), and
      // a wrapper (`sudo`, `bash -c`, `python`…) only its exact command.
      if (isCompoundCommand(text)) always = undefined;
      else if (text.includes(" ") && !COMMAND_WRAPPERS.has(first)) always = `${first} *`;
    }
    return { pattern: text || "*", always };
  }

  /** Emit a `question` tool-call to OpenCode (same deferred pattern as a real
   *  tool-call): the native tool's request becomes a dialog — Allow once /
   *  Always allow / Deny — and the answer arrives as the tool-result on the next
   *  doStream. The agent itself only ever sees the ACP permission outcome. */
  private emitPermissionCall(
    t: TurnState,
    callId: string,
    question: string,
    target: { pattern: string; always?: string },
  ) {
    const input = JSON.stringify({
      questions: [
        {
          question,
          header: "Permission",
          options: [
            { label: ALLOW_ONCE, description: "Approve this action for this call only" },
            ...(target.always
              ? [{ label: ALWAYS_ALLOW, description: `Approve and stop asking for ${target.always}` }]
              : []),
            { label: DENY, description: "Block this action" },
          ],
        },
      ],
    });
    this.addStepItem(t, { id: callId, toolName: "question", input });
  }

  /** Fired by the ACP client on session/update. */
  private onSessionUpdate(params: any) {
    const t = this.byAcpSession.get(String(params?.sessionId ?? ""));
    if (!t) return;
    const update = params?.update;
    if (TURN_UPDATES.has(update?.sessionUpdate)) t.genEvents++;
    // Mode switch (e.g. ExitPlanMode approved: plan → default). Track it even without a
    // live controller so the bridge stays in sync and won't re-force the agent's
    // configured mode on the next turn (which would undo the plan-exit).
    if (update?.sessionUpdate === "current_mode_update") {
      if (update.currentModeId) {
        const from = t.appliedMode ?? "?";
        t.appliedMode = String(update.currentModeId);
        t.modeChangedByAgent = true;
        dbg(`current_mode_update → ${t.appliedMode}`);
        // Make it visible: the session's mode just changed under the user's feet, and
        // OpenCode still shows whatever agent they picked. The two agents share the
        // same tool profile, so this is informational, not a call to action.
        const id = `mode${++this.idSeq}`;
        this.emit(t, { type: "text-start", id });
        this.emit(t, { type: "text-delta", id, delta: `\n_Session mode: ${from} → ${t.appliedMode}_\n` });
        this.emit(t, { type: "text-end", id });
      }
      return;
    }
    // What an aborted turn still streams (it was cancelled agent-side, but chunks were in flight)
    // belongs to no stream: shown in the next turn it opened blocks that turn never closes.
    if (t.aborted && (update?.sessionUpdate === "agent_message_chunk" || update?.sessionUpdate === "agent_thought_chunk")) return;
    switch (update?.sessionUpdate) {
      case "usage_update":
        if (typeof update.used === "number") {
          // Claude Code's own auto-compaction shows as the occupancy falling by half at once
          // (a /compact of the bridge is handled where it completes, see nativeCompact).
          if (t.contextUsed && update.used < t.contextUsed / 2) {
            dbg(`context ${t.contextUsed} → ${update.used}: compacted by the agent`);
            this.forgetSystem(t);
          }
          t.contextUsed = update.used;
        }
        if (typeof update.size === "number" && update.size > 0) {
          t.contextSize = update.size;
          t.sizeThisPrompt = true;
        }
        break;
      case "agent_message_chunk":
        if (isAccountNotice(update)) {
          // Not part of the answer: OpenCode would store it as Claude's own words.
          this.closeBlocks(t);
          const id = `account${++this.idSeq}`;
          this.emit(t, { type: "reasoning-start", id });
          this.emit(t, { type: "reasoning-delta", id, delta: "The Claude account changed: Claude can't use the reasoning it wrote under the other one"
            + `${t.carried ? ", so it was given its summaries" : ""}. The conversation goes on; this request reads all of it again.` });
          this.emit(t, { type: "reasoning-end", id });
          // It can take the change in a request later than the bridge: what it thought in between is lost to it too.
          t.org = "";
        } else if (update.content?.type === "text") {
          if (!t.textId) { t.textId = `t${++this.idSeq}`; this.emit(t, { type: "text-start", id: t.textId }); }
          this.emit(t, { type: "text-delta", id: t.textId, delta: update.content.text });
        }
        break;
      case "agent_thought_chunk":
        if (update.content?.type === "text") {
          if (!t.reasoningId) { t.reasoningId = `r${++this.idSeq}`; this.emit(t, { type: "reasoning-start", id: t.reasoningId }); }
          this.emit(t, { type: "reasoning-delta", id: t.reasoningId, delta: update.content.text });
        }
        break;
      case "tool_call":
      case "tool_call_update":
        if (!t.aborted) this.onNativeTool(t, update);
        break;
      case "config_option_update":
        this.onAgentModel(t, configOption(update, "model"));
        break;
      default:
        break;
    }
  }

  /** The agent reported its `model` option. When the bridge didn't ask for the change, Claude Code
   *  switched by itself — its safeguards declined a request and it goes on with a fallback model for
   *  the rest of the session — and OpenCode still shows, bills and asks for the old one. The session
   *  stays where Claude Code put it (forcing the old model back would be declined again, turn after
   *  turn) and OpenCode's session is moved to it, unless the user picked something else meanwhile. */
  private onAgentModel(t: TurnState, now: string | undefined) {
    if (!now) return;
    const before = t.agentModel ?? t.appliedModel;
    t.agentModel = now;
    if (t.settingModel || now === before) return;
    // Until OpenCode follows it keeps asking for the model of its first request.
    const from = t.modelSwitch && !t.modelSwitch.followed ? t.modelSwitch.from : t.appliedModel;
    t.appliedModel = now;
    t.asOpened = false;
    // The window reported so far was the previous model's.
    t.contextSize = undefined;
    t.sizeThisPrompt = false;
    note(`session ${t.sessionId}: Claude Code switched models by itself: ${before ?? "?"} → ${now}`);
    if (now === from) { t.modelSwitch = undefined; return; }
    const change = { from, to: now, followed: false };
    t.modelSwitch = change;
    // Not for a side call: it shares the conversation's id but not its Claude Code session.
    // Nor with `claudeCode.model`, which decides whatever OpenCode shows.
    if (!t.ocSession || !t.ocModel || t.oneShot || this.config.claudeCode?.model) return;
    const sessionID = t.ocSession;
    // One at a time: a second fallback starts from where the first one left OpenCode.
    t.following = (t.following ?? Promise.resolve()).then(async () => {
      if (!t.ocModel || !(await reportModelSwitch({ sessionID, from: t.ocModel, to: now }))) return;
      t.ocModel = now;
      if (t.modelSwitch === change) change.followed = true;
      // Switched again meanwhile: this is the model OpenCode asks for from now on.
      else if (t.modelSwitch && !t.modelSwitch.followed) t.modelSwitch.from = now;
    });
  }

  /** The model a request runs on: what it asks for, except when that is the model Claude Code left
   *  by itself and OpenCode was not told (see `modelSwitch`). */
  private requestedModel(t: TurnState, ctrl: ClaudeCodeControl): string | undefined {
    const change = t.modelSwitch;
    if (!change || !ctrl.model) return ctrl.model;
    if (ctrl.model === change.from && !change.followed) return change.to;
    t.modelSwitch = undefined;
    return ctrl.model;
  }

  /** Native Claude Code tools run INSIDE the agent: OpenCode never sees them, so after a
   *  switch to another model what Claude read, searched or delegated was simply gone.
   *  Each one that completes is written into the answer as a short text block — plain
   *  text, the only form every model accepts (tools marked provider-executed would be
   *  replayed to other providers as calls they don't know). OpenCode's own tools
   *  (mcp__host__*) are skipped: they're already in the history. */
  private onNativeTool(t: TurnState, u: any) {
    if (!u?.toolCallId) return;
    const mode = this.config.claudeCode?.nativeActivity ?? "text";
    const meta = u._meta?.claudeCode ?? {};
    const prev = t.nativeCalls.get(u.toolCallId) ?? {};
    const call = {
      toolName: meta.toolName ?? prev.toolName,
      title: (typeof u.title === "string" && u.title) || prev.title,
      parent: meta.parentToolUseId ?? prev.parent,
    };
    // Tracked even with the activity lines off: the permission bridge reads the tool name here.
    t.nativeCalls.set(u.toolCallId, call);
    if (u.status !== "completed" && u.status !== "failed") return;
    t.nativeCalls.delete(u.toolCallId);
    if (mode === "off") return;
    const name = String(call.toolName ?? "");
    if (!name || name.startsWith("mcp__") || NATIVE_SILENT.has(name)) return;
    if (Object.hasOwn(toolAliases(t.host.toolList.map((x) => x.name)), name)) return; // called by an alias: OpenCode ran it
    const result = NATIVE_WITH_RESULT.has(name) ? this.nativeResultText(u) : "";
    const cap = this.config.claudeCode?.nativeActivityChars ?? NATIVE_RESULT_CHARS;
    const body = result.length > cap ? `${result.slice(0, cap)}…[truncated, ${result.length} chars]` : result;
    const head = `${call.parent ? "  ↳ " : ""}⚙ ${name}${call.title && call.title !== name ? `: ${call.title}` : ""}${u.status === "failed" ? " — failed" : ""}`;
    const id = `n${++this.idSeq}`;
    this.closeBlocks(t);
    this.emit(t, { type: "text-start", id });
    this.emit(t, { type: "text-delta", id, delta: `\n${head}\n${body ? `\n\`\`\`text\n${body}\n\`\`\`\n` : ""}` });
    this.emit(t, { type: "text-end", id });
  }

  private nativeResultText(u: any): string {
    const content: any[] = Array.isArray(u.content) ? u.content : [];
    const text = content
      .map((c) => (c?.type === "content" && c.content?.type === "text" ? c.content.text : typeof c?.text === "string" ? c.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text) return text.trim();
    const raw = u.rawOutput;
    if (typeof raw === "string") return raw.trim();
    if (Array.isArray(raw)) return raw.map((x: any) => (typeof x?.text === "string" ? x.text : "")).join("\n").trim();
    return "";
  }

  private closeBlocks(t: TurnState) {
    if (t.textId) { this.emit(t, { type: "text-end", id: t.textId }); t.textId = null; }
    if (t.reasoningId) { this.emit(t, { type: "reasoning-end", id: t.reasoningId }); t.reasoningId = null; }
  }

  private endTurn(t: TurnState): Promise<void> | undefined {
    // Settle any deferred permission requests (deny/cancel) so the agent never
    // stays blocked awaiting a verdict that will no longer arrive.
    this.drainPermissions(t);
    t.host.stop();
    if (this.sessions.get(t.key) === t) this.sessions.delete(t.key);
    // A newer state may hold the same Claude Code session (resumed in place): a late end of the
    // old one must neither unroute it nor cancel/close the session it now uses.
    const owner = this.byAcpSession.get(t.sessionId);
    if (owner && owner !== t) return undefined;
    this.byAcpSession.delete(t.sessionId);
    if (!this.connection || !t.sessionId) return undefined;
    try { this.connection.cancel?.({ sessionId: t.sessionId }); } catch { /* ignore */ }
    // Without this the agent keeps the session — and its `claude` process — forever.
    return this.closeAcpSession(t.sessionId, t.oneShot);
  }

  /** Keep at most MAX_LIVE_SESSIONS conversations alive; tear down the oldest idle ones
   *  (never one with work in flight) so hosts and agent sessions don't pile up. */
  private evictIdleSessions() {
    const max = this.config.claudeCode?.maxLiveSessions ?? MAX_LIVE_SESSIONS;
    if (this.sessions.size <= max) return;
    const idle = [...this.sessions.values()]
      .filter((s) => !s.controller && s.pendingTools.size === 0 && s.pendingPermissions.size === 0)
      .sort((a, b) => a.lastActive - b.lastActive);
    while (this.sessions.size > max && idle.length) {
      const victim = idle.shift()!;
      dbg(`evicting idle session ${victim.sessionId} (LRU)`);
      this.endTurn(victim);
    }
  }

  /** Resolve every outstanding bridged permission as denied so the agent unblocks. */
  private drainPermissions(t: TurnState) {
    if (t.pendingPermissions.size === 0) return;
    const abandoned = { type: "error-text", value: "Permission request abandoned" };
    for (const resolve of [...t.pendingPermissions.values()]) { try { resolve(abandoned); } catch { /* ignore */ } }
    t.pendingPermissions.clear();
  }

  /** Per-call provider options: V2 nests them under `providerOptionKey(package,
   *  providerID)` = the providerID. El fallback al primer objeto del mapa sería
   *  voraz (podría tomar opciones de OTRO provider): solo se acepta si la key
   *  contiene nuestro provider id (`acp`) o el objeto trae forma conocida
   *  (ocSession/ocAgent/resumeId/…/mode/effort/native*); si no, como ausente. */
  private providerOptions(options: LanguageModelV3CallOptions): Record<string, any> {
    const all = (options.providerOptions ?? {}) as Record<string, unknown>;
    const own = all[this.provider];
    if (own && typeof own === "object") return own as Record<string, any>;
    const SHAPE_KEYS = new Set([
      "ocSession", "ocAgent", "resumeId", "resumeLen", "resumeImported", "resumeConvKey", "resumeLastUsage", "resumeIdPrefixes",
      "requestKind", "hasQuestion", "ocDirectory", "ocRulesScope", "resumeCwd", "resumeSysHash",
      "mode", "effort", "thinking", "systemPromptMode", "basePrompt", "forwardEnvContext",
      "tools", "allowedTools", "disallowedTools", "settingSources", "strictMcpConfig",
      "nativeTools", "resourceSearch", "nativeSubagents", "nativeSkills", "projectMemory", "skillShell",
    ]);
    for (const [key, value] of Object.entries(all)) {
      if (!value || typeof value !== "object" || Array.isArray(value)) continue;
      if (String(key).toLowerCase().includes(this.provider)) return value as Record<string, any>;
      if (Object.keys(value).some((k) => SHAPE_KEYS.has(k) || k.startsWith("native"))) return value as Record<string, any>;
    }
    return {};
  }

  /** Directory used when the call names none: `cwd` / `ACP_CWD`, else the server's own. */
  private defaultCwd(): string {
    return this.config.cwd ?? process.cwd();
  }

  /** Directory of the OpenCode session (`ocDirectory`, injected by the plugin). An
   *  explicit provider `cwd` / `ACP_CWD` still wins, as before. */
  private sessionCwd(po: Record<string, any>): string {
    if (this.config.cwd) return this.config.cwd;
    return typeof po.ocDirectory === "string" && po.ocDirectory ? po.ocDirectory : process.cwd();
  }

  /** A live or resumed session keeps the directory it was created in (no fork on a change), so
   *  when OpenCode's directory moved, the prompt names the new one for paths and commands. */
  private cwdNote(t: TurnState, po: Record<string, any>): any[] {
    if (this.config.cwd || typeof po.ocDirectory !== "string" || !po.ocDirectory) return [];
    const wanted = this.sessionCwd(po);
    if (resolve(wanted) === resolve(t.cwd)) return [];
    return [{
      type: "text",
      text: `(The working directory for this session is now ${wanted}. Use it for paths and commands, not the one in the "# Environment" note.)`,
    }];
  }

  /** Provider config overlaid with per-call `providerOptions.acp` (per-agent mode/effort/…). */
  private effectiveCtrl(options: LanguageModelV3CallOptions): ClaudeCodeControl {
    const ctrl: ClaudeCodeControl = { ...(this.config.claudeCode ?? {}) };
    const po = this.providerOptions(options);
    if (po && typeof po === "object") {
      // Per-agent overrides from `agent.<name>.options` (→ providerOptions.acp):
      // mode/effort/reasoning plus the native-feature toggles.
      const KEYS = [
        "mode", "effort", "thinking", "systemPromptMode", "basePrompt", "forwardEnvContext",
        "tools", "allowedTools", "disallowedTools", "settingSources", "strictMcpConfig",
        "nativeTools", "resourceSearch", "nativeSubagents", "nativeSkills", "projectMemory", "skillShell",
      ] as const;
      for (const k of KEYS) if (po[k] !== undefined) (ctrl as any)[k] = po[k];
    }
    // OpenCode's modelId maps to Claude's model unless claudeCode.model overrides it.
    const modelId = this.callModel.get(options) ?? this.modelId;
    if (!ctrl.model && modelId && modelId !== "claude-code") ctrl.model = modelId;
    return ctrl;
  }

  /** session/set_model, or — claude-agent-acp ≥ 0.99 dropped it ("Method not found") —
   *  the `model` config option, which takes the same ids. Learned once per connection.
   *  Resolves to the option's value afterwards, when the agent answers with it. */
  private async setModel(sessionId: string, modelId: string): Promise<string | undefined> {
    if (!this.modelByConfig) {
      try {
        await this.conn.unstable_setSessionModel({ sessionId, modelId });
        return undefined;
      } catch (e: any) {
        if (e?.code !== -32601) throw e;
        this.modelByConfig = true;
      }
    }
    return configOption(await this.conn.setSessionConfigOption({ sessionId, configId: "model", value: modelId }), "model");
  }

  /** Apply runtime config (model/mode/effort) to a live ACP session via set_mode/set_config_option.
   *  `running`: the model the session is on, for a recovery inside a turn (not a new request).
   *  `justOpened`: its process was started with this very profile. */
  private async applySessionConfig(
    t: TurnState, ctrl: ClaudeCodeControl, { running, justOpened = false }: { running?: string; justOpened?: boolean } = {},
  ): Promise<void> {
    const start = t.meta?.claudeCode?.options ?? {};
    const model = running ?? this.requestedModel(t, ctrl);
    if (model && model !== t.appliedModel) {
      t.settingModel = true;
      try {
        t.agentModel = await this.setModel(t.sessionId, model) ?? model;
        t.appliedModel = model;
        if (model !== start.model) t.asOpened = false;
        // The previous model's window must not be reported for this one (see reportContextWindow).
        t.contextSize = undefined;
        dbg(`model → ${model}`);
      } catch (e) {
        note(`warning: could not apply model ${model} (${errorText(e)})`);
      } finally {
        t.settingModel = false;
      }
    }
    // A CHANGED request (the user reselected the plan agent) overrides a mode the agent
    // set for itself. Without this reset an ExitPlanMode would permanently pin the
    // session out of plan mode, and going back to the plan agent would do nothing.
    if (ctrl.mode !== t.requestedMode) {
      t.requestedMode = ctrl.mode;
      // Leaving the plan agent for a non-plan one after the plan was approved keeps the
      // mode the user picked in that approval (acceptEdits, auto…) instead of downgrading
      // it to the new agent's default. Only (re)entering plan resets it.
      const keepApproved = t.modeChangedByAgent && ctrl.mode !== "plan" && t.appliedMode !== "plan";
      if (!keepApproved) t.modeChangedByAgent = false;
    }
    // Don't re-force the configured mode once the agent switched it itself (ExitPlanMode):
    // the user approved leaving plan mode, so the next turn must not snap back to plan.
    if (ctrl.mode && ctrl.mode !== t.appliedMode && !t.modeChangedByAgent) {
      try {
        await this.conn.setSessionMode({ sessionId: t.sessionId, modeId: ctrl.mode });
        t.appliedMode = ctrl.mode;
        dbg(`mode → ${ctrl.mode}`);
      } catch (e) { dbg(`setSessionMode(${ctrl.mode}) failed: ${errorText(e)}`); }
    }
    // Every effort variant shares this session, so the model WITHOUT a variant means the
    // session's own effort again, not whatever variant was picked last.
    const effort = ctrl.effort ?? (t.appliedEffort !== undefined ? t.defaultEffort ?? OWN_EFFORT : undefined);
    if (!effort || (effort === t.appliedEffort && t.effortModel === t.appliedModel)) return;
    try {
      await this.conn.setSessionConfigOption({ sessionId: t.sessionId, configId: "effort", value: effort });
      t.asOpened = false;
      dbg(`effort → ${effort}`);
    } catch (e) {
      // Not a debug detail: a rejected effort means the user picked `:max` and is
      // silently getting something else — including no visible reasoning.
      const warn = () => note(`warning: could not apply effort=${effort}${t.appliedModel ? ` on ${t.appliedModel}` : ""} (${errorText(e)})`);
      if (!/unknown config option/i.test(errorText(e))) return warn();
      // The agent offers the option only for the models in Claude Code's own list. One that isn't
      // there (newer than the installed version) drops the effort the session had and takes no
      // other, but it does run at the one its process was started with: that is this one already,
      // or it takes a new process. A model without effort levels ends up here too, once.
      if (!t.asOpened || start.model !== t.appliedModel || (start.effort ?? OWN_EFFORT) !== effort) {
        if (!justOpened && (await t.reopen?.(`effort ${effort} on ${t.appliedModel}`))) return;
        warn();
      }
    }
    t.appliedEffort = effort;
    t.effortModel = t.appliedModel;
  }

  // ---- connection -----------------------------------------------------------

  /** The live connection, or the reason there is none (a restart or a dead agent in between). */
  private get conn(): any {
    if (!this.connection) throw this.connectionEnd ?? agentGoneError("not connected");
    return this.connection;
  }

  /** Why the latest connection ended: what a setup caught in between reports. */
  private connectionEnd: Error | null = null;

  private ensureConnected(): Promise<void> {
    if (this.connection) return Promise.resolve();
    if (this.connecting) return this.connecting;
    // Si `connect()` lanza, `connecting` debe resetearse: si no, todos los
    // `ensureConnected()` futuros reutilizarían la promesa rechazada y colgarían.
    const connecting: Promise<void> = this.connect().then(
      () => undefined,
      (err) => { if (this.connecting === connecting) this.connecting = null; throw err; },
    );
    this.connecting = connecting;
    return connecting;
  }

  private async connect() {
    const ctrl = this.config.claudeCode ?? {};
    // Same builder as discovery and the session helpers (see agentEnv): reader and agent agree on the config dir.
    const env = agentEnv({
      ctrl,
      pluginEnv: this.config.env,
      claudeExecutable: this.config.claudeExecutable,
      streamCloseTimeoutMs: this.config.streamCloseTimeoutMs,
    });
    // Claude compacts its own session before OpenCode's threshold (context − 32k), so
    // OpenCode's compaction — which forces a new session elsewhere — rarely triggers.
    const pct = ctrl.autoCompactPct ?? 75;
    if (pct && !env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE) env.CLAUDE_AUTOCOMPACT_PCT_OVERRIDE = String(pct);
    // Model selection: the agent resolves the effective model from ANTHROPIC_MODEL
    // (getAvailableModels overrides options.model otherwise). claudeCode.model wins,
    // else the OpenCode modelId (unless the neutral "claude-code").
    const model = ctrl.model ?? (this.modelId !== "claude-code" ? this.modelId : undefined);
    if (model) env.ANTHROPIC_MODEL = model;

    const epoch = ++this.epoch;
    const loss: ConnectionLoss = { error: null, waiting: new Set() };
    const end = (err: Error) => failRequests(loss, err);
    this.failConnection = end;
    this.connectionEnd = null;
    const stream = this.config.transport ? this.openTransport() : this.spawnAgent(env);
    const self = this;
    const current = () => self.epoch === epoch;
    const raw = new ClientSideConnection(
      () => ({
        // Keep the whole params object: `sessionId` is what routes the update to the
        // right conversation now that several can be live at once. A replaced connection
        // (restart, dead agent) is ignored: its session ids may be live again elsewhere.
        async sessionUpdate(params: any) { if (current()) self.onSessionUpdate(params); },
        async requestPermission(params: any) {
          if (!current()) return { outcome: { outcome: "cancelled" } };
          return self.onRequestPermission(params);
        },
        async writeTextFile() { return {}; },
        async readTextFile() { return { content: "" }; },
        // Agent notices (claude-agent-acp ≥ 0.99 sends `_auth/status_update`): not ours,
        // but unhandled they print an SDK error over OpenCode's output.
        async extNotification() {},
      }),
      stream,
    );
    const connection: any = guardConnection(raw, loss);
    this.connection = connection;
    // The agent going away fails what waits on it and frees its conversations; the next turn
    // starts a new agent and resumes. A connection replaced by a restart was handled there.
    const child = this.agent;
    const gone = (why: string) => {
      const err = agentGoneError(why);
      if (current()) this.onAgentGone(err);
      end(err);
      // The stream closed but the process may live on: nothing would ever stop it.
      if (child && child.exitCode === null && child.signalCode === null) void stopProcess(child);
    };
    child?.once("exit", (code, signal) => gone(signal ? `signal ${signal}` : `exit code ${code}`));
    child?.once("error", (e) => gone(e.message));
    (raw as any).signal?.addEventListener?.("abort", () => gone("connection closed"), { once: true });
    const initResult = await connection.initialize({
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    this.promptCaps = (initResult?.agentCapabilities?.promptCapabilities ?? {}) as Record<string, boolean>;
    this.promptQueueing = !!initResult?.agentCapabilities?._meta?.claudeCode?.promptQueueing;
    this.sessionDelete = !!initResult?.agentCapabilities?.sessionCapabilities?.delete;
    this.forkByCursor = forkUsesCursor(this.config.claudeCode?.smartRevertFork, initResult?.agentInfo?.version);
    dbg(`connected to agent — promptCapabilities: ${JSON.stringify(this.promptCaps)}`);
  }

  private openTransport() {
    const t = this.config.transport!();
    this.closeTransport = t.close ?? null;
    return ndJsonStream(t.input as any, t.output as any);
  }

  private spawnAgent(env: Record<string, string>) {
    this.agent = spawn(this.config.command, this.config.args ?? [], {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: this.config.cwd ?? process.cwd(),
      env,
    });
    // If the agent dies (e.g. after an API error) a pending write to its stdin
    // raises EPIPE; swallow pipe errors so they don't crash the OpenCode process.
    this.agent.on("error", () => {});
    this.agent.stdin?.on("error", () => {});
    this.agent.stdout?.on("error", () => {});
    // The agent's stderr carries its own diagnostics — e.g. claude-agent-acp's
    // benign `No onPostToolUseHook found` (expected here: OpenCode, not the agent,
    // executes the tools, so the agent never sees the tool_response that would fire
    // its PostToolUse hook). With stdio "inherit" these print RAW over OpenCode's
    // TUI; pipe them and forward to our stderr ONLY under ACP_DEBUG so the TUI stays
    // clean in normal use.
    this.agent.stderr?.on("error", () => {});
    this.agent.stderr?.on("data", (chunk: Buffer) => { if (DEBUG) process.stderr.write(chunk); });
    return ndJsonStream(
      Writable.toWeb(this.agent.stdin!) as any,
      Readable.toWeb(this.agent.stdout!) as any,
    );
  }

  /** V2 reads every stream to its end; a cancel only comes from an error or the user
   *  aborting (V1 also cancelled to PAUSE for a permission prompt — not anymore). So a
   *  cancel ends the turn: the agent stops, deferred calls are released, leftovers are
   *  dropped. The session itself — and its prompt cache — stays for the next message. */
  private onCancel(ref: TurnRef) {
    // Marked even before the turn has a state: a setup still opening the session checks it
    // before sending the prompt (see `cancelledBeforePrompt`).
    ref.cancelled = true;
    ref.onCancel?.();
    const t = ref.t;
    if (!t) return;
    // Waiting for a native /compact (no prompt of this turn out yet): the compaction goes on.
    this.abortTurn(t, "stream cancelled", { agent: !t.compacting });
    if (t.oneShot) this.endTurn(t);
  }

  private sweeper: ReturnType<typeof setInterval> | null = null;

  private startSweeper() {
    if (this.sweeper) return;
    const c = this.config.claudeCode ?? {};
    const shortest = Math.min(c.idleSessionTtlMs ?? IDLE_TTL_MS, c.childSessionTtlMs ?? CHILD_TTL_MS);
    this.sweeper = setInterval(() => this.sweepIdle(), Math.max(20, Math.min(30_000, shortest / 2)));
    this.sweeper.unref?.();
  }

  /** Close sessions nobody is using. Only resumable ones (an OpenCode session id, so
   *  the registry can bring them back without a replay); a turn left waiting on
   *  OpenCode for hours is treated as abandoned. */
  private sweepIdle() {
    const c = this.config.claudeCode ?? {};
    const now = Date.now();
    for (const t of [...this.sessions.values()]) {
      if (!t.ocSession) continue;
      const idle = now - t.lastActive;
      const waiting = t.pendingTools.size > 0 || t.pendingPermissions.size > 0 || t.queuedItems.length > 0;
      if (waiting) {
        if (idle > ABANDONED_TTL_MS) { this.abortTurn(t, "abandoned"); this.endTurn(t); }
        continue;
      }
      if (t.controller || t.inflight) continue;
      const ttl = t.isChild ? c.childSessionTtlMs ?? CHILD_TTL_MS : c.idleSessionTtlMs ?? IDLE_TTL_MS;
      if (idle > ttl) {
        dbg(`closing idle session ${t.sessionId} (${Math.round(idle / 1000)}s)`);
        this.endTurn(t);
      }
    }
  }

  /** The agent process died (or its stream closed): every live turn fails now (OpenCode retries it,
   *  which starts a new agent that resumes the session), and the dead connection is dropped so the
   *  next turn does not write to it. */
  private onAgentGone(err: Error) {
    note(`${err.message.split(". ")[0]} — live turns fail; the next message starts a new agent and resumes`);
    this.epoch++;
    this.connectionEnd = err;
    this.connection = null;
    this.connecting = null;
    this.agent = null;
    this.failConnection = null;
    this.modelByConfig = false;
    this.promptQueueing = false;
    try { this.closeTransport?.(); } catch { /* ignore */ }
    this.closeTransport = null;
    for (const t of [...this.sessions.values()]) {
      const controller = t.controller;
      this.abortTurn(t, "agent gone");
      if (controller) {
        try {
          controller.enqueue({ type: "error", error: err });
          controller.close();
        } catch { /* already closed */ }
      }
      this.endTurn(t);
    }
  }

  /** Stop everything for good (tests, shutdown): live turns fail, sessions close, the agent dies. */
  cleanup() {
    if (this.sweeper) { clearInterval(this.sweeper); this.sweeper = null; }
    const err = new Error("Claude Code provider closed");
    const failConnection = this.failConnection;
    const agent = this.agent;
    const closeTransport = this.closeTransport;
    this.epoch++;
    this.connectionEnd = err;
    for (const t of [...this.sessions.values()]) {
      const controller = t.controller;
      if (controller) {
        this.abortTurn(t, "provider closed");
        try {
          controller.enqueue({ type: "error", error: err });
          controller.close();
        } catch { /* already closed */ }
      }
      this.endTurn(t);
    }
    this.sessions.clear();
    this.byAcpSession.clear();
    this.agent = null;
    this.closeTransport = null;
    this.connection = null;
    this.connecting = null;
    this.failConnection = null;
    failConnection?.(err);
    try { agent?.kill(); } catch { /* ignore */ }
    try { closeTransport?.(); } catch { /* ignore */ }
    liveOrchestrators().delete(this);
  }

  /** `/restart-acp`: stop the agent process and every session it holds, without restarting
   *  OpenCode. A turn in progress fails at once (non-retryable, so OpenCode doesn't replay it
   *  against the new process on its own); idle sessions just close. Nothing is lost: each
   *  conversation's link stays in the registry, so its next turn spawns a fresh agent and
   *  resumes the same Claude Code session, as after an idle eviction. */
  async restart(): Promise<RestartReport> {
    // A connect in progress gets a moment to finish (its sessions are then closed cleanly); an agent
    // stuck in `initialize` — the very case a restart is for — is stopped regardless.
    if (this.connecting) await settleWithin(this.connecting, CLOSE_WAIT_MS);
    const err = restartError();
    // Taken over first: a turn arriving while the old sessions close starts the NEW agent,
    // and nothing below may touch (or kill) what it creates.
    const conn = this.connection;
    const agent = this.agent;
    const closeTransport = this.closeTransport;
    const failConnection = this.failConnection;
    const hadProcess = !!(conn || agent);
    this.epoch++;
    this.connectionEnd = err;
    this.connection = null;
    this.connecting = null;
    this.agent = null;
    this.closeTransport = null;
    this.failConnection = null;
    this.modelByConfig = false;
    this.promptQueueing = false;
    const live = [...this.sessions.values()];
    let interrupted = 0;
    for (const t of live) {
      const controller = t.controller;
      const busy = !!controller || !!t.inflight || t.pendingTools.size > 0 || t.pendingPermissions.size > 0;
      if (!busy) continue;
      interrupted++;
      // Waiting on OpenCode's tools: the continuation that brings the results fails, not the next prompt.
      if (!controller && t.ocSession && (t.pendingTools.size > 0 || t.pendingPermissions.size > 0)) this.restartedSessions.add(t.ocSession);
      this.abortTurn(t, "agent restart");
      if (controller) {
        try {
          controller.enqueue({ type: "error", error: err });
          controller.close();
        } catch { /* already closed */ }
      }
    }
    // Sessions closed agent-side first (session/close ends each `claude` child cleanly), then the process.
    const closing: Promise<unknown>[] = [];
    for (const t of live) {
      this.endTurn(t);
      if (conn && t.sessionId) closing.push(this.closeAcpSession(t.sessionId, t.oneShot, conn));
    }
    if (closing.length) await settleWithin(Promise.allSettled(closing), CLOSE_WAIT_MS);
    // Anything still waiting on the old connection (a turn being set up) fails now, as a restart.
    failConnection?.(err);
    try { closeTransport?.(); } catch { /* ignore */ }
    if (agent) await stopProcess(agent);
    note(`agent restarted (${live.length} session(s) closed, ${interrupted} turn(s) interrupted) — the next turn spawns a new one and resumes`);
    return { hadProcess, sessions: live.length, interrupted, pid: agent?.pid };
  }

  // ---- diagnostics ----------------------------------------------------------

  /** Conversation id for logs/recordings: OpenCode's sessionID, else the first-message hash. */
  private convId(options: LanguageModelV3CallOptions): string {
    const po = this.providerOptions(options);
    return typeof po.ocSession === "string" ? po.ocSession : `conv_${hashText(firstUserText(options.prompt))}`;
  }

  /** One line per turn decision (file log + recording): the evidence needed to tell a
   *  genuine divergence from a false one after the fact. */
  private decide(options: LanguageModelV3CallOptions, d: Record<string, unknown>) {
    const conv = this.convId(options);
    log.trace(`${conv} ${JSON.stringify(d)}`);
    record(conv, { kind: "decision", ...d });
  }

  // ---- conversions ----------------------------------------------------------

  private convertTools(tools: LanguageModelV3CallOptions["tools"]): McpToolDef[] {
    if (!tools) return [];
    const out: McpToolDef[] = [];
    // A description names the other tools bare too ("use the read tool first"): as Claude has them.
    const names = tools.filter((t) => (t as any).type === "function").map((t) => String((t as any).name));
    for (const t of tools) {
      if ((t as any).type === "function") {
        const name = (t as any).name;
        const own = (t as any).description;
        out.push({
          name,
          description: this.toolDescription(name, typeof own === "string" ? prefixToolNames(own, names) : own),
          inputSchema: (t as any).inputSchema ?? { type: "object", properties: {} },
          ...(this.parallelTools().includes(name) ? { annotations: { readOnlyHint: true } } : {}),
          _meta: TOOL_META,
        });
      }
    }
    return out;
  }

  /** Nudges the agent can only get from the tool description. Under the default
   *  `systemPromptMode: "preset"` (the opt-out from `pointer`) OpenCode's system prompt never
   *  reaches the agent, so the instruction that would normally push it toward `question` is missing —
   *  and its own `AskUserQuestion` is disabled by the ACP agent. Without this the
   *  agent silently assumes instead of asking. A tool description is NOT a system
   *  prompt, so this doesn't affect how Anthropic bills the session. */
  private toolDescription(name: string, description?: string): string | undefined {
    if (name === "subagent") {
      return `${description ?? ""}\n\nPrefer this tool for delegating substantial work: the child session is visible in OpenCode and any model can continue it, so its result stays part of the shared conversation. Use your native Task tool for your own specialised agents or quick self-contained lookups.`.trim();
    }
    if (name === "question") {
      return `${description ?? ""}\n\nIMPORTANT: this is the ONLY way to ask the user something — the native AskUserQuestion tool is unavailable here. Use it whenever the request is ambiguous or a decision is the user's to make, instead of assuming.`.trim();
    }
    return description;
  }





  /** Messages the agent hasn't seen, as prompt blocks.
   *  - `tail` (live or resumed session): the user's messages verbatim; every run of
   *    assistant/tool messages between them was produced by ANOTHER model or agent in
   *    OpenCode (the agent's own output is dropped beforehand), and is labelled so —
   *    as a bare "Assistant:" the agent took those actions for its own.
   *  - `replay` (brand-new session): everything before the current request becomes a
   *    bounded `<conversation_history>`; the request itself follows on its own. */
  private blocksFor(msgs: any[], t: TurnState | null, mode: "tail" | "replay" = "tail"): any[] {
    if (mode === "replay") return this.replayBlocks(msgs, t);
    const blocks: any[] = [];
    for (let i = 0; i < msgs.length; ) {
      if (msgs[i].role === "user") {
        const m = msgs[i++];
        if (isTransient(m) && t) {
          const k = msgKey(m);
          if (t.sentTransient.has(k)) continue;
          t.sentTransient.add(k);
        }
        blocks.push(...this.messageToBlocks(m, false, t));
        continue;
      }
      const run: any[] = [];
      while (i < msgs.length && msgs[i].role !== "user") run.push(msgs[i++]);
      const inner = run.flatMap((m) => this.renderMessage(m, t));
      if (inner.length) {
        blocks.push({ type: "text", text: "<other_model_turn>\n(Another model or agent answered this part in OpenCode — you did not write it or run these tools.)" });
        blocks.push(...inner);
        blocks.push({ type: "text", text: "</other_model_turn>" });
      }
    }
    return blocks;
  }

  /** What `hist` holds from `from` on that is not the agent's own output — its last message (the
   *  question, the instruction) in any case. */
  private unseenBlocks(t: TurnState, hist: any[], from: number): any[] {
    const blocks = this.blocksFor(this.dropOwnLead(t, hist.slice(Math.min(from, hist.length - 1))), t);
    return blocks.length ? blocks : [{ type: "text", text: "" }];
  }

  /** Calls of the agent's own in `hist` that it never got the results of, and those results as OpenCode has
   *  them: the ones a fork's source still waits for, or a reopened session's last ones (`lateCalls`). Whole,
   *  images included, as the agent would have got them. */
  private waitingBlocks(t: TurnState, hist: any[], waiting: string[]): any[] {
    // Each call next to its result: they may be several to the same tool.
    const inner = waiting.flatMap((id) => partsOf(hist, id).flatMap((part) => {
      const name = tagName(t, part.toolName);
      if (part.type === "tool-call") {
        const input = typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {});
        return [{ type: "text", text: `<tool_call name="${name}">${input}</tool_call>` }];
      }
      const { content } = this.toMcpResult(part.output) as { content: any[] };
      const text = content.filter((c) => c.type === "text").map((c) => c.text).join("");
      return [
        { type: "text", text: `<tool_result name="${name}">${stripInjected(text)}</tool_result>` },
        ...content.filter((c) => c.type === "image" && this.promptCaps.image),
      ];
    }));
    if (!inner.length) return [];
    return [
      { type: "text", text: "<latest_tool_calls>\n(You made these calls right before this message, and this is what they returned: tool results like any other, even if you see the calls as interrupted. One without a result is still running.)" },
      ...inner,
      { type: "text", text: "</latest_tool_calls>" },
    ];
  }

  /** The agent's own calls (`prefixes`) in `hist` from `from` on whose results can't have reached it, as it was last
   *  sent something there: those of its last step. It made that one with the results of the steps before, and an
   *  answer right after it with its own (the registry was behind). */
  private lateCalls(hist: any[], from: number, prefixes: string[]): string[] {
    let answered = false;
    for (let i = hist.length - 1; i >= from; i--) {
      const { role, content } = hist[i];
      if (role === "user") answered = false;
      if (role !== "assistant") continue;
      const calls = (Array.isArray(content) ? content : []).filter((p: any) => p?.type === "tool-call").map((p: any) => String(p.toolCallId));
      const own = calls.filter((id: string) => prefixes.some((p) => id.startsWith(p)));
      if (own.length) return answered ? [] : own;
      answered = !calls.length;
    }
    return [];
  }

  /** Another instance of the provider in this process may still have the Claude Code session `id` open: the one
   *  OpenCode replaced when it reloaded its plugins (its turn waits for a tool whose result now comes here), or
   *  another provider's the user switched from. It lets go of the session before this one opens it: hours later it
   *  would give up, and write that interruption into the transcript after everything said since — where Claude Code
   *  goes on from when the session is next opened. For the same reason a wait for a call the conversation has
   *  already left behind (`late` has the current ones) is left alone. Returns the closes under way.
   *  The other instance may be another version of this one, so the members used here keep their names. */
  private takeOver(id: string, late: string[]): Promise<unknown>[] {
    const closing: Promise<unknown>[] = [];
    for (const other of liveOrchestrators() as Set<any>) {
      const t: TurnState | undefined = other === this ? undefined : other.byAcpSession?.get?.(id);
      if (!t) continue;
      const waits = [...(t.pendingTools ?? []), ...(t.pendingPermissions?.keys?.() ?? [])];
      if (waits.length && !waits.some((x) => late.includes(x))) continue;
      dbg(`taking session ${id} over from another instance of the provider`);
      try {
        if (t.controller && other.supersede) other.supersede(t);
        else if (waits.length || t.inflight) other.abortTurn(t, "taken over by another instance of the provider");
        closing.push(Promise.resolve(other.endTurn(t)));
      } catch (e) {
        dbg(`the other instance kept session ${id}: ${errorText(e)}`);
      }
    }
    return closing;
  }

  private replayBlocks(msgs: any[], t: TurnState | null, contextOnly = false): any[] {
    let cut = msgs.length;
    if (!contextOnly) while (cut > 0 && msgs[cut - 1].role === "user") cut--;
    const current = msgs.slice(cut).flatMap((m) => this.messageToBlocks(m, false, t));
    let rendered = msgs.slice(0, cut).map((m) => this.renderMessage(m, t)).filter((b) => b.length);
    if (!rendered.length) return current;
    // Budget: keep the opening message (usually the task) and the most recent ones.
    let omitted = 0;
    while (rendered.length > 2 && rendered.reduce((n, b) => n + blocksChars(b), 0) > REPLAY_BUDGET_CHARS) {
      rendered.splice(1, 1);
      omitted++;
    }
    return [
      { type: "text", text: "<conversation_history>\n(Earlier turns of this conversation, replayed because the session was restarted. Context only: do not repeat or re-run anything from it.)" },
      ...rendered[0],
      ...(omitted ? [{ type: "text", text: `<omitted messages="${omitted}" reason="replay budget"/>` }] : []),
      ...rendered.slice(1).flat(),
      { type: "text", text: "</conversation_history>" },
      ...(contextOnly
        ? [{ type: "text", text: "(This turn only restores context; the user's next message follows. Do not run any tool and do not act on the history. Reply with exactly: OK)" }]
        : current.length ? current : [{ type: "text", text: "(Continue the conversation above.)" }]),
    ];
  }

  /** One message as tagged blocks (for history and other models' turns). Reasoning and
   *  the agent's own tool traffic are left out: neither is something to re-read. */
  private renderMessage(msg: any, t: TurnState | null): any[] {
    const role = msg.role === "assistant" ? "assistant" : msg.role === "user" ? "user" : null;
    if (typeof msg.content === "string") {
      const text = stripInjected(msg.content).trim();
      return text && role ? [{ type: "text", text: `<${role}>\n${text}\n</${role}>` }] : [];
    }
    const blocks: any[] = [];
    for (const part of msg.content as any[]) {
      // OUR OWN tool traffic: the agent already holds these in its session (they came
      // back over MCP). Replaying them as text duplicated whole file/shell outputs on
      // every turn and blew the prompt cache — by far the biggest token sink.
      if ((part.type === "tool-call" || part.type === "tool-result") && t && this.isOwnId(t, part.toolCallId)) continue;
      if (part.type === "text") {
        const text = stripInjected(String(part.text ?? "")).trim();
        if (text && role) blocks.push({ type: "text", text: `<${role}>\n${text}\n</${role}>` });
      } else if (part.type === "tool-call") {
        const input = typeof part.input === "string" ? part.input : JSON.stringify(part.input ?? {});
        blocks.push({ type: "text", text: `<tool_call name="${tagName(t, part.toolName)}">${input}</tool_call>` });
      } else if (part.type === "tool-result") {
        blocks.push({ type: "text", text: `<tool_result name="${tagName(t, part.toolName)}">${this.truncate(stripInjected(this.outputToText(part.output)))}</tool_result>` });
      } else if (part.type === "file") {
        blocks.push(this.fileToBlock(part) ?? { type: "text", text: `[Attachment ${part.mediaType ?? "file"} not supported by the agent]` });
      }
    }
    return blocks;
  }

  /** A user message verbatim (text + attachments), minus tags other plugins inject. */
  private messageToBlocks(msg: any, _withPrefix: boolean, t: TurnState | null): any[] {
    if (typeof msg.content === "string") return [{ type: "text", text: stripInjected(msg.content) }];
    const blocks: any[] = [];
    for (const part of msg.content as any[]) {
      if ((part.type === "tool-call" || part.type === "tool-result") && t && this.isOwnId(t, part.toolCallId)) continue;
      if (part.type === "text") blocks.push({ type: "text", text: stripInjected(String(part.text ?? "")) });
      else if (part.type === "tool-call") blocks.push({ type: "text", text: `<tool_call name="${tagName(t, part.toolName)}">${JSON.stringify(part.input)}</tool_call>` });
      else if (part.type === "tool-result") blocks.push({ type: "text", text: `<tool_result name="${tagName(t, part.toolName)}">${this.truncate(this.outputToText(part.output))}</tool_result>` });
      else if (part.type === "file") blocks.push(this.fileToBlock(part) ?? { type: "text", text: `[Attachment ${part.mediaType ?? "file"} not supported by the agent]` });
    }
    return blocks;
  }

  /** A foreign tool-result is replayed only so the agent can follow the thread —
   *  the full payload isn't worth the tokens. */
  private truncate(s: string): string {
    const cap = this.config.claudeCode?.catchupResultChars ?? CATCHUP_RESULT_CHARS;
    return s.length <= cap ? s : `${s.slice(0, cap)}…[truncated, ${s.length} chars]`;
  }

  /** Map an AI SDK file part to an ACP ContentBlock, honoring the agent's promptCapabilities. */
  private fileToBlock(part: any): any | null {
    const mt: string = part.mediaType || "application/octet-stream";
    const data = this.toBase64(part.data);
    if (!data) return null; // URL or non-embeddable data
    if (mt.startsWith("image/")) return this.promptCaps.image ? { type: "image", data, mimeType: mt } : null;
    if (mt.startsWith("audio/")) return this.promptCaps.audio ? { type: "audio", data, mimeType: mt } : null;
    if (mt.startsWith("video/")) return null; // not representable in ACP / not understood by Claude
    // PDFs and other documents → embedded resource (blob) when the agent accepts embedded context.
    if (this.promptCaps.embeddedContext) {
      const ext = mt.split("/")[1] || "bin";
      return { type: "resource", resource: { uri: part.filename || `attachment.${ext}`, mimeType: mt, blob: data } };
    }
    return null;
  }

  private toBase64(data: unknown): string | null {
    if (data instanceof Uint8Array) return Buffer.from(data).toString("base64");
    if (typeof data === "string") return data.includes(",") ? data.split(",")[1] : data; // data URL or raw base64
    return null; // URL or other — not embeddable
  }

  /** OpenCode's system text → `_meta.systemPrompt` per mode. `pointer` is a FIXED prompt
   *  (basePrompt + the pointer) whatever OpenCode sends: the client's text travels in the first
   *  message instead (see pointerBlocks). */
  private buildSystemPromptMeta(prompt: LanguageModelV3CallOptions["prompt"], ctrl: ClaudeCodeControl, tools: McpToolDef[]): unknown {
    const mode = systemModeOf(ctrl);
    if (mode === "preset") return undefined;
    if (mode === "pointer") return [ctrl.basePrompt ?? BASE_PROMPT, POINTER_PROMPT].map((s) => s.trim()).filter(Boolean).join("\n\n");
    // Tools named as Claude has them (mcp__host__<tool>); the session's identity (systemKey) keeps the raw text.
    const text = prefixToolNames(sanitizeHarnessText(systemText(prompt)), tools.map((x) => x.name));
    if (!text) return undefined;
    return mode === "replace" ? text : { append: text };
  }


  /** `_meta` an agent session is opened with: Claude Code's options and the system prompt. */
  private sessionMeta(
    prompt: LanguageModelV3CallOptions["prompt"], ctrl: ClaudeCodeControl, tools: McpToolDef[], cwd: string, extra?: Record<string, unknown>,
  ): any {
    const systemPrompt = this.buildSystemPromptMeta(prompt, ctrl, tools);
    const options = sessionOptions(ctrl, cwd, extra);
    // A native tool of the same name is the one meant; an alias of the user's stays.
    const aliases = toolAliases(tools.map((x) => x.name).filter((name) => !options.tools?.includes?.(name)));
    return { claudeCode: { options: { ...options, toolAliases: { ...aliases, ...options.toolAliases } } }, ...(systemPrompt !== undefined ? { systemPrompt } : {}) };
  }

  /** The FACTUAL part of OpenCode's system prompt: where we are, what the workspace is,
   *  what references exist. Under `preset` the system prompt itself never reaches the
   *  agent (forwarding it would get the session billed as extra usage), but this
   *  context is genuinely useful and carries no instructions, so it rides along as
   *  user content instead. Everything else — OpenCode's behavioural instructions,
   *  AGENTS.md (the agent loads it itself via projectMemory), MCP/skill catalogues —
   *  is deliberately left out. */
  private extractContextBlock(prompt: LanguageModelV3CallOptions["prompt"]): string {
    const sys = systemText(prompt);
    if (!sys) return "";
    const out: string[] = [];
    for (const tag of CONTEXT_TAGS) {
      const m = sys.match(new RegExp(`<${tag}>[\\s\\S]*?</${tag}>`));
      if (m) out.push(m[0]);
    }
    return out.join("\n");
  }

  /** The agent's context was compacted, or rewound to an earlier point: it no longer holds the
   *  operator's instructions as they are now. The next prompt restates them in full, and the
   *  factual context goes out again. `contextUsed` is 0 until the agent reports again, so the
   *  new occupancy is not read as one more drop. */
  private forgetSystem(t: TurnState, factual = true) {
    t.lastSystem = undefined;
    t.sysHash = undefined;
    t.resumed = true;
    // A revert keeps the factual context as it was (it is still in the transcript before the cut):
    // resending it there would change the prompt of every smartRevert in the other modes.
    if (factual) t.lastContextBlock = undefined;
    t.contextUsed = 0;
  }

  /** `pointer` mode: the client's whole system prompt is the operator's instructions, and it
   *  reaches the agent as user content — in full on the first prompt
   *  (`<operator_instructions>`; restated as a `<system-update>` on a resumed session, whose
   *  transcript holds only the earlier copy), then as `<system-update>` diffs. The session's own
   *  system prompt never changes, so it is the same for every session (see buildSystemPromptMeta). */
  private pointerBlocks(t: TurnState, prompt: LanguageModelV3CallOptions["prompt"]): any[] {
    const full = prefixToolNames(sanitizeHarnessText(systemText(prompt)), toolNamesOf(t)).trim();
    const before = t.lastSystem;
    t.lastSystem = full;
    if (before === undefined) {
      if (!full) return [];
      const sysHash = hashText(full);
      // A resumed session whose transcript already holds these very instructions: nothing to send.
      if (t.resumed && t.sysHash === sysHash) return [];
      t.sysHash = sysHash;
      const text = t.resumed
        ? `<system-update>\nThe operator's instructions for this session, restated. From now on they read:\n${full}\n</system-update>`
        : `<operator_instructions>\n${full}\n</operator_instructions>`;
      return [{ type: "text", text }];
    }
    if (full === before) return [];
    t.sysHash = hashText(full);
    dbg(`operator instructions changed — system-update (${full.length} chars)`);
    return [{ type: "text", text: systemUpdate(before, full) }];
  }

  /** Send the context block once per session, then only what changed. Appending a
   *  small delta at the END of the conversation is cache-safe (the cached prefix is
   *  untouched); resending the whole block every turn would not be. */
  private contextBlocks(t: TurnState, prompt: LanguageModelV3CallOptions["prompt"], ctrl: ClaudeCodeControl): any[] {
    // Pointer mode carries the whole system prompt already: no env extraction, no forwardEnvContext.
    if (systemModeOf(ctrl) === "pointer") return this.pointerBlocks(t, prompt);
    if (ctrl.forwardEnvContext === false) return [];
    const block = this.extractContextBlock(prompt);
    if (!block) return [];
    if (!t.lastContextBlock) {
      t.lastContextBlock = block;
      // The time is included only here: OpenCode's <env> is day-granular, and a
      // per-turn clock update would be pure noise.
      const now = new Date();
      // V2's Code Mode catalog lives in the system prompt (which `preset` never sends):
      // without it the agent sees an `execute` tool but not what it can call through it.
      // Sent once; V2 announces later changes itself as a `<system-update>` message.
      const catalog = codeModeSection(systemText(prompt));
      return [{
        type: "text",
        text: `<context>\n${block}\n  Session started: ${now.toLocaleString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})\n</context>`
          + (catalog ? `\n<code_mode_catalog>\n${catalog}\n</code_mode_catalog>` : ""),
      }];
    }
    const prev = new Set(t.lastContextBlock.split("\n").map((l) => l.trim()).filter(Boolean));
    const changed = block.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("<") && !prev.has(l));
    t.lastContextBlock = block;
    if (!changed.length) return [];
    dbg(`context delta (${changed.length} line(s))`);
    return [{ type: "text", text: `<context_update>\n${changed.join("\n")}\n</context_update>` }];
  }

  /** OpenCode can change its tools, instructions or directory between two steps of a tool loop
   *  (an MCP server connects, a skill loads, the operator edits the prompt). The live session takes
   *  a changed tool set before the results go back (the agent re-fetches it first). In `pointer`
   *  mode a changed instruction text rides along as a `<system-update>`; the other modes apply it
   *  from the next turn. A live session cannot move directory: the new one applies to the next.
   *  `hasExtras`: the step carries user messages. Without them a finished prompt (`doneResp`) must
   *  not get a diff: it would start an agent turn nobody asked for; the next user turn sends it.
   *  `stale`: the turn was cancelled while the agent re-fetched; the caller sends nothing. */
  private async applyMidTurnChanges(
    t: TurnState,
    options: LanguageModelV3CallOptions,
    hasExtras: boolean,
  ): Promise<{ toolsChanged: boolean; sysBlocks: any[]; stale?: boolean }> {
    let toolsChanged = false;
    if (options.tools !== undefined) {
      const tools = this.convertTools(options.tools);
      const toolsKey = tools.map((x) => x.name).sort().join(",");
      if (toolsKey !== t.toolsKey) {
        t.host.setTools(tools);
        t.toolsKey = toolsKey;
        const runtime = t.host.hasRuntime;
        const fetched = await t.host.notifyToolsChanged();
        dbg(`tools changed mid-turn (${tools.length}) — refreshed in place${fetched ? "" : runtime ? " — agent did not re-fetch in time" : " — no runtime connected"}`);
        // Cancelled meanwhile: abortTurn ran (it sets `aborted` and drops the controller).
        if (this.sessions.get(t.key) !== t || t.aborted) return { toolsChanged, sysBlocks: [], stale: true };
        toolsChanged = true;
      }
    }
    const po = this.providerOptions(options);
    if (!this.config.cwd && typeof po.ocDirectory === "string" && po.ocDirectory && resolve(po.ocDirectory) !== resolve(t.cwd)) {
      dbg(`working directory changed mid-turn (${t.cwd} → ${po.ocDirectory}) — kept for this session, applies to the next one`);
    }
    let sysBlocks: any[] = [];
    const pointer = t.systemKey.startsWith("pointer:") || systemModeOf(this.effectiveCtrl(options)) === "pointer";
    if (pointer) {
      if (t.lastSystem !== undefined && (hasExtras || !t.doneResp)) sysBlocks = this.pointerBlocks(t, options.prompt);
    } else if (t.systemKey !== "preset" && t.systemKey !== hashText(systemText(options.prompt))) {
      dbg(`operator instructions changed mid-turn — applied from the next turn`);
    }
    return { toolsChanged, sysBlocks };
  }

  /** What OpenCode appended after the results of a continuation, as prompt blocks:
   *  user text verbatim (a steered message, a subagent result, a `<system-update>`), and
   *  any assistant prefill (V2's max-steps notice) as an explicit notice. */
  private midTurnBlocks(t: TurnState, extras: any[]): any[] {
    const blocks: any[] = [];
    for (const m of extras) {
      if (m.role === "user") blocks.push(...this.messageToBlocks(m, false, t));
      else if (m.role === "assistant") {
        const text = (Array.isArray(m.content) ? m.content : [{ type: "text", text: String(m.content ?? "") }])
          .filter((p: any) => p?.type === "text" && String(p.text ?? "").trim())
          .map((p: any) => p.text)
          .join("\n");
        if (text) blocks.push({ type: "text", text: `<notice>\n${text}\n</notice>` });
      }
    }
    return blocks;
  }

  /** Fallback when the agent can't queue a prompt: the extras ride on a tool result. */
  private appendToResult(result: any, blocks: any[]): any {
    const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n");
    const note = { type: "text", text: `<user_message_during_turn>\n${text}\n</user_message_during_turn>` };
    const content = Array.isArray(result?.content) ? result.content : [];
    return { ...(result ?? {}), content: [...content, note] };
  }

  /** The prompt of a request with nothing in it that the agent doesn't have (the same one again, after an error): the
   *  user's messages it ends with, all of them, as the last one may be a plugin's note. In the middle of its work
   *  there may be none, or only such notes: it is told to go on, not asked the turn's question again. */
  private againBlocks(hist: any[]): any[] {
    let from = hist.length;
    while (from > 0 && hist[from - 1].role === "user") from--;
    const blocks = hist.slice(from).flatMap((m) => this.messageToBlocks(m, false, null));
    return !blocks.length || hist[from - 1]?.role === "tool" ? [...blocks, GO_ON] : blocks;
  }

  /** Find the live conversation whose deferred tool-calls/permissions this prompt
   *  answers. Acotado a la conversación actual (`ocSession`/convKey de ESTA llamada):
   *  iterar todas las sesiones cruzaba continuaciones de chats concurrentes. */
  private detectContinuation(
    prompt: LanguageModelV3CallOptions["prompt"],
    options?: LanguageModelV3CallOptions,
  ): Continuation | null {
    let candidates: Array<TurnState | undefined>;
    if (options) {
      const po = this.providerOptions(options);
      candidates = [this.sessions.get(typeof po.ocSession === "string" ? po.ocSession : hashText(firstUserText(prompt)))];
    } else {
      candidates = [...this.sessions.values()];
    }
    const hist = historyOf(prompt);
    for (const t of candidates) {
      if (!t) continue;
      if (t.pendingTools.size === 0 && t.pendingPermissions.size === 0) continue;
      // Last occurrence wins: ids are unique per session now, but a history can still
      // hold an older answer with the same id (pre-0.10 bare `perm_N`).
      const found = new Map<string, { toolCallId: string; result: unknown; output: any }>();
      let lastResultAt = -1;
      hist.forEach((msg, idx) => {
        if (msg.role !== "tool" && msg.role !== "assistant") return;
        for (const part of (msg as any).content as any[]) {
          if (part?.type === "tool-result" && (t.pendingTools.has(part.toolCallId) || t.pendingPermissions.has(part.toolCallId))) {
            found.set(part.toolCallId, { toolCallId: part.toolCallId, result: this.toMcpResult(part.output), output: part.output });
            lastResultAt = idx;
          }
        }
      });
      if (!found.size) continue;
      const results = [...found.values()];
      const extras = this.imagesToResult(t, results, hist.slice(lastResultAt + 1));
      return {
        t,
        results,
        lastResultAt,
        extras,
        aborted: results.some((r) => isInterrupted(r.output)),
      };
    }
    return null;
  }

  /** The images the tools of a step returned (see `toolFiles`) go into its last result; OpenCode doesn't say whose they
   *  are. Claude Code presents a message that arrives in the middle of a turn as one the user sent. What a result can't
   *  carry (a PDF) still goes in one. Returns what follows the results without what was moved. */
  private imagesToResult(t: TurnState, results: Array<{ toolCallId: string; result: unknown }>, after: any[]): any[] {
    const files = toolFiles(after[0]);
    const last = results.filter((r) => !t.pendingPermissions.has(r.toolCallId)).at(-1);
    if (!files || !last) return after;
    const images: any[] = [], rest: any[] = [];
    for (const p of files) {
      const data = /^image\/(png|jpeg|gif|webp)$/.test(p.mediaType ?? "") ? this.toBase64(p.data) : null;
      if (data) images.push({ type: "image", data, mimeType: p.mediaType });
      else rest.push(p);
    }
    if (!images.length) return after;
    const { content, ...result } = last.result as { content: any[] };
    last.result = { ...result, content: [...content.filter((c) => rest.length || c.text !== FILES_ASIDE), ...images] };
    return rest.length ? [{ ...after[0], content: [after[0].content[0], ...rest] }, ...after.slice(1)] : after.slice(1);
  }

  private isErrorOutput(output: any): boolean {
    return isErrorToolOutput(output);
  }

  private outputToText(output: any): string {
    return toolOutputText(output);
  }

  /** OpenCode tool output → MCP CallToolResult. Structured content (images from a
   *  `read`, mixed blocks) is mapped through rather than flattened to a string, so
   *  the agent sees what OpenCode actually returned. */
  private toMcpResult(output: any): unknown {
    const isErr = isErrorToolOutput(output);
    if (output?.type === "content" && Array.isArray(output.value)) {
      const content = output.value
        .map((c: any) => {
          if (c?.type === "text") return { type: "text", text: String(c.text ?? "") };
          const data = c?.data ?? c?.value, mimeType = c?.mediaType ?? c?.mimeType;
          if (["media", "image", "image-data"].includes(c?.type) && typeof data === "string") return { type: "image", data, mimeType: mimeType ?? "image/png" };
          // Any other file: said, not dropped.
          return c?.type ? { type: "text", text: `[${[c.filename, mimeType ?? c.type].filter(Boolean).join(", ")}: a file this tool returned, which can't be shown here]` } : null;
        })
        .filter(Boolean);
      if (content.length) return { content, ...(isErr ? { isError: true } : {}) };
    }
    return { content: [{ type: "text", text: this.outputToText(output) }], ...(isErr ? { isError: true } : {}) };
  }
}

/** One OpenCode model served by a shared orchestrator. Every model of the provider
 *  talks to the SAME agent process and session map: switching opus ↔ sonnet mid-
 *  conversation is a `session/set_model` on the live session, not a second process
 *  resuming a session that is still open in the first one. */
export class ACPModelView implements LanguageModelV3 {
  readonly specificationVersion = "v3" as const;
  readonly provider = "acp";
  readonly supportedUrls: Record<string, RegExp[]> = {};

  constructor(private readonly core: ACPOrchestratorModel, readonly modelId: string) {}

  doStream(options: LanguageModelV3CallOptions) {
    return this.core.doStream(options, this.modelId);
  }

  async doGenerate(options: LanguageModelV3CallOptions): Promise<LanguageModelV3GenerateResult> {
    const { stream } = await this.doStream(options);
    return collectGenerate(stream);
  }
}
