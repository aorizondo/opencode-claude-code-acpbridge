// Tiny TTL cache under ~/.acp-model-provider/ for agent discovery and the
// models.dev catalog, so we don't spawn the agent / hit the network every boot.
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWrite, withFileLock } from "./file-store.js";

const DIR = join(homedir(), ".acp-model-provider");

export function readCache<T>(name: string, ttlMs: number): T | null {
  try {
    const file = join(DIR, name);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { ts?: number; key?: string; data?: T };
    if (typeof raw?.ts !== "number" || Date.now() - raw.ts > ttlMs) return null;
    return (raw.data ?? null) as T | null;
  } catch {
    return null;
  }
}

/** Read only if the stored key matches (e.g. a hash of the relevant options). */
/** An entry with its write time, however old (to pick the freshest of several sources). */
export function readCacheDated<T>(name: string): { ts: number; data: T } | null {
  try {
    const file = join(DIR, name);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { ts?: number; data?: T };
    return typeof raw?.ts === "number" && raw.data != null ? { ts: raw.ts, data: raw.data } : null;
  } catch {
    return null;
  }
}

export function readCacheKeyed<T>(name: string, ttlMs: number, key: string): T | null {
  try {
    const file = join(DIR, name);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as { ts?: number; key?: string; data?: T };
    if (typeof raw?.ts !== "number" || Date.now() - raw.ts > ttlMs || raw.key !== key) return null;
    return (raw.data ?? null) as T | null;
  } catch {
    return null;
  }
}

/** Like `readCacheKeyed`, ignoring the TTL: the last known data even if expired. */
export function readCacheKeyedStale<T>(name: string, key: string): T | null {
  return readCacheKeyed<T>(name, Infinity, key);
}

export function writeCache(name: string, data: unknown, key?: string): void {
  try {
    atomicWrite(join(DIR, name), JSON.stringify({ ts: Date.now(), key, data }));
  } catch {
    /* ignore */
  }
}

interface CacheEntry<T> {
  ts: number;
  data: T;
}

/** A file holding one entry per key (the newest `max` kept), so several keys — say, several projects — coexist. */
export function readCacheEntry<T>(name: string, ttlMs: number, key: string): T | null {
  try {
    const file = join(DIR, name);
    if (!existsSync(file)) return null;
    const entries = (JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, CacheEntry<T>> }).entries ?? {};
    const hit = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key] : undefined;
    if (!hit || typeof hit.ts !== "number" || Date.now() - hit.ts > ttlMs) return null;
    return hit.data ?? null;
  } catch {
    return null;
  }
}

/** Like `readCacheEntry`, ignoring the TTL: the last known data even if expired. */
export function readCacheEntryStale<T>(name: string, key: string): T | null {
  return readCacheEntry<T>(name, Infinity, key);
}

export function writeCacheEntry<T>(name: string, key: string, data: T, max = 50): void {
  updateCacheEntry<T>(name, key, () => data, max);
}

/** Entries on disk; an unreadable (truncated, corrupt) file counts as empty, so it is rewritten
 *  instead of blocking every later write. */
function readEntries<T>(file: string): Record<string, CacheEntry<T>> {
  try {
    if (!existsSync(file)) return {};
    const entries = (JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, CacheEntry<T>> }).entries;
    return entries && typeof entries === "object" ? entries : {};
  } catch {
    return {};
  }
}

/** The keys of a file of entries. */
export function cacheKeys(name: string): string[] {
  return Object.keys(readEntries(join(DIR, name)));
}

/** Read-modify-write of one entry under the file's lock (several OpenCode processes share these
 *  files): `fn` gets what is stored now. Returns what was written (or what `fn` produced, if the
 *  write failed). */
export function updateCacheEntry<T>(name: string, key: string, fn: (prev: T | null) => T, max = 50): T {
  const file = join(DIR, name);
  let next!: T;
  let computed = false;
  try {
    withFileLock(file, () => {
      const entries = readEntries<T>(file);
      const prev = Object.prototype.hasOwnProperty.call(entries, key) ? entries[key]?.data ?? null : null;
      next = fn(prev);
      computed = true;
      delete entries[key];
      entries[key] = { ts: Date.now(), data: next };
      const kept = Object.entries(entries).sort((a, b) => b[1].ts - a[1].ts).slice(0, max);
      atomicWrite(file, JSON.stringify({ entries: Object.fromEntries(kept) }));
    });
  } catch {
    /* best effort: a cache that can't be written is only re-computed */
  }
  return computed ? next : fn(null);
}
