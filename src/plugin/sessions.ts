// Persistent registry linking an OpenCode sessionID to a Claude Code (ACP)
// sessionId. The two IDs do NOT coincide, so we map one to the other and keep it
// synced: when OpenCode resumes a session (new process), the provider can call
// `resumeSession(acpSessionId)` instead of replaying the whole history → saves
// tokens. The OpenCode id is only a KEY here; the agent id is what gets resumed.
import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite, withFileLock } from "./file-store.js";
import type { SentEnd } from "../provider/history.js";

const DIR = join(homedir(), ".acp-model-provider");
const FILE = join(DIR, "sessions.json");

/** Usage snapshot for the agent's last request — same shape the agent emits and
 *  the model already stores in `TurnState.lastUsage`. All fields optional: not
 *  every agent reports every counter. */
export interface AcpUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  cachedReadTokens?: number;
  cachedWriteTokens?: number;
  totalTokens?: number;
}

export interface SessionLink {
  /** Claude Code (ACP) session id to resume — NEVER the OpenCode id. */
  acpSessionId: string;
  /** Message count we last sent, to detect divergence (compaction/rollback). */
  sentHistoryLen: number;
  ts: number;
  /** Usage reported at the end of the last turn. Carried over on resume so a new
   *  process starts with a value instead of nothing. Optional for backward
   *  compatibility with old registry entries. */
  lastUsage?: AcpUsageSnapshot;
  /** Hash of the conversation's first user message (same as the model's
   *  `convKey`). Identity check for resume: if the OpenCode sessionID were ever
   *  reused for an unrelated conversation, this lets the caller notice. Optional
   *  for backward compatibility with old registry entries. */
  convKey?: string;
  /** Id prefixes the session minted (one per process that served it), the latest first.
   *  After a restart they mark which tool-calls in the history are the agent's own — already
   *  in its session, so never replayed. Optional for backward compatibility. */
  idPrefixes?: string[];
  /** Directory the Claude Code session was created in: its transcript lives under that
   *  directory's slug, so it is resumed there. Absent in entries written before 0.11.3,
   *  all created in the provider's default directory. */
  cwd?: string;
  /** Hash of the anchors (history fingerprint) of the first `sentHistoryLen` messages. A
   *  resume is only valid while the incoming history still starts with that — the proof
   *  that it was not rewound, which is why a revert no longer has to drop the link. Absent
   *  in older entries (those are still dropped on revert). */
  sentHash?: string;
  /** How that history ended (see `SentEnd` in provider/history.ts): proof that nothing was undone when
   *  other plugins changed old messages and `sentHash` no longer matches. */
  sentEnd?: SentEnd;
  /** Rewind points of the session (see `Checkpoint` in provider/history.ts), the latest
   *  few: they survive a restart or an idle eviction, so a revert can still fork the
   *  Claude Code session instead of replaying the history into a new one. */
  checkpoints?: Array<{ at: number; uuid: string; sid: string; h?: string }>;
  /** `pointer` mode: hash of the operator's instructions the session's transcript holds (the
   *  latest copy sent). A resume with the same instructions sends nothing; absent or changed,
   *  they are restated. Written with the link, so it describes the transcript as of that write. */
  sysHash?: string;
  /** Earlier Claude Code sessions of this conversation (forks, replays), newest first: still
   *  resumable with `claude --resume`, e.g. to pick up the state from before a revert. */
  previous?: string[];
  /** Created by `/session-import-acp`: the agent session holds history OpenCode never sent, so
   *  the first turn resumes it at length 0. The first `setLink` after that drops the flag. */
  imported?: boolean;
}

/** Earlier Claude Code sessions kept per conversation. */
const MAX_PREVIOUS = 10;

/** Entries older than this are dropped on write (sessions nobody resumed in a month;
 *  most of their transcripts are gone anyway). */
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 500;
/** Rewind points kept per session in the registry. */
const MAX_CHECKPOINTS = 48;

/** Parsed registry, reused while the file's mtime is unchanged: the plugin reads it on
 *  EVERY model call (V2's `context` hook fires per step). */
let cache: { sig: string; data: Record<string, SessionLink> } | null = null;

/** mtime alone is too coarse on some filesystems (two writes in one tick). */
function signature(): string {
  const st = statSync(FILE);
  return `${st.mtimeMs}:${st.size}`;
}

function readAll(fresh = false): Record<string, SessionLink> {
  try {
    if (!existsSync(FILE)) return {};
    const sig = signature();
    if (!fresh && cache && cache.sig === sig) return { ...cache.data };
    const data = JSON.parse(readFileSync(FILE, "utf8")) as Record<string, SessionLink>;
    cache = { sig, data };
    return { ...data };
  } catch {
    return {};
  }
}

function prune(all: Record<string, SessionLink>): Record<string, SessionLink> {
  const now = Date.now();
  const fresh = Object.entries(all).filter(([, l]) => typeof l?.ts === "number" && now - l.ts < MAX_AGE_MS);
  fresh.sort((a, b) => b[1].ts - a[1].ts);
  return Object.fromEntries(fresh.slice(0, MAX_ENTRIES));
}

/** Escritura atómica (tmp + rename en el mismo filesystem): el fichero nunca
 *  queda truncado a medias aunque varios procesos OpenCode escriban a la vez. */
function atomicWriteJson(data: Record<string, SessionLink>): void {
  const pruned = prune(data);
  atomicWrite(FILE, JSON.stringify(pruned));
  try { cache = { sig: signature(), data: pruned }; } catch { cache = null; }
}

/** Read-modify-write of the registry under its lock, from what is on disk NOW (not the cache):
 *  another OpenCode process may have written a link since, and must not lose it. */
function update(fn: (all: Record<string, SessionLink>) => boolean | void): void {
  withFileLock(FILE, () => {
    const all = readAll(true);
    if (fn(all) === false) return;
    atomicWriteJson(all);
  });
}

/** Every link, most recently used first. */
export function listLinks(): Array<SessionLink & { ocSession: string }> {
  return Object.entries(readAll())
    .map(([ocSession, l]) => ({ ...l, ocSession }))
    .sort((a, b) => b.ts - a.ts);
}

/** Lookup the agent session linked to an OpenCode sessionID (undefined if none). */
export function getLink(ocSession: string): SessionLink | undefined {
  return readAll()[ocSession];
}

/** Upsert the link (keeps the registry synchronized after create/recreate). */
export function setLink(
  ocSession: string,
  acpSessionId: string,
  sentHistoryLen: number,
  convKey?: string,
  idPrefixes?: string[],
  cwd?: string,
  history?: Pick<SessionLink, "sentHash" | "sentEnd" | "checkpoints" | "sysHash">,
): void {
  try {
    update((all) => {
    // Preserve `lastUsage` from any prior entry: it's updated on a separate
    // event (end-of-turn) and would otherwise be clobbered by every setLink.
    const prev = all[ocSession];
    all[ocSession] = {
      acpSessionId,
      sentHistoryLen,
      ts: Date.now(),
      ...(prev?.lastUsage ? { lastUsage: prev.lastUsage } : {}),
      ...(convKey ? { convKey } : {}),
      ...(idPrefixes?.length ? { idPrefixes: idPrefixes.slice(0, 8) } : {}),
      ...(cwd ? { cwd } : {}),
      ...(history?.sentHash ? { sentHash: history.sentHash } : {}),
      ...(history?.sentEnd ? { sentEnd: history.sentEnd } : {}),
      ...(history?.checkpoints?.length ? { checkpoints: history.checkpoints.slice(-MAX_CHECKPOINTS) } : {}),
      ...(history?.sysHash ? { sysHash: history.sysHash } : {}),
    };
    const previous = prev && prev.acpSessionId !== acpSessionId
      ? [prev.acpSessionId, ...(prev.previous ?? [])]
      : prev?.previous ?? [];
    const kept = [...new Set(previous)].filter((id) => id && id !== acpSessionId).slice(0, MAX_PREVIOUS);
    if (kept.length) all[ocSession].previous = kept;
    });
  } catch {
    /* best-effort: a missing registry just means resume won't kick in */
  }
}

/** Link a freshly imported agent session (see `SessionLink.imported`). */
export function setImportedLink(ocSession: string, acpSessionId: string, cwd: string): void {
  try {
    update((all) => {
      all[ocSession] = { acpSessionId, sentHistoryLen: 0, ts: Date.now(), cwd, imported: true };
    });
  } catch {
    /* best-effort, same policy as setLink */
  }
}

/** Forget the link for an OpenCode session. Used when the conversation is rewound
 *  (revert/unrevert): the agent-side session still remembers everything that was
 *  undone, so resuming it would resurrect the reverted turns. Dropping the link
 *  makes the next turn start a clean agent session from the truncated history. */
export function clearLink(ocSession: string): boolean {
  try {
    let removed = false;
    update((all) => {
      if (!all[ocSession]) return false;
      delete all[ocSession];
      removed = true;
    });
    return removed;
  } catch {
    return false;
  }
}

/** Patch the cumulative usage snapshot of an existing link. No-op if the link
 *  isn't registered yet (setLink runs first at session create/reuse time). */
export function updateUsage(ocSession: string, lastUsage: AcpUsageSnapshot): void {
  try {
    update((all) => {
      const entry = all[ocSession];
      if (!entry) return false;
      all[ocSession] = { ...entry, lastUsage, ts: Date.now() };
    });
  } catch {
    /* best-effort, same policy as setLink */
  }
}
