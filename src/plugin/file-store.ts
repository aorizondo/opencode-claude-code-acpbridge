// Files under ~/.acp-model-provider shared by every OpenCode process (and by the plugin and
// provider halves): written whole and atomically, and read-modify-write under a lock so two
// processes updating different keys don't drop each other's update.
import { closeSync, mkdirSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/** A lock older than this was left by a process that died holding it. */
const STALE_LOCK_MS = 5_000;
/** How long a writer waits for the lock before going on without it (best effort, never blocks). */
const LOCK_WAIT_MS = 500;
const pause = new Int32Array(new SharedArrayBuffer(4));

/** Write `text` to `file` through a temporary file and a rename: readers never see half a file. */
export function atomicWrite(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } catch (e) {
    try { rmSync(tmp, { force: true }); } catch { /* nothing left */ }
    throw e;
  }
}

/** Run `fn` holding `<file>.lock` (O_EXCL). The work is synchronous and short; a stale lock is
 *  broken, and if the lock can't be had in time `fn` still runs (a lost update beats a stuck turn). */
export function withFileLock<T>(file: string, fn: () => T): T {
  const lock = `${file}.lock`;
  const deadline = Date.now() + LOCK_WAIT_MS;
  let fd: number | undefined;
  try { mkdirSync(dirname(file), { recursive: true }); } catch { /* the write will say */ }
  for (;;) {
    try {
      fd = openSync(lock, "wx");
      break;
    } catch (e: any) {
      if (e?.code !== "EEXIST") break;
      try {
        if (Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) { rmSync(lock, { force: true }); continue; }
      } catch { continue; }
      if (Date.now() > deadline) break;
      Atomics.wait(pause, 0, 0, 5);
    }
  }
  try {
    return fn();
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
      try { rmSync(lock, { force: true }); } catch { /* ignore */ }
    }
  }
}
