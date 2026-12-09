// A session OpenCode forked from a session the bridge has linked (`session.fork`): its history
// is a copy of the parent's up to a boundary. Pure helpers only; the ACP fork itself is in
// model.ts (`forkSessionAt`), and the plugin builds `ForkOfOptions` from the registry (index.ts).
import { prefixHash, verifiedCheckpoint, type Checkpoint } from "./history.js";

/** The parent's registry link, as the plugin reads it: the agent session holding the parent's
 *  transcript and the proof of what that transcript contains. */
export interface ForkParent {
  acpSessionId: string;
  /** Messages the agent was sent, as of the parent's latest write. */
  sentHistoryLen: number;
  /** Anchors hash of the first `sentHistoryLen` messages (the proof of the sent history). */
  sentHash?: string;
  convKey?: string;
  cwd?: string;
  idPrefixes?: string[];
  checkpoints?: Checkpoint[];
  /** `pointer` mode: the operator's instructions the parent's transcript holds. */
  sysHash?: string;
}

/** The fork relation as the plugin reports it: `boundary` is OpenCode's cut (`before` or
 *  `through` a message). The message id itself cannot be mapped onto the provider's history
 *  (the prompt carries no OpenCode message ids), so the content proof decides the point. */
export interface ForkOfOptions {
  parent: ForkParent;
  boundary: unknown;
}

export type ForkPlan =
  /** The fork holds the parent's whole sent history: fork the parent session as it is. */
  | { kind: "whole"; len: number; parent: ForkParent }
  /** The fork is cut earlier: fork the parent at the newest checkpoint the history still matches. */
  | { kind: "checkpoint"; cp: Checkpoint; parent: ForkParent }
  /** Nothing safe to fork: the caller replays the history into a new session, as before. */
  | { kind: "skip"; reason: string };

/** `before` or `through`, or undefined for any other shape (a boundary the bridge does not know). */
export function boundaryType(boundary: unknown): "before" | "through" | undefined {
  const type = (boundary as { type?: unknown } | null | undefined)?.type;
  return type === "before" || type === "through" ? type : undefined;
}

/** Decide how a forked session gets its agent session. `hist` is the non-system history of the
 *  incoming prompt; `convKey` the hash of its first user message. */
export function planParentFork(fork: ForkOfOptions | undefined, hist: readonly any[], convKey: string): ForkPlan {
  const parent = fork?.parent;
  if (!parent?.acpSessionId) return { kind: "skip", reason: "parent has no link" };
  if (!boundaryType(fork?.boundary)) return { kind: "skip", reason: "boundary unknown" };
  if (parent.convKey !== convKey) return { kind: "skip", reason: "parent is another conversation" };
  // Whole: the history starts with exactly what the parent's agent was sent, and has more.
  if (parent.sentHash && parent.sentHistoryLen > 0 && hist.length > parent.sentHistoryLen
    && prefixHash(hist, parent.sentHistoryLen) === parent.sentHash) {
    return { kind: "whole", len: parent.sentHistoryLen, parent };
  }
  // Earlier cut (or the parent went on after the fork): the newest rewind point both agree on.
  const cp = verifiedCheckpoint(parent.checkpoints ?? [], hist);
  if (cp) return { kind: "checkpoint", cp, parent };
  return { kind: "skip", reason: "no point of the parent matches the history" };
}
