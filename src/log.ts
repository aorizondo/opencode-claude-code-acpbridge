// Shared logging. OpenCode's own log does NOT capture a plugin's stderr, so every
// line also goes to a daily file under ~/.acp-model-provider/logs/ — the only way
// to diagnose a session after the fact.
//
//   ACP_DEBUG=1        → debug lines too (stderr + file)
//   ACP_LOG=0          → no file at all
//   ACP_LOG_DIR=<dir>  → file location override
//   ACP_LOG_DAYS=<n>   → days of files kept (default 14)
import { mkdirSync } from "node:fs";
import { appendFile, readdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEBUG = !!process.env.ACP_DEBUG;
const FILE_ON = process.env.ACP_LOG !== "0";
const DIR = process.env.ACP_LOG_DIR || join(homedir(), ".acp-model-provider", "logs");
const KEEP_DAYS = Math.max(1, Number(process.env.ACP_LOG_DAYS) || 14);

let dirReady = false;
/** Appends run one after another, so the lines of a turn stay in order in the file. */
let writes: Promise<void> = Promise.resolve();

function day(at = new Date()): string {
  return at.toISOString().slice(0, 10).replace(/-/g, "");
}

/** Old daily files go (once per process): with ACP_DEBUG a day can weigh megabytes, and the
 *  files used to pile up forever. */
async function pruneOldLogs(): Promise<void> {
  const oldest = day(new Date(Date.now() - KEEP_DAYS * 24 * 60 * 60 * 1000));
  for (const name of await readdir(DIR)) {
    const m = /^acp-(\d{8})\.log$/.exec(name);
    if (m && m[1] < oldest) await unlink(join(DIR, name)).catch(() => { /* in use elsewhere */ });
  }
}

/** Append one line to today's file. Fire-and-forget: logging never breaks a turn. */
export function toFile(line: string): void {
  if (!FILE_ON) return;
  try {
    if (!dirReady) {
      mkdirSync(DIR, { recursive: true });
      dirReady = true;
      writes = writes.then(pruneOldLogs).catch(() => { /* best effort */ });
    }
    const text = `${new Date().toISOString()} ${line}\n`;
    const file = join(DIR, `acp-${day()}.log`);
    writes = writes.then(() => appendFile(file, text)).catch(() => { /* ignore */ });
  } catch { /* ignore */ }
}

/** Logger for one component: `dbg` only under ACP_DEBUG, `note` always (stderr + file),
 *  `trace` always but file-only (per-turn decisions — too chatty for the TUI). */
export function logger(tag: string) {
  return {
    dbg(m: string) {
      if (!DEBUG) return;
      process.stderr.write(`[${tag}] ${m}\n`);
      toFile(`[${tag}] ${m}`);
    },
    note(m: string) {
      process.stderr.write(`[acp] ${m}\n`);
      toFile(`[${tag}] ${m}`);
    },
    trace(m: string) {
      toFile(`[${tag}] ${m}`);
    },
  };
}
