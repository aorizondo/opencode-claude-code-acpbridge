// Model metadata (cost, limits, modalities, …) for the discovered agent models,
// sourced from the authoritative models.dev catalog — the same one OpenCode uses
// and caches in ~/.cache/opencode/models.json. The freshest of that cache and our
// own is used at once; when both are over a day old, models.dev is fetched in the
// background for the next load (OpenCode's own refresh times out on slow links and
// can leave its cache months old). Agent aliases ("default", "opus", "fable"…) map
// to the model the agent labels them with ("Fable 5.2"), else to the latest of their
// family; capabilities are refined with the agent's promptCapabilities.
import { readFileSync, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { readCacheDated, writeCache } from "./cache.js";
import type { DiscoveredModel } from "./discover.js";

const MODELS_DEV_URL = process.env.OPENCODE_MODELS_URL
  ? `${process.env.OPENCODE_MODELS_URL}/api.json`
  : "https://models.dev/api.json";
const OPENCODE_CACHE = join(homedir(), ".cache", "opencode", "models.json");
const TTL = 24 * 60 * 60 * 1000;
/** How long the plugin's setup waits for models.dev when it has no catalogue at all. */
const FETCH_TIMEOUT_MS = 5_000;
/** The download itself: api.json is ~7 MB, which takes well over 5 s on a slow link. */
const REFRESH_TIMEOUT_MS = 180_000;
/** After a failed download, loads in this window don't start another one. */
const RETRY_AFTER_MS = 10 * 60_000;

const DEBUG = !!process.env.ACP_DEBUG;
const dbg = (m: string) => { if (DEBUG) process.stderr.write(`[acp-catalog] ${m}\n`); };

export interface CatalogModel {
  id: string;
  name?: string;
  family?: string;
  attachment?: boolean;
  reasoning?: boolean;
  tool_call?: boolean;
  temperature?: boolean;
  release_date?: string;
  cost?: { input: number; output: number; cache_read?: number; cache_write?: number };
  limit?: { context: number; output: number };
  modalities?: { input: string[]; output: string[] };
}

type Catalog = Record<string, CatalogModel>;

/** OpenCode's copy of models.dev, last read: its date (the file's mtime) and Anthropic models. */
let openCodeRead: { ts: number; data: Catalog | null } | null = null;

/** OpenCode's copy, dated by its mtime. The file holds every provider (~5 MB, ~0.2 s to parse) and the
 *  plugin sets up once per project: it is parsed once per version of the file, and not at all while
 *  the plugin's own copy is at least as fresh (see freshestCopy). */
function openCodeCatalog(ts: number): { ts: number; data: Catalog } | null {
  if (openCodeRead?.ts !== ts) {
    let data: Catalog | null = null;
    try {
      const anth = JSON.parse(readFileSync(OPENCODE_CACHE, "utf8"))?.anthropic?.models;
      data = anth && Object.keys(anth).length ? anth : null;
    } catch { /* unreadable: as if absent */ }
    openCodeRead = { ts, data };
  }
  return openCodeRead.data ? { ts, data: openCodeRead.data } : null;
}

function openCodeDate(): number | null {
  try {
    return existsSync(OPENCODE_CACHE) ? statSync(OPENCODE_CACHE).mtimeMs : null;
  } catch {
    return null;
  }
}

/** The fresher of OpenCode's copy and the plugin's own, comparing dates before reading the big one. */
function freshestCopy(): { ts: number; data: Catalog } | null {
  const ownCopy = readCacheDated<Catalog>("models-dev.json");
  const own = ownCopy && Object.keys(ownCopy.data).length ? ownCopy : null;
  const ocDate = openCodeDate();
  if (ocDate === null || (own && own.ts >= ocDate)) return own;
  return openCodeCatalog(ocDate) ?? own;
}

let refreshing: Promise<Catalog | null> | null = null;
let failedAt = 0;

async function fetchCatalog(): Promise<Catalog | null> {
  try {
    const res = await fetch(MODELS_DEV_URL, { signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const anth: Catalog = ((await res.json()) as any)?.anthropic?.models ?? {};
    if (!Object.keys(anth).length) throw new Error("no Anthropic models in the catalogue");
    writeCache("models-dev.json", anth);
    failedAt = 0;
    dbg(`metadata fetched from models.dev (${Object.keys(anth).length} models)`);
    return anth;
  } catch (e) {
    failedAt = Date.now();
    dbg(`models.dev unavailable: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** One download at a time; it keeps going after a caller stops waiting, for the next load. */
function refreshCatalog(): Promise<Catalog | null> {
  if (!refreshing) {
    const p = fetchCatalog();
    refreshing = p;
    void p.finally(() => { if (refreshing === p) refreshing = null; });
  }
  return refreshing;
}

function within<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); })])
    .finally(() => clearTimeout(timer));
}

/**
 * Anthropic models from models.dev: the freshest of OpenCode's cache and ours. An old one is
 * still served as is (limits and costs seldom change) while a download refreshes it for the next
 * load. Only with no catalogue at all does the plugin wait, and briefly: this runs inside its
 * setup, before the provider registers. `wait` (the CLI) waits for the download instead.
 */
export async function loadAnthropicCatalog(opts: { wait?: boolean } = {}): Promise<Catalog> {
  const best = freshestCopy();
  if (best && Date.now() - best.ts <= TTL) return best.data;
  if (opts.wait) return (await refreshCatalog()) ?? best?.data ?? {};
  if (best) {
    if (Date.now() - failedAt > RETRY_AFTER_MS) void refreshCatalog();
    dbg(`catalogue from ${new Date(best.ts).toISOString()} — refreshing in the background`);
    return best.data;
  }
  return (await within(refreshCatalog(), FETCH_TIMEOUT_MS)) ?? {};
}

const FAMILIES = ["opus", "sonnet", "haiku", "fable", "mythos"];

/** "Fable 5.2" → `claude-fable-5-2`: how the agent labels what an alias stands for. */
function labelledId(label: string | undefined): string | null {
  const m = label ? /\b(opus|sonnet|haiku|fable|mythos)\s+(\d+)(?:\.(\d+))?(?![\w.])/i.exec(label) : null;
  return m ? `claude-${m[1].toLowerCase()}-${m[2]}${m[3] ? `-${m[3]}` : ""}` : null;
}

/**
 * The catalogue entry for an agent model: its own id, else the model its label names (the
 * aliases: "fable" is "Fable 5.2", "default" says "Opus 5.5" in its description), else — for a
 * model the catalogue doesn't list yet — the newest of its family.
 */
export function matchCatalog(
  id: string,
  catalog: Record<string, CatalogModel>,
  labels: { name?: string; description?: string } = {},
): CatalogModel | null {
  if (catalog[id]) return catalog[id];
  const labelled = [labels.name, labels.description].map(labelledId).filter((x): x is string => !!x);
  for (const cid of labelled) if (catalog[cid]) return catalog[cid];
  const lower = id.toLowerCase();
  const name = FAMILIES.find((f) => lower.includes(f)) ?? labelled[0]?.split("-")[1] ?? (lower === "default" ? "opus" : null);
  if (!name) return null;
  const family = `claude-${name}`;
  const inFamily = Object.values(catalog).filter((m) => m.family === family);
  if (!inFamily.length) return null;
  inFamily.sort((a, b) => (b.release_date ?? "").localeCompare(a.release_date ?? ""));
  return inFamily[0];
}

/** Build OpenCode model config objects (models.dev style) for the discovered models. */
export function buildModels(
  agentModels: DiscoveredModel[],
  promptCaps: Record<string, boolean>,
  catalog: Record<string, CatalogModel>,
): Record<string, any> {
  const input = ["text"];
  if (promptCaps.image) input.push("image");
  if (promptCaps.embeddedContext) input.push("pdf");
  if (promptCaps.audio) input.push("audio");

  // Effort levels (Claude Code's `configOptions.effort`) exposed as model variants;
  // selecting one adds `{effort}` to the options → `providerOptions.acp.effort`.
  const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

  const out: Record<string, any> = {};
  for (const am of agentModels) {
    const cat = matchCatalog(am.id, catalog, am);
    // `sonnet[1m]`-style variants (or a `-1m` id segment), not any id that merely contains "1m".
    const is1m = /\[1m\]|(?:^|[-_])1m(?:$|[-_])/i.test(am.id);
    const reasoning = cat?.reasoning ?? true;
    const variants: Record<string, { effort: string }> = {};
    if (reasoning) for (const e of EFFORTS) variants[e] = { effort: e };
    out[am.id] = {
      id: am.id,
      name: (am.name || cat?.name || am.id) + (is1m ? " · extra usage" : ""),
      attachment: !!(promptCaps.image || cat?.attachment),
      reasoning,
      tool_call: true, // OpenCode orquesta
      cost: cat?.cost
        ? { input: cat.cost.input, output: cat.cost.output, cache_read: cat.cost.cache_read ?? 0, cache_write: cat.cost.cache_write ?? 0 }
        : { input: 0, output: 0, cache_read: 0, cache_write: 0 },
      limit: {
        // Only the explicit `[1m]` variants get the 1M window. Advertising 1M for the
        // plain model kept OpenCode's auto-compaction from ever triggering, so the
        // conversation grew unbounded — report the catalogue's real window instead.
        context: is1m ? Math.max(cat?.limit?.context ?? 0, 1_000_000) : cat?.limit?.context ?? 200_000,
        output: cat?.limit?.output ?? 8192,
      },
      modalities: { input: [...input], output: ["text"] },
      ...(Object.keys(variants).length ? { variants } : {}),
    };
  }
  return out;
}
