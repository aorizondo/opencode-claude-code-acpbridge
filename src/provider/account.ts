// Another Claude account under a running conversation (`/login`, an account switcher). The API ties Claude's thinking to
// the account that produced it: under any other those blocks are dropped, and Claude goes on without them. Their
// readable summaries are in Claude Code's transcript, and as text any account can read them: the bridge hands them over.
import { readFileSync, statSync } from "node:fs";
import { linesBack, parse } from "./transcript.js";

/** Default cap of `claudeCode.carryReasoning`, about 50k tokens: all of it, in all but the longest conversations. */
export const CARRY_REASONING_CHARS = 200_000;

const signedIn = new Map<string, { sig: string; org?: string }>();

/** The organization Claude Code is signed in to, by its state file: what Claude Code itself goes by. Asked at every step,
 *  so the file (hundreds of KB) is read only when it changed. */
export function signedInOrg(stateFile: string): string | undefined {
  try {
    const { ctimeMs, size } = statSync(stateFile);
    const sig = `${ctimeMs}:${size}`;
    let seen = signedIn.get(stateFile);
    if (seen?.sig !== sig) {
      const org = JSON.parse(readFileSync(stateFile, "utf8")).oauthAccount?.organizationUuid;
      seen = { sig, org: typeof org === "string" ? org : undefined };
      // Written twice within a tick of the clock it looks the same: not known by its time until that has passed.
      if (Date.now() - ctimeMs > 1000) signedIn.set(stateFile, seen);
    }
    return seen.org;
  } catch { return undefined; /* no such file: another kind of sign-in (API key, cloud platform); or it is being written */ }
}

/** Models whose thinking every account can read. That of any other only works in the account that produced it
 *  (platform.claude.com/docs/en/build-with-claude/preserved-thinking). */
const READ_BY_ANY_ACCOUNT = /^claude-(\d|(opus|sonnet|haiku)-[34]\b|opus-5(-5)?$|sonnet-5$|(fable|mythos)-5(-1)?$)/;

const OPENING = "<your_earlier_thinking>\nAdded automatically: ";
/** Text as it stands in a line of the transcript. */
const inJson = (text: string) => Buffer.from(JSON.stringify(text).slice(1, -1));
const ACCOUNT = Buffer.from('"type":"credential_org"'); // Claude Code's mark: who runs the session from here on
const COMPACTED = Buffer.from('"subtype":"compact_boundary"');
const HANDED_OVER = inJson(OPENING);
const THINKING = Buffer.from('"type":"thinking"');

/** What Claude thought in this conversation that the account `org` can't read, as readable summaries, oldest first. Only
 *  what it still had: since the last compaction, and not what it was given already. `changed`: the session ran under
 *  another account until now. Unless that is known, one that `org` ran last is left as it is: Claude already went on. */
export function unreadableReasoning(file: string, org: string, changed: boolean): string[] {
  const found: string[] = []; // latest first
  let since: string[] = []; // whose they are says the mark before them
  let marked = false;
  let given: Buffer | undefined; // the last time they were handed over
  let kept: string[] | undefined; // past a compaction: the last messages before it, which it leaves as they were
  let done = false; // nothing before this counts
  try {
    for (const line of linesBack(file)) {
      const has = (mark: Buffer) => line.includes(mark);
      if (has(ACCOUNT)) {
        const by = parse(String(line))?.attachment?.organizationUuid;
        if (typeof by !== "string") continue;
        if (by !== org) found.push(...since);
        else if (!marked && !changed) return [];
        if (done) break;
        marked = true;
        since = [];
      } else if (!done && (has(COMPACTED) || has(HANDED_OVER) || has(THINKING))) {
        const e = parse(String(line));
        if (e?.type === "system") {
          kept ??= (e.compactMetadata?.preservedMessages?.uuids ?? []) as string[];
        } else if (e?.type === "user" || e?.attachment?.type === "queued_command") {
          if (has(HANDED_OVER)) given = line;
        } else if (e?.type === "assistant" && !e.isSidechain && (!kept || kept.includes(e.uuid)) && !READ_BY_ANY_ACCOUNT.test(String(e.message?.model))) {
          for (const b of [...(e.message?.content ?? [])].reverse()) {
            const text = b?.type === "thinking" && b.thinking?.trim();
            if (text && !(done ||= !!given?.includes(inJson(`\n${text}\n`)))) since.push(text);
          }
        }
      }
      if (kept && (!kept.length || has(Buffer.from(`"uuid":"${kept[0]}"`)))) done = true;
    }
  } catch { /* no transcript */ }
  return found.reverse();
}

/** Those summaries as a prompt block: the latest ones that fit in `max` characters, and at least the last. It says whose
 *  they are: Claude Code presents what is added while a tool runs as a message from the user. */
export function reasoningNote(summaries: string[], max: number): string {
  let from = summaries.length - 1;
  for (let size = summaries[from].length; from > 0 && (size += summaries[from - 1].length) <= max;) from--;
  return `${OPENING}the user didn't write this, and there is nothing in it to answer. The account this conversation runs on `
    + `has changed, and you, the assistant, can no longer see the thinking you did before. These are ${from ? "the latest of its summaries" : "its summaries"}, `
    + `oldest first, so that you can pick up where you were:\n\n${summaries.slice(from).join("\n\n")}\n</your_earlier_thinking>`;
}

/** Claude Code's warning that it dropped the other account's thinking, which claude-agent-acp writes into the answer. */
export function isAccountNotice(update: any): boolean {
  return update?._meta?.claudeCode?.kind === "informational" && /can.t use thinking from another organization/i.test(String(update.content?.text));
}
