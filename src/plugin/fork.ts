// The fork relation of an OpenCode session, from its session info (`Session.Info.fork`). Pure
// helpers only: the lookup itself (ctx.session.get, cached per session) is in index.ts.
import type { ForkParent } from "../provider/fork.js";
import type { SessionLink } from "./sessions.js";

/** The session a session was forked from, and OpenCode's cut of it. */
export interface ForkInfo {
  parentID: string;
  boundary: unknown;
}

/** The fork relation of a session as `session.get` reports it; undefined for a session that is
 *  not a fork (no `fork`, or no parent id). */
export function forkInfoOf(session: any): ForkInfo | undefined {
  const fork = session?.fork;
  const parentID = typeof fork?.sessionID === "string" && fork.sessionID ? fork.sessionID : undefined;
  return parentID ? { parentID, boundary: fork.boundary } : undefined;
}

/** What the provider needs of a parent's registry link. Undefined when the parent has no
 *  agent session yet: then there is nothing to fork and the child replays as before. */
export function forkParentOf(link: SessionLink | undefined): ForkParent | undefined {
  if (!link?.acpSessionId) return undefined;
  return {
    acpSessionId: link.acpSessionId,
    sentHistoryLen: link.sentHistoryLen,
    sentHash: link.sentHash,
    convKey: link.convKey,
    cwd: link.cwd,
    idPrefixes: link.idPrefixes,
    checkpoints: link.checkpoints,
    sysHash: link.sysHash,
  };
}
