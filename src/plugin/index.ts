import { Agent, Model, Plugin, Provider } from "@opencode/plugin";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";
import { discoverAgent, type DiscoveredAgent, type DiscoveredModel } from "./discover.js";
import { loadAnthropicCatalog } from "./catalog.js";
import { buildModelsInfo } from "./catalog-info.js";
import { readCacheKeyed, readCacheEntry, readCacheKeyedStale, readCacheEntryStale, writeCache, writeCacheEntry, updateCacheEntry } from "./cache.js";
import { getLink, clearLink, listLinks, setImportedLink } from "./sessions.js";
import { renderSessions, selectRows, type SessionRow } from "./sessions-command.js";
import { renderRestart } from "./restart-command.js";
import { effectiveWindows } from "./context-windows.js";
import { KNOWN_MODELS_FILE, agentListeners, rememberModels, withKnownModels, type KnownModels } from "./known-models.js";
import { BRIDGE_NOTICE } from "../provider/history.js";
import { selectImport, renderImportList, buildTranscript, renderImported, importDescription } from "./session-import.js";
import { listAgentSessions, replayAgentSession } from "./acp-sessions.js";
import { publishAgentRules } from "./bridge-rules.js";
import { claudeAgentDefs, exclusiveMode, pairTarget, subagentDecision, isProviderModel, refString, type ModelRef, type PairingState } from "./pairing.js";
import { agentFiles, listingState, workingDirectory, resolveClaudeAgents, type ClaudeAgentDef, type ListedAgent } from "./claude-agents.js";
import { buildClaudeCodeOptions, claudeConfigDirOf, listingSources } from "../acp/claude-config.js";
import { detectClaudeExecutable } from "../provider/factory.js";
import { contextWindowListeners, liveOrchestrators, modelSwitchListeners, type ModelSwitch } from "../provider/model.js";

import { logger } from "../log.js";
import { compatibilityWarnings, duplicateWarning } from "./compat.js";
import { applyMemoryAccess, claudeConfigRoot, type MemoryEvaluation } from "./memory-access.js";
import { rewriteEnvironment } from "./environment.js";

const log = logger("acp-plugin");
const dbg = log.dbg;
const DISCOVERY_TTL = 60 * 60 * 1000; // 1h

/** Registro del provider en vuelo por providerId: si la config recarga dos veces
 *  en paralelo, la segunda reutiliza la promesa en vez de correr check+add en carrera. */
const providerRegisterInflight = new Map<string, Promise<unknown>>();

/** Descubrimiento en vuelo por modelKey + listingKey: con muchas instancias del plugin
 *  cargando a la vez, comparten un solo spawn en vez de lanzar una tormenta de agentes. */
const discoveryInflight = new Map<string, Promise<{ models: DiscoveredAgent; agents: ListedAgent[] }>>();
/** An answer's models: none if there is no answer, or it is not one. */
const modelsOf = (agent: DiscoveredAgent | null): DiscoveredModel[] =>
  (Array.isArray(agent?.models) ? agent.models.filter((m) => typeof m?.id === "string") : []);
/** To compare two lists: Claude Code's answers alternate the order, and OpenCode sorts the models itself. */
const inAnyOrder = (models: Model.Info[]) => JSON.stringify([...models].sort((a, b) => (a.id < b.id ? -1 : 1)));
/** A model in use is noted as such once a day. */
const NOTE_USE_MS = 24 * 60 * 60 * 1000;
/** Wait after a learned window before reloading the models (several sessions finish at once). */
const WINDOWS_RELOAD_MS = 2_000;

/** Single-flight: una sola ejecución por key mientras está en vuelo; al asentarse se libera. */
function singleFlight<T>(map: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const p = run().finally(() => {
    if (map.get(key) === p) map.delete(key);
  });
  map.set(key, p);
  return p;
}

function hash(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h) ^ s.charCodeAt(i);
  return (h >>> 0).toString(36);
}

function isPlainObject(v: any): v is Record<string, any> {
  return v != null && typeof v === "object" && !Array.isArray(v);
}

/** Clon profundo de valores (arrays / plain objects recursivos; escalares tal cual). */
function cloneValue<T>(v: T): T {
  if (Array.isArray(v)) return v.map(cloneValue) as T;
  if (isPlainObject(v)) {
    const o: Record<string, any> = {};
    for (const k of Object.keys(v)) o[k] = cloneValue((v as any)[k]);
    return o as T;
  }
  return v;
}

/** Deep merge where `override` wins (arrays/scalars replace; plain objects recurse).
 *  Clona la estructura fusionada para no compartir referencias anidadas con `base`. */
function deepMerge(base: any, override: any): any {
  if (!isPlainObject(base) || !isPlainObject(override)) return cloneValue(override);
  const out: Record<string, any> = cloneValue(base);
  for (const k of Object.keys(override)) {
    out[k] = k in base ? deepMerge(base[k], override[k]) : cloneValue(override[k]);
  }
  return out;
}

/** Resolve the module spec OpenCode should load the provider factory from. */
function resolveNpmSpec(override?: string): string {
  if (override) return override;
  const here = fileURLToPath(import.meta.url); // <root>/dist/plugin/index.js
  // Pinned to THIS package's version: OpenCode installs an unversioned spec once, into
  // `<pkg>@latest`, and never refreshes it — the provider stayed on that old copy while
  // the plugin itself was upgraded.
  if (here.includes("/node_modules/opencode-claude-code-acpbridge/")) {
    const version = ownVersion(here);
    return version ? `opencode-claude-code-acpbridge@${version}` : "opencode-claude-code-acpbridge";
  }
  // dev / local install → the built entrypoint (importable from both Bun and Node,
  // unlike the package directory which only Bun resolves)
  return `file://${join(dirname(here), "..", "index.js")}`;
}

/** `version` of the package `here` belongs to (`<root>/dist/plugin/index.js`). */
function ownVersion(here: string): string | undefined {
  try {
    return JSON.parse(readFileSync(join(dirname(here), "..", "..", "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

/** Strip plugin-only keys; the rest are the provider/agent options passed to the factory. */
function providerOptions(opts: Record<string, any>): Record<string, any> {
  const { name: _n, npm: _npm, providerId: _p, models: _m, agents: _a, agentModel: _am, pairModels: _pm, memoryAccess: _ma, stripEnvironment: _se, claudeAgents: _ca, contextWindows: _cw, followModelSwitch: _fs, titleFromModel: _tm, ...rest } = opts;
  return rest;
}

/** Native feature set shared by the Claude Code agents ("clean brain" + the reactivated
 *  native capabilities, all permission-bridged to OpenCode). Two ways to delegate:
 *  Claude Code's own `Task` (`nativeSubagents`; also exposes the user's ~/.claude/agents,
 *  loaded through `settingSources: user`) and OpenCode's `subagent` tool, whose child
 *  sessions stay visible and continuable by ANY model — the preferred one for real work,
 *  since the user switches between this provider and others mid-session (descriptions
 *  steer the agent). IDENTICAL for every agent on purpose: they differ ONLY in the initial
 *  session mode, so a plan session can never end up half-restricted. */
const NATIVE_BASE: Record<string, any> = {
  allowedTools: ["mcp__host"], // host tools don't double-prompt (it owns them)
  // Common native tools are covered by OpenCode → disable them so the agent doesn't try
  // (and "approve") a native Bash/Write/… it can't actually run; it uses mcp__host__* (OpenCode's tools) instead.
  // Native Read too: what it reads never reaches OpenCode's history, so after a switch to
  // another model that content is gone. OpenCode V2's `read` handles images/PDF itself.
  disallowedTools: ["Bash", "Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "WebFetch", "TodoWrite"],
  resourceSearch: true,    // ListMcpResources / ReadMcpResource (superior to OpenCode)
  nativeSubagents: true,   // Task: native subagents that delegate to OpenCode's tools
  // Gap tools OpenCode doesn't cover, plus the two that make plan mode work at all:
  // ExitPlanMode (without it a plan-mode session has NO way out) and WebSearch.
  nativeTools: ["NotebookEdit", "ExitPlanMode", "WebSearch"],
  projectMemory: true,     // CLAUDE.md/AGENTS.md (verified: keeps subscription)
  nativeSkills: true,      // ~/.claude/skills, hooks disabled (verified: keeps subscription)
};

/** Agent profiles of exclusive mode (`claude`, `claude-plan`) + Claude native options. V2's
 *  `Agent.Info` has no `options` field, so these travel to the provider per call through
 *  the `context` hook (merged with `options.agents.<name>.options`). */
export function agentDefs(opts: Record<string, any>): Record<string, any> {
  if (opts.agents && opts.agents !== true && isPlainObject(opts.agents)) return opts.agents;
  if (opts.agents && opts.agents !== true && !isPlainObject(opts.agents)) {
    dbg("invalid agents config — using defaults");
  }
  return claudeAgentDefs(opts.agentModel ?? "default", NATIVE_BASE);
}

/** Rules every agent of this bridge gets: `question` where the agent has that tool, and no
 *  context-pruning `compress`. */
function bridgeRules(item: any): void {
  const questionRule = { action: "question", resource: "*", effect: "allow" } as const;
  // Solo tiene sentido permitir `question` si la tool existe en el agente.
  if (hasQuestionTool(item) && !item.permissions.some((r: any) => r.action === "question" && r.resource === "*")) {
    item.permissions.push(questionRule);
  }
  // Context-pruning plugins (opencode-dcp) rewrite OpenCode's copy of the
  // history: `compress` swaps ranges for summaries and the plugin tags every
  // message. The Claude Code session keeps its own context, so that saves
  // nothing — it only makes the history diverge and forces a cold replay.
  // Denying the action removes the tool and, in DCP, the tagging with it.
  if (!item.permissions.some((r: any) => r.action === "compress")) {
    item.permissions.push({ action: "compress", resource: "*", effect: "deny" });
  }
}

/** Agent ids of the exclusive mode of earlier versions (one per session mode). */
const RETIRED_AGENT = /^claude-(default|acceptedits|auto|dontask|bypasspermissions)$/;

/** Custom agents this plugin created (by id), per OpenCode location: a reload of the same location
 *  updates them instead of finding them "taken", and another project's agents are never touched. */
const ownAgentsByLocation = new Map<string, Set<string>>();
/** The explicit `agents` record's `options.mode` note is logged once per process. */
let modeIgnoredNoted = false;

/** `Model.Ref` for an agent: `"default"` → `<provider>/default`, a full ref passes through. */
function modelRef(value: any, providerID: string, variant?: string) {
  const ref =
    typeof value === "string"
      ? Model.Ref.parse(value.includes("/") || value.includes("#") ? value : `${providerID}/${value}`)
      : value;
  return { ...ref, ...(variant && !ref.variant ? { variant: Model.VariantID.make(variant) } : {}) };
}

/**
 * OpenCode plugin half. Minimal config is enough:
 *
 *   "plugins": [{ "package": "opencode-claude-code-acpbridge",
 *                 "options": { "command": "claude-agent-acp" } }]
 *
 * It discovers the agent's models (cached), pulls their metadata from models.dev,
 * registers the `acp` provider with the populated `Model.Info[]`, injects the
 * `claude` and `claude-plan` agents in `preset` mode (and pairs the provider's models
 * with them), imports your Claude Code agents as subagents, and bridges every
 * per-request value (session link, agent options) through the `context` hook.
 */
/** ¿Está la tool `question` en el set de tools del agente? Soporta array / Set /
 *  Record (según cómo OpenCode lo haya convertido); sin info se asume que sí
 *  para conservar el comportamiento actual. */
function hasQuestionTool(item: any): boolean {
  const t = (item as any)?.tools;
  if (t == null) return true;
  if (Array.isArray(t)) return (t as any[]).includes("question");
  if (t instanceof Set) return (t as Set<unknown>).has("question");
  if (typeof t === "object") {
    if ("question" in t) return !!(t as any).question;
    return true;
  }
  return true;
}

/** A session title from the first user message: first meaningful line, quotes and
 *  markup stripped, cut on a word boundary. */
/** The user's text inside OpenCode's title prompt (core session/title.ts): the first message in
 *  `<message>…</message>`, or — when a longer conversation is retitled — `<conversation>…</conversation>`
 *  with "User: …" turns, of which the latest one (a title should differ from the current one).
 *  Text without that framing is returned as it is. */
export function titleSource(text: string): string {
  const conv = text.match(/<conversation>\n?([\s\S]*?)\n?<\/conversation>/);
  if (conv) {
    const body = conv[1];
    // Turns only after the "Recent conversation:" marker (the pasted original request may itself
    // contain "User: " lines); the first one follows the marker's own line break.
    const at = body.indexOf("\n\nRecent conversation:\n");
    if (at >= 0) {
      const recent = body.slice(at + "\n\nRecent conversation:\n".length);
      const users = [...recent.matchAll(/(?:^|\n\n)User: ([\s\S]*?)(?=\n\n(?:User|Assistant): |$)/g)].map((m) => m[1]);
      if (users.length) return users[users.length - 1];
    }
    const original = body.match(/Original request:\n([\s\S]*?)(?:\n\nRecent conversation:|$)/);
    return original ? original[1] : body;
  }
  const msg = text.match(/<message>\n?([\s\S]*?)\n?<\/message>/);
  return msg ? msg[1] : text;
}

export function titleFrom(messages: readonly any[]): string | undefined {
  const first = messages.find((m) => m?.role === "user");
  if (!first) return undefined;
  const parts = typeof first.content === "string" ? [first.content] : (first.content ?? []).filter((p: any) => p?.type === "text").map((p: any) => p.text);
  const line = titleSource(String(parts.join("\n")))
    .replace(/<[^>]+>[\s\S]*?<\/[^>]+>/g, " ")
    .split("\n")
    .map((l) => l.replace(/^["'`\s#>*-]+|["'`\s]+$/g, "").trim())
    .find((l) => l.length > 2);
  if (!line) return undefined;
  if (line.length <= 60) return line;
  const cut = line.slice(0, 60);
  return `${cut.slice(0, cut.lastIndexOf(" ") > 30 ? cut.lastIndexOf(" ") : 60)}…`;
}

const PLUGIN_ID = "opencode-claude-code-acpbridge";
/** OpenCode resolves the whole plugin list after setups start: look for a dropped
 *  duplicate of this plugin once it has settled. */
const DUPLICATE_CHECK_MS = 15_000;

export const ACPPlugin = Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    const opts = (ctx.options ?? {}) as Record<string, any>;
    const providerId: string = opts.providerId ?? "acp";
    // The OpenCode location this instance serves (one instance per project/directory). Its directory is
    // the project's, unlike the server process' cwd, and it scopes the permission rules this instance
    // publishes: two projects may configure the same agent id differently.
    const locationDir: string | undefined = (ctx as any).location?.directory ? String((ctx as any).location.directory) : undefined;
    const rulesScope = locationDir;
    const locationKey = locationDir ?? "";
    let ownAgents = ownAgentsByLocation.get(locationKey);
    if (!ownAgents) ownAgentsByLocation.set(locationKey, (ownAgents = new Set<string>()));
    let windowsTransform: { dispose(): Promise<void> } | undefined;
    let disposed = false;
    let stopWindows: (() => void) | undefined;
    let stopFollowing: (() => void) | undefined;
    let stopListing: (() => void) | undefined;
    const agentOptions = new Map<string, Record<string, any>>();
    // Model ↔ agent pairing (see pairing.ts). Off with `pairModels: false`, and inert
    // until our agents are registered (a manually declared provider has none).
    const pairing: PairingState = { providerID: providerId, agentModels: new Map(), acpAgents: new Set() };
    // Exclusive (`systemPromptMode: "preset"`) only: outside it OpenCode's prompt reaches Claude and
    // any agent may use the provider, so pairing stays inert.
    const exclusive = exclusiveMode(opts.claudeCode ?? {});
    const pairingOn = () => exclusive && opts.pairModels !== false && pairing.acpAgents.size > 0;
    if (!exclusive && !modeIgnoredNoted && isPlainObject(opts.agents)
      && Object.values(opts.agents).some((a: any) => isPlainObject(a?.options) && "mode" in a.options)) {
      modeIgnoredNoted = true;
      log.note("agents: options.mode is ignored outside preset mode: every request runs in the default session mode");
    }

    if (!opts.command && !process.env.ACP_COMMAND) {
      dbg("no `command` in plugin options — skipping auto-register (declare the provider manually)");
    } else {
      try {
        const command = opts.command ?? process.env.ACP_COMMAND;
        // Resolve the native Claude binary the same way the provider factory does,
        // so the ephemeral discovery agent can find it under a minimal config.
        const claudeExecutable = opts.claudeExecutable ?? process.env.CLAUDE_CODE_EXECUTABLE ?? detectClaudeExecutable();
        const discOpts = { ...providerOptions(opts), command, claudeExecutable };
        // Models, modes and caps do not depend on the project: one cache slot for them. The custom agents
        // may (the project's `.claude/agents`): their listing is cached per set of inputs, and re-run when
        // the inputs' mtimes change (see listingState).
        const claudeCtrl = opts.claudeCode ?? {};
        const listCustomAgents = opts.claudeAgents !== false;
        // The project's directory: the server process may have been started anywhere.
        const cwd = workingDirectory(opts.cwd ?? locationDir ?? process.cwd());
        const configDir = claudeConfigDirOf(claudeCtrl, opts.env);
        const sources = listingSources(claudeCtrl);
        // Which models the agent offers depends on the backend too (a gateway's base URL, the plugin's env).
        const baseUrl = opts.env?.ANTHROPIC_BASE_URL ?? process.env.ANTHROPIC_BASE_URL;
        const modelKey = hash(JSON.stringify({
          c: command, a: opts.args, cd: configDir, ce: claudeExecutable, v: 3,
          b: baseUrl,
          e: isPlainObject(opts.env) && Object.keys(opts.env).length ? opts.env : undefined,
        }));
        const listing = listCustomAgents ? listingState(configDir, cwd, sources) : undefined;
        const listingKey = listing ? hash(JSON.stringify({ c: command, a: opts.args, ce: claudeExecutable, s: listing.stamp, v: 3 })) : undefined;
        // What is learned about the account's models, whoever asks for them and how.
        const accountKey = hash(JSON.stringify({ cd: configDir, b: baseUrl, v: 1 }));
        let discovered = readCacheKeyed<DiscoveredAgent>("discovery.json", DISCOVERY_TTL, modelKey);
        // A model that Claude Code listed or ran lately stays although its last list leaves it out (see
        // known-models.ts). A gateway's list is its administrator's: it is taken as it is.
        const recall = () => (baseUrl ? null : readCacheEntryStale<KnownModels>(KNOWN_MODELS_FILE, accountKey));
        const remember = (seen: DiscoveredModel[]) => (baseUrl ? null : updateCacheEntry<KnownModels>(KNOWN_MODELS_FILE, accountKey, (prev) => rememberModels(prev, seen)));
        // What earlier versions left of them: the last list, and the context window of each model that ran.
        const fromBefore = () => [
          ...Object.keys(readCacheEntryStale<Record<string, number>>("context-windows.json", accountKey) ?? {}).map((id) => ({ id })),
          ...modelsOf(readCacheKeyedStale<DiscoveredAgent>("discovery.json", modelKey)),
        ];
        let knownModels = recall() ?? remember(fromBefore());
        const onTurn = (id: string) => {
          const known = knownModels?.[id];
          if (known && Date.now() - known.seen > NOTE_USE_MS) knownModels = remember([{ ...known, id }]);
        };
        // Every answer about the agent's models, whichever open project asked for it. One without any says
        // nothing about those in use.
        let relist: (() => void) | undefined;
        const onAgent = (key: string, agent: DiscoveredAgent) => {
          if (key !== modelKey || !modelsOf(agent).length) return;
          [discovered, knownModels] = [agent, recall()];
          relist?.();
        };
        contextWindowListeners().add(onTurn);
        agentListeners().add(onAgent);
        stopListing = () => { contextWindowListeners().delete(onTurn); agentListeners().delete(onAgent); };
        let listed: ListedAgent[] | null = listingKey ? readCacheEntry<ListedAgent[]>("custom-agents.json", DISCOVERY_TTL, listingKey) : [];
        // One discovery for every instance that would get the same answer (single flight). It runs in the
        // project's folder: that is where the agent looks for the project's own agents.
        const discoverNow = () => singleFlight(discoveryInflight, `${modelKey}\0${listingKey ?? ""}`, async () => {
          const { customAgents: agents = [], ...models } = await discoverAgent({ ...discOpts, cwd, listCustomAgents } as any);
          writeCache("discovery.json", models, modelKey);
          if (listingKey) writeCacheEntry("custom-agents.json", listingKey, agents);
          remember(modelsOf(models));
          for (const tell of [...agentListeners()]) {
            try { tell(modelKey, models); } catch (e) { dbg(`models not updated: ${e instanceof Error ? e.message : String(e)}`); }
          }
          return { models, agents };
        });
        // A discovery spawns the agent (seconds), and OpenCode lists a location's models only once every
        // plugin has set up: an expired entry is still the last known agent, so the provider registers
        // with it now, and its models change when the refreshed one comes (`relist`).
        if (discovered && listed) dbg("discovery from cache");
        else {
          const known = discovered ?? readCacheKeyedStale<DiscoveredAgent>("discovery.json", modelKey);
          const knownAgents = listed ?? (listingKey ? readCacheEntryStale<ListedAgent[]>("custom-agents.json", listingKey) : null);
          const refresh = discoverNow();
          if (known && knownAgents) {
            dbg("discovery from an expired cache — refreshing it in the background");
            [discovered, listed] = [known, knownAgents];
            refresh.catch((e) => dbg(`background discovery failed: ${e instanceof Error ? e.message : String(e)}`));
          } else {
            try {
              const fresh = await refresh;
              [discovered, listed] = [fresh.models, fresh.agents];
            } catch (e) {
              // Discovery failed: keep the provider with the last known models even if expired.
              [discovered, listed] = [known, knownAgents];
              dbg(`discovery failed${known ? " — using stale cache" : ""}: ${e instanceof Error ? e.message : String(e)}`);
            }
          }
        }
        if (listed === null) listed = [];
        for (const warning of compatibilityWarnings({ opencode: ctx.app?.version, agent: discovered?.agentVersion }))
          log.note(`compat: ${warning}`);

        const catalog = await loadAnthropicCatalog();
        const modelsNow = () => {
          const offered = modelsOf(discovered);
          const all = withKnownModels(offered.length ? offered : [{ id: "default", name: "Claude Code (ACP)" }], knownModels);
          return buildModelsInfo(all, discovered?.promptCaps ?? {}, catalog, providerId);
        };
        let models = modelsNow();
        const npmSpec = resolveNpmSpec(opts.npm);

        // The provider no longer comes from `provider.<id>` in config (V2 resolves
        // packages through `aisdk:<spec>`): the plugin registers it directly.
        // Guard contra reloads paralelos: el check `get` + `add` no es atómico,
        // así que se memoiza la promesa en vuelo por providerId y se reutiliza.
        // Per location: each one has its own provider registry, and a second project loading while the
        // first registers must still register its own.
        const inflightKey = `${providerId}\0${locationKey}`;
        let registering = providerRegisterInflight.get(inflightKey);
        if (!registering) {
          const fresh = ctx.provider.transform((editor) => {
            if (editor.get(providerId)) {
              dbg(`provider '${providerId}' already declared — keeping the existing definition`);
              return;
            }
            editor.add({
              info: {
                ...Provider.Info.empty(Provider.ID.make(providerId)),
                name: opts.name ?? "Claude Code (ACP)",
                activation: "enabled",
                package: `aisdk:${npmSpec}`,
                settings: { ...discOpts },
              },
              models,
            });
          });
          providerRegisterInflight.set(inflightKey, fresh);
          // Solo se memoiza mientras está en vuelo: al asentarse se libera para
          // que la próxima recarga (secuencial) use su propio `ctx`.
          const done = () => {
            if (providerRegisterInflight.get(inflightKey) === fresh) providerRegisterInflight.delete(inflightKey);
          };
          fresh.then(done, done);
          registering = fresh;
        }
        await registering;
        dbg(`auto-registered provider '${providerId}' (aisdk:${npmSpec}) — models: ${models.map((m) => m.id).join(", ")}`);
        // An answer that changes the list (this instance's refresh, or another project's) applies at once.
        relist = () => {
          const next = modelsNow();
          if (disposed || inAnyOrder(next) === inAnyOrder(models)) return;
          const [had, has] = [models, next].map((list) => list.map((m) => String(m.id)));
          const changes = [...has.filter((id) => !had.includes(id)).map((id) => `+${id}`), ...had.filter((id) => !has.includes(id)).map((id) => `-${id}`)];
          models = next;
          log.note(`models of '${providerId}' changed: ${changes.join(", ") || "what an alias stands for"}`);
          Promise.resolve(ctx.provider.reload?.()).catch((e) => dbg(`provider reload failed: ${e instanceof Error ? e.message : String(e)}`));
        };
        relist();

        // The real context window of each model (`contextWindows`, default on): the one Claude Code
        // used in this account's last finished turn on that model, not models.dev's figure (`haiku`
        // runs with 1M where models.dev says 200k). OpenCode compacts and shows usage against it.
        // Applied by a model transform; a newly learned value reloads the models.
        if (opts.contextWindows !== false && ctx.model?.transform) {
          let learned = readCacheEntryStale<Record<string, number>>("context-windows.json", accountKey) ?? {};
          let windows = effectiveWindows(learned, opts.contextWindows);
          // What OpenCode has without the plugin's figure: a learned window equal to it needs no reload.
          // Not what the model was registered with: OpenCode caps Claude models itself (432k in 2.6.7).
          const inEffect = new Map<string, number>();
          windowsTransform = await ctx.model.transform((editor) => {
            for (const id of models.map((m) => String(m.id))) {
              const model: any = editor.get(providerId, id);
              if (!model) continue;
              inEffect.set(id, Number(model.limit?.context) || 0);
              const size = windows[id];
              if (size) editor.update(providerId, id, (m) => { m.limit = { ...m.limit, context: size } as any; });
            }
          });
          let reloadTimer: ReturnType<typeof setTimeout> | undefined;
          const onWindow = (modelId: string, size: number) => {
            if (disposed || !models.some((m) => String(m.id) === modelId) || !(size > 0)) return;
            // Merged into what is on disk now: every OpenCode process (and plugin instance) learns too,
            // and a stale in-memory copy must not overwrite what the others wrote.
            if (learned[modelId] !== size) {
              learned = updateCacheEntry<Record<string, number>>("context-windows.json", accountKey, (prev) => ({ ...(prev ?? {}), [modelId]: size }));
            }
            const next = effectiveWindows(learned, opts.contextWindows);
            const before = windows[modelId] ?? inEffect.get(modelId);
            windows = next;
            if (next[modelId] === before) return;
            log.note(`context window of ${providerId}/${modelId}: ${size} tokens (reported by Claude Code)`);
            clearTimeout(reloadTimer);
            reloadTimer = setTimeout(() => {
              if (!disposed) Promise.resolve(ctx.model.reload?.()).catch((e) => dbg(`model reload failed: ${e instanceof Error ? e.message : String(e)}`));
            }, WINDOWS_RELOAD_MS);
            reloadTimer.unref?.();
          };
          contextWindowListeners().add(onWindow);
          stopWindows = () => { clearTimeout(reloadTimer); contextWindowListeners().delete(onWindow); };
        }

        // Claude Code can leave a session's model by itself (`followModelSwitch`, default on): its
        // safeguards decline a request and it goes on with a fallback for the rest of the session. The
        // OpenCode session is moved to the model that really runs, so the picker, the prompt's "Your
        // Model", the costs and the context window are that one's. Only from the model it left: one
        // picked meanwhile is the user's.
        if (opts.followModelSwitch !== false) {
          const follow = async ({ sessionID, from, to }: ModelSwitch): Promise<boolean> => {
            const target = models.find((m) => String(m.id) === to);
            if (disposed || !target) return false;
            const current: any = (await ctx.session.get({ sessionID: sessionID as any }))?.model;
            if (current && (String(current.providerID) !== providerId || String(current.id) !== from)) return false;
            const variant = current?.variant && target.variants?.some((v) => String(v.id) === String(current.variant)) ? String(current.variant) : undefined;
            const model = refString({ providerID: providerId, id: to, ...(variant ? { variant } : {}) });
            await ctx.session.switchModel({ sessionID: sessionID as any, model: Model.Ref.parse(model) });
            log.note(`session ${sessionID} moved from ${providerId}/${from} to ${model}: Claude Code switched models by itself`);
            return true;
          };
          modelSwitchListeners().add(follow);
          stopFollowing = () => modelSwitchListeners().delete(follow);
        }

        // The user's Claude Code agents (`claudeAgents`, default on): the ones the agent lists, read
        // from the same config dir the agent uses. Registered as subagents in every prompt mode.
        const custom: { agents: ClaudeAgentDef[]; missing: string[] } = listCustomAgents && listed.length
          ? resolveClaudeAgents(listed, { files: agentFiles({ configDir, cwd, sources }), plugins: listing?.plugins ?? [] })
          : { agents: [], missing: [] };
        for (const name of custom.missing) log.note(`claude agent "${name}" not imported: no .md file found (user/project agents, or the agents/ of an installed plugin)`);
        // Exclusive: `claude` and `claude-plan`. Otherwise no mode agents; only an explicit `agents` record.
        const defs: Record<string, any> = opts.agents === false ? {} : exclusive || isPlainObject(opts.agents) ? agentDefs(opts) : {};
        if (opts.agents !== false || custom.agents.length) {
          await ctx.agent.transform((editor) => {
            for (const [name, raw] of Object.entries(defs)) {
              const def = raw as any;
              const user = isPlainObject(opts.agents) ? opts.agents[name] : undefined;
              // Claude options of this agent. A user `options.agents` record REPLACES the
              // built-in set (defs === opts.agents), so nothing is merged over NATIVE_BASE here;
              // tweaks to the built-in agents belong in OpenCode's own `agents` section.
              agentOptions.set(name, deepMerge(def.options ?? {}, isPlainObject(user) ? user.options ?? {} : {}));
              // A `model` the user already declared (config/other plugin) wins: only
              // fill the field when it is missing, so the transform stays idempotent.
              const model = modelRef(
                (isPlainObject(user) && user.model) || def.model || "default",
                providerId,
                def.variant,
              );
              const description = (isPlainObject(user) && user.description) || def.description;
              editor.update(name, (item) => {
                if (def.name) item.name = Agent.Name.make(def.name);
                if (description && !item.description) item.description = description;
                if (!item.model) item.model = model;
                bridgeRules(item);
                // Publish the rules the permission bridge evaluates against (the
                // user's `permissions` included). `action:"*"` defaults are ignored
                // at evaluation time — see bridge-rules.ts.
                publishAgentRules(name, item.permissions, rulesScope);
              });
            }
            // The user's Claude Code agents: subagents with their own prompt and no model, so they
            // inherit like any OpenCode subagent (in exclusive mode the subagent hook keeps them off the provider).
            // An id this plugin created before (a reload) is updated; one someone else owns is never overridden.
            for (const def of custom.agents) {
              if (editor.get(def.name) && !ownAgents.has(def.name)) {
                log.note(`claude agent "${def.claudeName}" not imported: an agent with the id "${def.name}" already exists`);
                continue;
              }
              editor.update(def.name, (item) => {
                item.name = Agent.Name.make(def.name);
                item.mode = "subagent";
                item.description = def.description;
                item.system = def.prompt;
                bridgeRules(item);
              });
              ownAgents.add(def.name);
            }
            // Agents this plugin created earlier that the user no longer has: removed.
            for (const id of [...ownAgents]) {
              if (custom.agents.some((def) => def.name === id)) continue;
              editor.remove(id);
              ownAgents.delete(id);
            }
            // Any agent can run on this provider (a subagent inherits its parent's
            // model), so the bridge needs every agent's rules — not just ours.
            const agentModels = new Map<string, ModelRef | undefined>();
            for (const item of editor.list()) {
              if (!(String(item.id) in defs)) publishAgentRules(String(item.id), item.permissions, rulesScope);
              agentModels.set(String(item.id), item.model ? { ...item.model, providerID: String(item.model.providerID), id: String(item.model.id) } as ModelRef : undefined);
            }
            pairing.agentModels = agentModels;
            // Exclusive: ours, plus any agent the user configured with one of the provider's models.
            // Otherwise (and with `agents: false`) pairing is inert.
            pairing.acpAgents = exclusive && opts.agents !== false
              ? new Set([
                ...Object.keys(defs),
                ...[...agentModels].filter(([, m]) => isProviderModel(m, providerId)).map(([id]) => id),
              ])
              : new Set();
            // Agents of an older version the user still references on the provider: say so once.
            const retired = [...agentModels]
              .filter(([id]) => RETIRED_AGENT.test(id) && !(id in defs))
              .map(([id]) => id);
            if (retired.length) log.note(`agents ${retired.join(", ")} are no longer created by this plugin version: in preset mode use \`claude\` (or \`claude-plan\`); otherwise configure a Claude Code agent of your own`);
          });
          dbg(`agents registered: ${Object.keys(defs).join(", ") || "none"}; claude agents: ${custom.agents.map((a) => a.name).join(", ") || "none"}`);
        }
      } catch (e) {
        // Never break OpenCode boot: log and continue (the user can still declare
        // the provider manually, and the hooks below stay registered).
        dbg(`auto-register failed: ${e instanceof Error ? e.stack || e.message : String(e)}`);
      }
    }

    // Session link + agent options → the provider. V2 passes NO provider options
    // from config, so everything the model needs per call is injected here
    // (`SessionRequestOptions`: generation keys stay typed, the rest becomes
    // `providerOptions.<providerID>`).
    // The same per-call options go with the auxiliary calls too: without them a
    // compaction request reached the provider anonymous and was served by a cold,
    // throwaway session replaying the whole history.
    // Directory of each OpenCode session: Claude Code works there. Fixed for a session,
    // and looked up once (the hook fires on every step).
    const directories = new Map<string, string | undefined>();
    const directoryOf = async (sessionID: string): Promise<string | undefined> => {
      if (directories.has(sessionID)) return directories.get(sessionID);
      let dir: string | undefined;
      try {
        const session: any = await ctx.session.get({ sessionID: sessionID as any });
        const root = session?.location?.directory ? String(session.location.directory) : undefined;
        dir = root && session?.subpath ? join(root, String(session.subpath)) : root;
      } catch (e) {
        dbg(`session ${sessionID}: directory unknown (${e instanceof Error ? e.message : String(e)})`);
      }
      if (directories.size > 500) directories.delete(directories.keys().next().value!);
      directories.set(sessionID, dir);
      return dir;
    };
    const inject = (kind: "primary" | "compaction" | "generate") => async (event: any) => {
        if (event.model.providerID !== providerId) return;
        const sid = String(event.sessionID);
        // The working directory the environment block announced wins over the session's own.
        const directory = envCwd.get(sid) ?? (await directoryOf(sid));
        if (directory) event.options.ocDirectory = directory;
        event.options.ocSession = event.sessionID;
        event.options.ocAgent = String(event.agent);
        if (rulesScope !== undefined) event.options.ocRulesScope = rulesScope;
        event.options.requestKind = kind;
        // Whether the agent can ask the user: the permission bridge needs `question`.
        event.options.hasQuestion = !!event.tools && "question" in event.tools;
        // Only the Claude Code agents may use this provider: the provider refuses the rest.
        if (pairingOn()) event.options.pairedAgent = pairing.acpAgents.has(String(event.agent));
        const link = getLink(event.sessionID);
        if (link?.acpSessionId) {
          event.options.resumeId = link.acpSessionId;
          event.options.resumeLen = link.sentHistoryLen;
          if (link.imported) event.options.resumeImported = true;
          // Seed the cumulative usage snapshot so per-turn deltas stay correct
          // after a restart (ACP usage is cumulative per session).
          if (link.lastUsage) event.options.resumeLastUsage = link.lastUsage;
          if (link.convKey) event.options.resumeConvKey = link.convKey;
          if (link.idPrefixes?.length) event.options.resumeIdPrefixes = link.idPrefixes;
          if (link.cwd) event.options.resumeCwd = link.cwd;
          if (link.sentHash) event.options.resumeSentHash = link.sentHash;
          if (link.sentEnd) event.options.resumeSentEnd = link.sentEnd;
          if (link.sysHash) event.options.resumeSysHash = link.sysHash;
          if (link.checkpoints?.length) event.options.resumeCheckpoints = link.checkpoints;
        }
        // Outside exclusive mode every request runs in the configured session mode (`default` unless set):
        // an agent never changes it, and no agent option may set `mode`.
        if (!exclusive) event.options.mode = opts.claudeCode?.mode ?? "default";
        const extra = agentOptions.get(String(event.agent));
        if (extra) for (const [k, v] of Object.entries(extra)) if (exclusive || k !== "mode") event.options[k] = v;
      };
    // OpenCode's environment block (working directory, platform, git…) in the system prompt, and
    // the change messages that repeat it: replaced for EVERY provider (no `providerID` filter), so
    // the agent finds the environment with its own tools. `stripEnvironment: false` keeps OpenCode's
    // block. The working directory it announces is remembered for the session: `inject` starts the
    // Claude Code session there. Registered before `inject`, so it runs first on each request.
    const envCwd = new Map<string, string>();
    // Whether a session's latest request runs on this provider (the memory check needs it outside exclusive mode).
    const onProvider = new Map<string, boolean>();
    // Only the primary `context` hook records whether a session runs on this provider: compaction and
    // generate requests (which can run on another model) must not flip it.
    const environment = (event: any) => {
      if (onProvider.size > 500) onProvider.delete(onProvider.keys().next().value!);
      onProvider.set(String(event.sessionID), event.model?.providerID === providerId);
      envRewrite(event);
    };
    const envRewrite = (event: any) => {
      try {
        const { cwd, found } = rewriteEnvironment(event, opts.stripEnvironment !== false);
        if (!found) return;
        const sid = String(event.sessionID);
        // An environment with no usable directory (paired machine, relative path) replaces the stored one:
        // `inject` then falls back to the session's own directory again.
        if (!cwd) {
          envCwd.delete(sid);
          return;
        }
        if (envCwd.size > 500) envCwd.delete(envCwd.keys().next().value!);
        envCwd.set(sid, cwd);
      } catch (e) {
        dbg(`environment rewrite failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const envContext = await ctx.session.hook("context", environment);
    const envCompaction = await ctx.session.hook("compaction", envRewrite);
    const envGenerate = await ctx.session.hook("generate", envRewrite);
    const context = await ctx.session.hook("context", inject("primary"), { providerID: providerId });
    const compaction = await ctx.session.hook("compaction", inject("compaction"), { providerID: providerId });
    const generate = await ctx.session.hook("generate", inject("generate"), { providerID: providerId });
    // Titles: OpenCode's title instructions live in the system prompt, which `preset`
    // never forwards — Claude received the bare first message, answered it, and the
    // session got titled with a fragment of that answer (`<invoke name="Read">`). A
    // title derived from the first message costs nothing and is never wrong that way.
    const title = await ctx.session.hook(
      "title",
      (event) => {
        if (event.model.providerID !== providerId || opts.titleFromModel) return;
        const t = titleFrom(event.messages);
        if (t) event.result = t;
      },
      { providerID: providerId },
    );

    // Claude Code's auto memory (`<configDir>/projects/<slug>/memory/`), reached through
    // OpenCode's tools: allowed without asking for the Claude Code agents (see memory-access.ts).
    // Only while that memory is on (`claudeCode.autoMemory`): off, nothing of ours writes there.
    const memoryRoot = claudeConfigRoot(opts.claudeCode ?? {}, opts.env);
    const memoryAccess = opts.memoryAccess ?? opts.claudeCode?.autoMemory === true;
    const memory = memoryAccess !== true
      ? undefined
      : await ctx.permission.hook("evaluate", (event) => {
          try {
            // Exclusive: the Claude Code agents. Otherwise: requests that run on this provider.
            const claudeRequest = (e: MemoryEvaluation) => exclusive ? pairing.acpAgents.has(String(e.agent)) : onProvider.get(String(e.sessionID)) === true;
            if (applyMemoryAccess(event as MemoryEvaluation, memoryRoot, claudeRequest))
              dbg(`memory access allowed for ${event.agent}: ${event.resources.join(", ")}`);
          } catch (e) {
            dbg(`memory access check failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        });

    // Rewinding a conversation truncates OpenCode's history, but the Claude Code
    // session on the other side still remembers every undone turn. Drop the
    // registry link so the next turn starts a clean agent session instead of
    // resuming one that would resurrect it. The provider ALSO detects this from
    // the prompt itself (history fingerprint), so programmatic use without the
    // plugin stays correct.
    const closed = new AbortController();

    // Pairing watcher. The TUI commits a turn's agent and model as two separate calls
    // (switchAgent, then switchModel), so a session is checked once both have landed —
    // a short per-session debounce — and only a pair still broken then is fixed.
    const lastOther = new Map<string, ModelRef>(); // last non-acp model seen per session
    const pending = new Map<string, NodeJS.Timeout>();
    const remember = (sessionID: string, model: any) => {
      if (!model?.providerID || isProviderModel(model, providerId)) return;
      if (lastOther.size > 500 && !lastOther.has(sessionID)) lastOther.delete(lastOther.keys().next().value!);
      lastOther.set(sessionID, { providerID: String(model.providerID), id: String(model.id), ...(model.variant ? { variant: String(model.variant) } : {}) });
    };
    const defaultModel = async (): Promise<ModelRef | undefined> => {
      try {
        const m = (await ctx.model.default())?.data;
        return m ? { providerID: String(m.providerID), id: String(m.id) } : undefined;
      } catch {
        return undefined;
      }
    };
    const checkPair = async (sessionID: string) => {
      if (closed.signal.aborted || !pairingOn()) return;
      try {
        const session = await ctx.session.get({ sessionID: sessionID as any });
        const current = session?.model ? { ...session.model, providerID: String(session.model.providerID), id: String(session.model.id) } as ModelRef : undefined;
        remember(sessionID, current);
        const fallback = lastOther.get(sessionID) ?? (await defaultModel());
        const target = pairTarget(pairing, { agent: session?.agent ? String(session.agent) : undefined, model: current }, fallback);
        if (!target) {
          if (current && session?.agent && isProviderModel(current, providerId) && !pairing.acpAgents.has(String(session.agent)))
            log.note(`pairing: session ${sessionID} (agent ${session.agent}) is on ${refString(current)} and no non-acp model is known — set a default \`model\` in OpenCode`);
          return;
        }
        dbg(`pairing: session ${sessionID} agent ${session?.agent} on ${current ? refString(current) : "?"} → ${refString(target)}`);
        await ctx.session.switchModel({ sessionID: sessionID as any, model: Model.Ref.parse(refString(target)) });
      } catch (e) {
        dbg(`pairing check failed for ${sessionID}: ${e instanceof Error ? e.message : String(e)}`);
      }
    };
    const schedulePair = (sessionID: string) => {
      clearTimeout(pending.get(sessionID));
      pending.set(sessionID, setTimeout(() => {
        pending.delete(sessionID);
        void checkPair(sessionID);
      }, 150));
    };

    const events = (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: closed.signal })) {
          try {
          const data = (event as { data?: Record<string, any> }).data;
          const sessionID: string | undefined = data?.sessionID;
          if (!sessionID) continue;
          if (event.type === "session.created" || event.type === "session.agent.selected" || event.type === "session.model.selected") {
            if (!pairingOn()) continue;
            remember(sessionID, data?.previous && event.type === "session.model.selected" ? data.previous : undefined);
            remember(sessionID, data?.model);
            schedulePair(sessionID);
            continue;
          }
          if (event.type !== "session.revert.committed" && event.type !== "session.revert.cleared") continue;
          // A link that carries the history hash is verified by the provider against the
          // incoming prompt (a rewound history no longer matches), and its checkpoints are
          // what lets the revert fork the Claude Code session instead of replaying into a
          // new one — so it stays. Older links can't be verified: dropped as before.
          if (getLink(sessionID)?.sentHash) {
            dbg(`session ${sessionID} rewound — link kept, the provider verifies it against the history`);
          } else if (clearLink(sessionID)) {
            dbg(`session ${sessionID} rewound — link dropped, next turn starts fresh`);
          }
          } catch (e) {
            // One bad event must not end the watcher (pairing and revert handling would stop for good).
            dbg(`event ${event.type}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      } catch (e) {
        if (!closed.signal.aborted) log.note(`event watcher stopped: ${e instanceof Error ? e.message : String(e)}`);
      }
    })();

    // Configured twice with different specs (a remote config pinning another version):
    // OpenCode drops one silently. Only the instance that runs can say so.
    const duplicateCheck = setTimeout(async () => {
      try {
        const listed = await ctx.plugin.list();
        const plugins = (Array.isArray(listed) ? listed : (listed as any)?.data ?? []) as any[];
        const warning = duplicateWarning(plugins, PLUGIN_ID);
        if (warning) log.note(warning);
      } catch (e) {
        dbg(`duplicate check failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }, DUPLICATE_CHECK_MS);
    duplicateCheck.unref?.();

    // OpenCode subagents never run on this provider: a child would inherit its Claude
    // Code parent's model, so it gets its own configured model or the default one.
    const subagent = await ctx.tool.hook("execute.before", async (event) => {
      if (event.tool !== "subagent" || !pairingOn() || !isPlainObject(event.input)) return;
      const input = event.input as Record<string, any>;
      let parentModel: ModelRef | undefined;
      try {
        const parent = await ctx.session.get({ sessionID: event.sessionID });
        if (parent?.model) parentModel = { providerID: String(parent.model.providerID), id: String(parent.model.id) };
      } catch { /* unknown parent: judged on the agent's own model */ }
      const decision = subagentDecision(pairing, input, parentModel, await defaultModel());
      if (!decision) return;
      if (decision.kind === "reject")
        throw new Error(`The model ${decision.model} is reserved for the Claude Code agents (claude, claude-plan); subagent "${input.agent}" cannot use it. Omit \`model\` or pass a model of another provider.`);
      if (decision.kind === "missing")
        throw new Error(`Subagent "${input.agent}" would inherit a Claude Code (${providerId}) model, which is reserved for the Claude Code agents (claude, claude-plan). Give that agent a model in OpenCode's config, set a default \`model\`, or pass \`model\` explicitly.`);
      dbg(`pairing: subagent ${input.agent} from ${event.sessionID} → ${decision.model}`);
      event.input = { ...input, model: decision.model };
    });

    // `/sessions-acp [all|<text>]`: the Claude Code session behind each OpenCode session and how
    // to resume it there. Posted as a synthetic message that doesn't wake the model; the
    // provider drops it from the history (bridge notice), so it never reaches Claude either.
    const sessionsCommand = await ctx.command?.transform?.((editor) => {
      editor.add({
        name: "sessions-acp",
        description: "Claude Code session linked to each OpenCode session, with `claude --resume` to continue it in Claude Code. `/sessions-acp all` or `/sessions-acp <text>` to filter.",
        execute: async (input) => {
          const arg = String((input.prompt as any)?.text ?? "").trim();
          const links = listLinks();
          const picked = selectRows(links as SessionRow[], arg, String(input.sessionID));
          const rows: SessionRow[] = await Promise.all(picked.map(async (l) => {
            try {
              const s: any = await ctx.session.get({ sessionID: l.ocSession as any });
              const root = s?.location?.directory ? String(s.location.directory) : undefined;
              return { ...l, title: s?.title ? String(s.title) : undefined, directory: root && s?.subpath ? join(root, String(s.subpath)) : root };
            } catch {
              return { ...l, missing: true };
            }
          }));
          const text = renderSessions(rows, { current: String(input.sessionID), total: links.length, arg });
          // A synthetic message only shows once a turn takes it from the inbox. In a Claude Code
          // session that turn is answered by the provider itself, empty and free (bridge notice);
          // in another model's session it would wake that model, so it waits for the next prompt.
          let onAcp = false;
          try {
            const cur: any = await ctx.session.get({ sessionID: input.sessionID as any });
            onAcp = isProviderModel(cur?.model, providerId) || pairing.acpAgents.has(String(cur?.agent ?? ""));
          } catch { /* unknown: don't wake anything */ }
          await (ctx.session as any).synthetic({
            sessionID: input.sessionID,
            text,
            description: "Claude Code sessions (acpbridge)",
            delivery: "queue",
            resume: onAcp,
          });
        },
      });
    });

    // `/session-import-acp [all|<text>|<session id>]`: lists the agent's own sessions
    // (`session/list`) or, given one id, brings it into a new OpenCode session: linked to it
    // (so the agent resumes, never replays) and with the transcript as history for other models.
    const importCommand = await ctx.command?.transform?.((editor) => {
      editor.add({
        name: "session-import-acp",
        description: "List the Claude Code sessions the agent has, or import one into OpenCode: `/session-import-acp` lists, `/session-import-acp <session id>` imports.",
        execute: async (input) => {
          const arg = String((input.prompt as any)?.text ?? "").trim();
          const here = String(input.sessionID);
          let onAcp = false;
          try {
            const cur: any = await ctx.session.get({ sessionID: here as any });
            onAcp = isProviderModel(cur?.model, providerId) || pairing.acpAgents.has(String(cur?.agent ?? ""));
          } catch { /* unknown: don't wake anything */ }
          const say = (text: string) => (ctx.session as any).synthetic({
            sessionID: input.sessionID, text, description: "Claude Code session import (acpbridge)", delivery: "queue", resume: onAcp,
          });
          try {
            const command = opts.command ?? process.env.ACP_COMMAND;
            if (!command) throw new Error("no `command` in the plugin options");
            const claudeExecutable = opts.claudeExecutable ?? process.env.CLAUDE_CODE_EXECUTABLE ?? detectClaudeExecutable();
            const agentOpts = { ...providerOptions(opts), command, claudeExecutable } as any;
            const linked = new Map(listLinks().map((l) => [l.acpSessionId, l.ocSession]));
            const rows = (await listAgentSessions(agentOpts)).map((r) => ({ ...r, linkedTo: linked.get(r.sessionId) }));
            const pick = selectImport(rows, arg);
            if (pick.kind !== "import") {
              await say(renderImportList(pick.rows, { total: rows.length, arg, ambiguous: pick.kind === "ambiguous" }));
              return;
            }
            const row = pick.row;
            const updates = await replayAgentSession(agentOpts, row.sessionId, row.cwd);
            // Exclusive: a Claude Code agent (ours, or the first of a user `agents` record that replaced them).
            const agent = exclusive
              ? ["claude", "claude-plan"].find((a) => pairing.acpAgents.has(a)) ?? [...pairing.acpAgents][0]
              : undefined;
            const created: any = await (ctx.session as any).create({
              title: row.title || `Claude Code ${row.sessionId.slice(0, 8)}`,
              ...(agent ? { agent } : {}),
              location: { directory: row.cwd },
            });
            const ocSession = String(created?.id);
            // Outside preset no agent is set: the session goes on the provider's model, so the first turn
            // resumes the Claude Code session (`resume`) like the exclusive agents do.
            if (!agent) await ctx.session.switchModel({ sessionID: ocSession as any, model: Model.Ref.parse(`${providerId}/${opts.agentModel ?? "default"}`) });
            // The agent session already holds everything: the first turn resumes it (`imported`), and the
            // transcript is a bridge notice, so it is for other models only and never reaches Claude.
            // `resume` makes the new Claude Code session's own turn take it from the inbox, answered by
            // the bridge itself, so it is in the history before the user's first prompt.
            setImportedLink(ocSession, row.sessionId, row.cwd);
            await (ctx.session as any).synthetic({
              sessionID: ocSession, text: buildTranscript(updates, row), description: importDescription(row.sessionId), delivery: "queue", resume: true,
            });
            await say(renderImported({ sessionId: row.sessionId, cwd: row.cwd, ocSession, messages: updates.length, agent }));
          } catch (e) {
            dbg(`session-import-acp failed: ${e instanceof Error ? e.stack || e.message : String(e)}`);
            await say(`${BRIDGE_NOTICE}\nSession import failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        },
      });
    });

    // `/restart-acp`: stop the Claude Code agent process (and its `claude` children) without
    // restarting OpenCode. Each conversation stays linked, so its next turn spawns a fresh
    // agent and resumes the same Claude Code session. A turn in progress fails, non-retryable.
    const restartCommand = await ctx.command?.transform?.((editor) => {
      editor.add({
        name: "restart-acp",
        description: "Restart the Claude Code (ACP) agent without restarting OpenCode. Sessions resume on their next message; a turn in progress is interrupted.",
        execute: async (input) => {
          let onAcp = false;
          try {
            const cur: any = await ctx.session.get({ sessionID: input.sessionID as any });
            onAcp = isProviderModel(cur?.model, providerId) || pairing.acpAgents.has(String(cur?.agent ?? ""));
          } catch { /* unknown: don't wake anything */ }
          let text: string;
          try {
            // Every Claude Code agent of this OpenCode process; one that fails to stop doesn't hide the rest.
            const settled = await Promise.allSettled([...liveOrchestrators()].map((o) => o.restart()));
            const reports = settled.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
            const failed = settled.flatMap((r) => (r.status === "rejected" ? [r.reason instanceof Error ? r.reason.message : String(r.reason)] : []));
            text = renderRestart(reports, failed);
          } catch (e) {
            dbg(`restart-acp failed: ${e instanceof Error ? e.stack || e.message : String(e)}`);
            text = `${BRIDGE_NOTICE}\nClaude Code agent restart failed: ${e instanceof Error ? e.message : String(e)}`;
          }
          // Posted after the restart. A bridge notice is answered by the provider itself, so the
          // turn that shows it doesn't spawn the new agent: the next real message does.
          await (ctx.session as any).synthetic({
            sessionID: input.sessionID, text, description: "Claude Code agent restart (acpbridge)", delivery: "queue", resume: onAcp,
          });
        },
      });
    });

    return async () => {
      disposed = true;
      closed.abort();
      stopWindows?.();
      stopFollowing?.();
      stopListing?.();
      clearTimeout(duplicateCheck);
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
      // Every registration is released, even when one of them fails to.
      const released = await Promise.allSettled([
        sessionsCommand?.dispose(), importCommand?.dispose(), restartCommand?.dispose(), windowsTransform?.dispose(),
        subagent.dispose(), envContext.dispose(), envCompaction.dispose(), envGenerate.dispose(),
        context.dispose(), compaction.dispose(), generate.dispose(), title.dispose(), memory?.dispose(),
      ]);
      for (const r of released) if (r.status === "rejected") dbg(`dispose failed: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      await events;
    };
  },
});

export default ACPPlugin;
