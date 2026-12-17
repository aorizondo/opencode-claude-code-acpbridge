// Tiny TTL cache under ~/.acp-model-provider/ for agent discovery and the
// models.dev catalog, so we don't spawn the agent / hit the network every boot.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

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
    mkdirSync(DIR, { recursive: true });
    writeFileSync(join(DIR, name), JSON.stringify({ ts: Date.now(), key, data }));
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
  try {
    const file = join(DIR, name);
    const entries = existsSync(file)
      ? ((JSON.parse(readFileSync(file, "utf8")) as { entries?: Record<string, CacheEntry<T>> }).entries ?? {})
      : {};
    delete entries[key];
    entries[key] = { ts: Date.now(), data };
    const kept = Object.entries(entries).sort((a, b) => b[1].ts - a[1].ts).slice(0, max);
    mkdirSync(DIR, { recursive: true });
    writeFileSync(file, JSON.stringify({ entries: Object.fromEntries(kept) }));
  } catch {
    /* ignore */
  }
}
