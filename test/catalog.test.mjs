// models.dev catalogue: aliases matched by the model they stand for ("Fable 5.2" → claude-fable-5-2),
// the fable family, and an old cache served at once while models.dev is downloaded for the next load.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import "./helpers.mjs"; // scratch HOME, before the modules compute their paths

const entry = (id, family, release_date, context, output, input, out) => ({
  id, family, release_date, limit: { context, output }, cost: { input, output: out },
});
const OLD = {
  "claude-fable-5-1": entry("claude-fable-5-1", "claude-fable", "2026-09-01", 1_000_000, 128_000, 10, 50),
  "claude-opus-5-5": entry("claude-opus-5-5", "claude-opus", "2026-09-22", 1_000_000, 128_000, 4, 20),
  "claude-haiku-4-5": entry("claude-haiku-4-5", "claude-haiku", "2025-10-15", 200_000, 64_000, 1, 5),
};
const NEW = {
  ...OLD,
  "claude-fable-5-2": entry("claude-fable-5-2", "claude-fable", "2026-11-09", 1_000_000, 128_000, 8, 40),
  "claude-opus-5-6": entry("claude-opus-5-6", "claude-opus", "2026-12-21", 1_000_000, 128_000, 4, 20),
  "claude-haiku-5-5": entry("claude-haiku-5-5", "claude-haiku", "2026-10-07", 1_000_000, 128_000, 0.1, 0.5),
};

let hits = 0;
let fail = false;
const server = createServer((_req, res) => {
  hits++;
  if (fail) { res.statusCode = 500; res.end("{}"); return; }
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ anthropic: { models: NEW } }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => server.close());
process.env.OPENCODE_MODELS_URL = `http://127.0.0.1:${server.address().port}`;
const { loadAnthropicCatalog, matchCatalog, buildModels } = await import("../dist/plugin/catalog.js");

const OPENCODE_CACHE = join(process.env.HOME, ".cache", "opencode", "models.json");
const OWN_CACHE = join(process.env.HOME, ".acp-model-provider", "models-dev.json");
const LONG_AGO = Date.now() - 90 * 24 * 3600_000;

// What Claude Code 2.x lists (`session/new` → models.availableModels).
const DEFAULT = { id: "default", name: "Default (recommended)", description: "Opus 5.5" };
const OPUS = { id: "opus", name: "Opus 5.5", description: "For complex work and everyday tasks" };
const FABLE = { id: "fable", name: "Fable 5.2", description: "For your toughest challenges" };
const HAIKU = { id: "haiku", name: "Haiku 5.5", description: "Fastest for quick answers" };

test("catalog: an alias takes the model its label names, not merely the newest of its family", () => {
  assert.equal(matchCatalog("fable", NEW, FABLE)?.id, "claude-fable-5-2");
  assert.equal(matchCatalog("default", NEW, DEFAULT)?.id, "claude-opus-5-5"); // not the newer 5.6
  assert.equal(matchCatalog("opus", NEW, OPUS)?.id, "claude-opus-5-5");
  assert.equal(matchCatalog("haiku", NEW, HAIKU)?.id, "claude-haiku-5-5");
  const models = buildModels([DEFAULT, OPUS, FABLE, HAIKU], {}, NEW);
  assert.deepEqual(models.fable.limit, { context: 1_000_000, output: 128_000 });
  assert.equal(models.fable.cost.input, 8);
  assert.deepEqual(models.haiku.limit, { context: 1_000_000, output: 128_000 });
});

test("catalog: a model the catalogue lacks falls back to its family, fable included", () => {
  assert.equal(matchCatalog("fable", OLD, FABLE)?.id, "claude-fable-5-1");
  assert.equal(matchCatalog("claude-fable-5-9", OLD)?.id, "claude-fable-5-1");
  assert.equal(matchCatalog("default", OLD, { name: "Default (recommended)" })?.id, "claude-opus-5-5");
  assert.equal(matchCatalog("mystery", OLD, { name: "Mystery 1.0" }), null);
  // "Sonnet 1M" names no version: no made-up `claude-sonnet-1` entry is picked.
  const odd = { "claude-sonnet-1": entry("claude-sonnet-1", "other", "", 1, 1, 0, 0) };
  assert.equal(matchCatalog("sonnet[1m]", odd, { name: "Sonnet 1M" }), null);
  // Before: no fable family → 200K window, 8K output, no cost.
  assert.deepEqual(buildModels([FABLE], {}, OLD).fable.limit, { context: 1_000_000, output: 128_000 });
});

test("catalog: an old OpenCode cache is served at once and models.dev refreshes it for the next load", async () => {
  mkdirSync(join(process.env.HOME, ".cache", "opencode"), { recursive: true });
  writeFileSync(OPENCODE_CACHE, JSON.stringify({ anthropic: { models: OLD } }));
  utimesSync(OPENCODE_CACHE, new Date(LONG_AGO), new Date(LONG_AGO));
  const first = await loadAnthropicCatalog();
  assert.equal(first["claude-fable-5-2"], undefined, "the old copy comes back without waiting");
  for (let i = 0; i < 100 && !existsSync(OWN_CACHE); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(existsSync(OWN_CACHE), "the download lands in the plugin's own cache");
  const downloads = hits;
  const second = await loadAnthropicCatalog();
  assert.equal(second["claude-fable-5-2"]?.limit.context, 1_000_000, "the fresher copy wins over OpenCode's");
  assert.equal(hits, downloads, "a fresh copy is not downloaded again");
});

test("catalog: the CLI waits for models.dev when every copy is old", async () => {
  writeFileSync(OWN_CACHE, JSON.stringify({ ts: LONG_AGO, data: OLD }));
  const downloads = hits;
  const cat = await loadAnthropicCatalog({ wait: true });
  assert.equal(cat["claude-fable-5-2"]?.id, "claude-fable-5-2");
  assert.equal(hits, downloads + 1);
});

test("catalog: with no copy at all the plugin waits briefly for models.dev", async () => {
  rmSync(OPENCODE_CACHE);
  rmSync(OWN_CACHE);
  const cat = await loadAnthropicCatalog();
  assert.equal(cat["claude-fable-5-2"]?.id, "claude-fable-5-2");
});

test("catalog: a failed download keeps the old copy and is not retried on every load", async () => {
  fail = true;
  try {
    writeFileSync(OWN_CACHE, JSON.stringify({ ts: LONG_AGO, data: OLD }));
    const downloads = hits;
    const cat = await loadAnthropicCatalog({ wait: true });
    assert.equal(cat["claude-fable-5-1"]?.id, "claude-fable-5-1", "the old copy beats none");
    assert.equal(hits, downloads + 1);
    await loadAnthropicCatalog();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(hits, downloads + 1, "no new download right after a failure");
  } finally {
    fail = false;
  }
});

test("catalog: OpenCode's ~5 MB copy is parsed once per version, and not at all when ours is fresher", async () => {
  mkdirSync(join(process.env.HOME, ".cache", "opencode"), { recursive: true });
  const hourAgo = new Date(Date.now() - 3600_000);
  writeFileSync(OWN_CACHE, JSON.stringify({ ts: LONG_AGO - 86400_000, data: OLD })); // older than OpenCode's
  writeFileSync(OPENCODE_CACHE, JSON.stringify({ anthropic: { models: { "claude-fable-5-2": NEW["claude-fable-5-2"] } } }));
  utimesSync(OPENCODE_CACHE, hourAgo, hourAgo);
  assert.ok((await loadAnthropicCatalog())["claude-fable-5-2"], "OpenCode's copy, the fresher one");
  // Same date, other content: the parsed copy is reused (every project's setup used to parse it again).
  writeFileSync(OPENCODE_CACHE, JSON.stringify({ anthropic: { models: { "claude-opus-5-6": NEW["claude-opus-5-6"] } } }));
  utimesSync(OPENCODE_CACHE, hourAgo, hourAgo);
  const reused = await loadAnthropicCatalog();
  assert.ok(reused["claude-fable-5-2"] && !reused["claude-opus-5-6"], "not parsed again for the same version");
  // A newer version is read.
  const now = new Date();
  utimesSync(OPENCODE_CACHE, now, now);
  assert.ok((await loadAnthropicCatalog())["claude-opus-5-6"], "a new version is read");
  // Ours fresher: OpenCode's file isn't read at all, even if it is garbage.
  writeFileSync(OPENCODE_CACHE, "{ not json");
  utimesSync(OPENCODE_CACHE, hourAgo, hourAgo);
  writeFileSync(OWN_CACHE, JSON.stringify({ ts: Date.now(), data: NEW }));
  assert.equal((await loadAnthropicCatalog())["claude-haiku-5-5"]?.id, "claude-haiku-5-5");
});
