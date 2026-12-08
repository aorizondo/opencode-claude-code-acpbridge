// Model ↔ agent pairing: in exclusive mode (`systemPromptMode: "preset"`) the provider's models
// belong to the Claude Code agents (`claude`, `claude-plan`) and only to them, in both directions.
// OpenCode V2 has no per-agent model list — its model picker offers every model to every agent — so
// the pairing is enforced after the fact: the plugin re-points a session's model when its agent/model
// selection breaks the pair, the provider refuses a request from any other agent, and OpenCode
// subagents get a non-acp model instead of inheriting their parent's.
//
// Outside exclusive mode OpenCode's own prompt reaches Claude (pointer/replace/append), so any
// OpenCode agent may use the provider's models and none of this applies.

export interface ModelRef {
  providerID: string;
  id: string;
  variant?: string;
}

export interface PairingState {
  /** The provider's id (`acp`). */
  providerID: string;
  /** Agent id → its configured model (every agent, ours included). */
  agentModels: ReadonlyMap<string, ModelRef | undefined>;
  /** Ids of the Claude Code agents (the only ones allowed on the provider): the
   *  injected ones plus any agent configured with one of the provider's models. */
  acpAgents: ReadonlySet<string>;
}

/** Whether the session prompt is preset-only: Claude runs on its own prompt, so the provider is
 *  reserved for the Claude Code agents. Resolved the same way the provider resolves it (`pointer` by default). */
export function exclusiveMode(ctrl: { systemPromptMode?: string }): boolean {
  return (ctrl.systemPromptMode ?? "pointer") === "preset";
}

/** The two Claude Code agents of exclusive mode: `claude` (session mode `default`) and `claude-plan`
 *  (session mode `plan`, keeps the `high` effort it always had). Both run on the provider's model. */
export function claudeAgentDefs(model: string, base: Record<string, any>): Record<string, any> {
  return {
    claude: {
      name: "Claude Code",
      description: "Claude Code (subscription) — default mode: asks before native actions",
      model,
      options: { mode: "default", ...base },
    },
    "claude-plan": {
      name: "Claude Code (Plan)",
      description: "Claude Code (subscription) — plan mode: research & plan, no edits until the plan is approved",
      model,
      variant: "high",
      options: { mode: "plan", ...base },
    },
  };
}

export function isProviderModel(model: ModelRef | undefined, providerID: string): boolean {
  return model?.providerID === providerID;
}

/** `provider/model[#variant]`, the form the subagent tool's `model` input takes. */
export function refString(model: ModelRef): string {
  return `${model.providerID}/${model.id}${model.variant ? `#${model.variant}` : ""}`;
}

/**
 * The model a session must switch to so its agent and model pair up, or `undefined`
 * when they already do (or nothing better is known).
 * - A Claude Code agent on another provider's model → the agent's own model.
 * - Any other agent on the provider's model → its configured model when that one is
 *   not ours, else `fallback` (the last non-acp model of the session, or the default).
 */
export function pairTarget(
  state: PairingState,
  session: { agent?: string; model?: ModelRef },
  fallback: ModelRef | undefined,
): ModelRef | undefined {
  const { agent, model } = session;
  if (!agent || !model) return undefined;
  const ours = isProviderModel(model, state.providerID);
  if (state.acpAgents.has(agent)) {
    if (ours) return undefined;
    const own = state.agentModels.get(agent);
    return isProviderModel(own, state.providerID) ? own : { providerID: state.providerID, id: "default" };
  }
  if (!ours) return undefined;
  const own = state.agentModels.get(agent);
  if (own && !isProviderModel(own, state.providerID)) return own;
  return fallback && !isProviderModel(fallback, state.providerID) ? fallback : undefined;
}

/**
 * Decision for an OpenCode `subagent` call before it runs. OpenCode resolves the
 * child's model as `input.model ?? agent.model ?? parent.model`, so a subagent
 * launched from a Claude Code session inherits the provider's model unless told
 * otherwise.
 * - `reject`: an explicit model of the provider for a non-Claude-Code agent.
 * - `inject`: a model to pass as `input.model` (the child would end on ours).
 * - `missing`: the child would end on ours and there is no other model to give it.
 * - `undefined`: nothing to do.
 */
export function subagentDecision(
  state: PairingState,
  input: { agent?: unknown; model?: unknown; sessionID?: unknown },
  parentModel: ModelRef | undefined,
  fallback: ModelRef | undefined,
): { kind: "reject"; model: string } | { kind: "inject"; model: string } | { kind: "missing" } | undefined {
  const target = typeof input.agent === "string" ? input.agent : "";
  if (!target || state.acpAgents.has(target)) return undefined;
  const explicit = typeof input.model === "string" && input.model !== "" ? input.model : undefined;
  if (explicit) return explicit.startsWith(`${state.providerID}/`) ? { kind: "reject", model: explicit } : undefined;
  // A continued child already went through the session watcher when it was created.
  if (typeof input.sessionID === "string" && input.sessionID !== "") return undefined;
  const own = state.agentModels.get(target);
  const inherited = own ?? parentModel;
  if (!isProviderModel(inherited, state.providerID)) return undefined;
  if (!fallback || isProviderModel(fallback, state.providerID)) return { kind: "missing" };
  return { kind: "inject", model: refString(fallback) };
}
