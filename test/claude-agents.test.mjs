// The user's Claude Code agents: frontmatter, the description cap, where user/project and plugin agents are
// found, and matching the names the agent lists (including `plugin:agent`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { parseAgentMarkdown, capDescription, agentId, agentFiles, installedPlugins, listingState, resolveClaudeAgents, markdownFiles } =
  await import("../dist/plugin/claude-agents.js");

const root = mkdtempSync(join(tmpdir(), "acp-agents-"));
let seq = 0;
const write = (path, text) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
};
/** A fresh config dir under the test root. */
const freshDir = (label) => join(root, `${label}-${seq++}`);

test.after(() => rmSync(root, { recursive: true, force: true }));

test("frontmatter: name and description; the body is the system prompt", () => {
  const parsed = parseAgentMarkdown(`---
name: diagnosis-analyst
description: "Finds root causes in logs"
tools: Read, Grep
model: opus
---

You find root causes.

Be brief.
`);
  assert.equal(parsed.name, "diagnosis-analyst");
  assert.equal(parsed.description, "Finds root causes in logs");
  assert.equal(parsed.prompt, "You find root causes.\n\nBe brief.");
});

test("frontmatter: double quotes are JSON strings (escapes unescaped)", () => {
  const parsed = parseAgentMarkdown('---\ndescription: "Line one\\nsaid \\"hi\\" \\u00e9"\n---\nBody\n');
  assert.equal(parsed.description, 'Line one\nsaid "hi" é');
  // Not valid JSON: the quotes are simply stripped.
  assert.equal(parseAgentMarkdown('---\ndescription: "bad \\x escape"\n---\n').description, "bad \\x escape");
});

test("frontmatter: single quotes unescape '' to '", () => {
  assert.equal(parseAgentMarkdown("---\ndescription: 'it''s the reviewer'\n---\n").description, "it's the reviewer");
});

test("frontmatter: plain scalars continued on indented lines are joined with a space", () => {
  const parsed = parseAgentMarkdown("---\nname: plain-multi\ndescription: Reviews a plan,\n  checks the risks\n    and the owners\ntools: Read\n---\nBody\n");
  assert.equal(parsed.name, "plain-multi");
  assert.equal(parsed.description, "Reviews a plan, checks the risks and the owners");
  assert.equal(parsed.prompt, "Body");
});

test("frontmatter: block scalars, CRLF, no frontmatter, empty values", () => {
  const folded = parseAgentMarkdown("---\r\nname: pattern-analyst\r\ndescription: >\r\n  Finds overlaps\r\n  across plugins\r\n---\r\nBody\r\n");
  assert.equal(folded.description, "Finds overlaps across plugins");
  assert.equal(folded.prompt, "Body");
  const literal = parseAgentMarkdown("---\ndescription: |\n  one\n  two\n---\nBody\n");
  assert.equal(literal.description, "one\ntwo");
  const plain = parseAgentMarkdown("Just a prompt\n");
  assert.equal(plain.name, undefined);
  assert.equal(plain.prompt, "Just a prompt");
  const empty = parseAgentMarkdown("---\nname:\ndescription: \n---\n");
  assert.equal(empty.name, undefined);
  assert.equal(empty.description, undefined);
  assert.equal(empty.prompt, "");
});

test("frontmatter: an empty frontmatter block is accepted (the body follows)", () => {
  const parsed = parseAgentMarkdown("---\n---\nOnly a body\n");
  assert.equal(parsed.name, undefined);
  assert.equal(parsed.prompt, "Only a body");
  assert.equal(parseAgentMarkdown("---\n---").prompt, "");
});

test("description: the first paragraph before any <example>, whitespace collapsed, capped at 500 characters", () => {
  assert.equal(capDescription("Reviews plans.\nChecks risks.\n\nSecond paragraph."), "Reviews plans. Checks risks.");
  assert.equal(capDescription("Use when X.\n<example>\nuser: hi\n</example>"), "Use when X.");
  assert.equal(capDescription("Use when X. <EXAMPLE>blah"), "Use when X.");
  const long = capDescription("word ".repeat(300));
  assert.ok(long.length <= 500, String(long.length));
  assert.ok(long.endsWith("…"));
  assert.equal(capDescription("short"), "short");
});

test("ids: `plugin:agent` becomes `plugin-agent`; a plain name is kept", () => {
  assert.equal(agentId("caveman:reviewer"), "caveman-reviewer");
  assert.equal(agentId("diagnosis-analyst"), "diagnosis-analyst");
});

test("user and project agents: project first, then user (nested user agents too); off sources are not read", () => {
  const cwd = freshDir("cwd");
  const configDir = freshDir("config");
  const project = write(join(cwd, ".claude", "agents", "p.md"), "p");
  const user = write(join(configDir, "agents", "u.md"), "u");
  const nested = write(join(configDir, "agents", "team", "n.md"), "n");
  // Plugin files are not walked here: they come from installed_plugins.json only.
  write(join(configDir, "plugins", "market", "tool", "agents", "x.md"), "x");
  const all = agentFiles({ configDir, cwd, sources: ["project", "user"] });
  assert.equal(all[0], project);
  assert.ok(all.indexOf(user) > 0 && all.includes(nested));
  assert.ok(!all.some((f) => f.includes("plugins")), "no plugin files in the user/project search");
  assert.equal(agentFiles({ configDir, cwd, sources: ["user"] }).includes(project), false, "project off");
  assert.equal(agentFiles({ configDir, cwd, sources: [] }).length, 0, "no sources: nothing");
  assert.deepEqual(markdownFiles(join(root, "does-not-exist")), []);
});

test("installed plugins: version-2 registry, the manifest's name, project scope only for its own project", () => {
  const configDir = freshDir("reg");
  const userInstall = join(configDir, "plugins", "cache", "market", "tool", "1.0.0");
  const projectRoot = freshDir("proj");
  const projectInstall = join(configDir, "plugins", "cache", "market", "local-tool", "2.0.0");
  const elsewhereInstall = join(configDir, "plugins", "cache", "market", "other", "1.0.0");
  mkdirSync(join(userInstall, ".claude-plugin"), { recursive: true });
  writeFileSync(join(userInstall, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tool-name" }));
  mkdirSync(join(projectInstall), { recursive: true });
  mkdirSync(join(elsewhereInstall), { recursive: true });
  writeFileSync(join(configDir, "plugins", "installed_plugins.json"), JSON.stringify({
    version: 2,
    plugins: {
      "tool@market": [{ scope: "user", installPath: userInstall, version: "1.0.0" }],
      "local-tool@market": [
        { scope: "user", installPath: elsewhereInstall, version: "1.0.0" },
        { scope: "project", projectPath: projectRoot, installPath: projectInstall, version: "2.0.0" },
      ],
      "other@market": [{ scope: "project", projectPath: join(root, "elsewhere"), installPath: elsewhereInstall }],
      "gone@market": [{ scope: "user", installPath: join(configDir, "no-such-dir") }],
    },
  }));
  const here = installedPlugins(configDir, projectRoot);
  assert.deepEqual(here.map((p) => p.name), ["tool-name", "local-tool"]);
  assert.equal(here[1].agentsDir, join(projectInstall, "agents"), "the project's install wins for this project");
  const elsewhere = installedPlugins(configDir, freshDir("other-proj"));
  assert.deepEqual(elsewhere.map((p) => p.name), ["tool-name", "local-tool"], "the user install is used, the other project's is not");
  assert.equal(elsewhere[1].agentsDir, join(elsewhereInstall, "agents"));
  assert.deepEqual(installedPlugins(freshDir("no-registry"), projectRoot), []);
});

test("listing state: a new agents directory changes the stamp (so a new agent shows without waiting for the TTL)", () => {
  const cwd = freshDir("stamp-cwd");
  const configDir = freshDir("stamp-config");
  const before = listingState(configDir, cwd, ["user", "project"]).stamp;
  mkdirSync(join(cwd, ".claude", "agents"), { recursive: true });
  assert.notEqual(listingState(configDir, cwd, ["user", "project"]).stamp, before);
  assert.notEqual(listingState(configDir, cwd, ["user"]).stamp, listingState(configDir, cwd, ["user", "project"]).stamp, "sources are part of it");
});

test("project agents: from the folder up to the repository's root, the nearest first", () => {
  const outer = freshDir("walk");
  const configDir = freshDir("walk-config");
  const repo = join(outer, "repo");
  mkdirSync(join(repo, ".git"), { recursive: true });
  const cwd = join(repo, "packages", "app");
  mkdirSync(cwd, { recursive: true });
  write(join(outer, ".claude", "agents", "outside.md"), "o");
  const top = write(join(repo, ".claude", "agents", "same.md"), "top");
  const near = write(join(repo, "packages", ".claude", "agents", "same.md"), "near");
  assert.deepEqual(agentFiles({ configDir, cwd, sources: ["project", "user"] }), [near, top]);
});

/** What `git worktree add <worktree>` writes, in a repository whose common directory is `common`. */
function linkWorktree(worktree, common) {
  const gitDir = join(common, "worktrees", "wt");
  write(join(gitDir, "commondir"), "../..\n");
  write(join(gitDir, "gitdir"), `${join(worktree, ".git")}\n`);
  write(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
}

test("project agents: a linked worktree that brings none gets the main checkout's; a submodule doesn't", () => {
  const top = freshDir("wt");
  const [main, worktree, submodule] = ["main", "worktree", "main/lib"].map((d) => join(top, d));
  const files = (cwd) => agentFiles({ configDir: freshDir("wt-config"), cwd, sources: ["project"] });
  linkWorktree(worktree, join(main, ".git"));
  mkdirSync(join(main, ".git", "modules", "lib"), { recursive: true });
  write(join(submodule, ".git"), "gitdir: ../.git/modules/lib\n");
  const inMain = write(join(main, ".claude", "agents", "a.md"), "a");
  const inFolder = write(join(worktree, "sub", ".claude", "agents", "b.md"), "b");
  assert.deepEqual(files(main), [inMain]);
  assert.deepEqual(files(join(worktree, "sub")), [inFolder, inMain]);
  assert.deepEqual(files(submodule), []);
  const own = write(join(worktree, ".claude", "agents", "a.md"), "a");
  assert.deepEqual(files(worktree), [own], "its own copy is enough");
  rmSync(join(worktree, ".claude"), { recursive: true });
  assert.deepEqual(files(worktree), [inMain]);
  // Moved by hand: the repository no longer knows it, and Claude Code doesn't take it for its worktree.
  renameSync(worktree, `${worktree}-moved`);
  assert.deepEqual(files(`${worktree}-moved`), []);
});

test("project agents: the worktree of a bare repository gets the bare repository's own, not those of the folder it is in", () => {
  const top = freshDir("bare");
  const [bare, worktree] = [join(top, "proj.git"), join(top, "wt")];
  const files = () => agentFiles({ configDir: freshDir("bare-config"), cwd: worktree, sources: ["project"] });
  linkWorktree(worktree, bare);
  write(join(top, ".claude", "agents", "stranger.md"), "s");
  assert.deepEqual(files(), []);
  const inBare = write(join(bare, ".claude", "agents", "b.md"), "b");
  assert.deepEqual(files(), [inBare]);
});

test("the home directory's .claude is the user's, never a project's; folders with nothing of their own share the listing", () => {
  const home = freshDir("home");
  const user = write(join(home, ".claude", "agents", "u.md"), "u");
  const [a, b, project] = ["scratch/1", "scratch/2", "project/sub"].map((d) => join(home, d));
  for (const d of [a, b, project]) mkdirSync(d, { recursive: true });
  const sources = ["project", "user"];
  const saved = process.env.HOME;
  process.env.HOME = home;
  try {
    assert.deepEqual(agentFiles({ configDir: join(home, ".claude"), cwd: a, sources }), [user], "once");
    assert.deepEqual(agentFiles({ configDir: freshDir("own-config"), cwd: a, sources }), [], "not with a config dir of its own");

    const stamp = (cwd) => listingState(join(home, ".claude"), cwd, sources).stamp;
    assert.equal(stamp(a), stamp(b));
    assert.equal(stamp(a), stamp(home));
    const settings = (content) => write(join(home, "project", ".claude", "settings.json"), JSON.stringify(content));
    settings({ permissions: { allow: ["Bash(ls)"] } });
    assert.equal(stamp(project), stamp(a), "settings that have no say in the agents");
    settings({ enabledPlugins: { "tool@market": false } });
    const off = stamp(project);
    assert.notEqual(off, stamp(a), "a project can turn a plugin off, and its agents with it");
    assert.equal(off, stamp(join(home, "project")), "the same project, from any folder of it");
    settings({ enabledPlugins: { "tool@market": true } });
    assert.notEqual(stamp(project), off, "and on again");
    settings({ enabledPlugins: { "tool@market": false }, permissions: { allow: ["Bash(ls)"] } });
    assert.equal(stamp(project), off, "whatever else the file says");
    const everywhere = stamp(a);
    write(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "tool@market": false } }));
    assert.notEqual(stamp(a), everywhere, "the user's own settings turn plugins off too");
  } finally {
    process.env.HOME = saved;
  }
});

test("matching: a user name by frontmatter name, else basename; the first file wins; the frontmatter description wins", () => {
  const a = write(join(root, "m1", "first.md"), "---\nname: diagnosis-analyst\ndescription: From file\n---\nFirst prompt\n");
  const b = write(join(root, "m2", "diagnosis-analyst.md"), "Second prompt\n");
  const c = write(join(root, "m3", "pattern-analyst.md"), "Pattern prompt\n");
  const { agents, missing } = resolveClaudeAgents(
    [{ name: "diagnosis-analyst", description: "From the agent" }, { name: "pattern-analyst", description: "From the agent" }, { name: "ghost" }],
    { files: [a, b, c], plugins: [] },
  );
  assert.deepEqual(agents, [
    { name: "diagnosis-analyst", claudeName: "diagnosis-analyst", description: "From file", prompt: "First prompt" },
    { name: "pattern-analyst", claudeName: "pattern-analyst", description: "From the agent", prompt: "Pattern prompt" },
  ]);
  assert.deepEqual(missing, ["ghost"]);
});

test("matching: `plugin:agent` reads the plugin's own agents/ (direct .md files only), with the id `plugin-agent`", () => {
  const plugin = freshDir("plugin");
  const agentsDir = join(plugin, "agents");
  write(join(agentsDir, "reviewer.md"), "---\nname: reviewer\ndescription: Reviews plans\n---\nReview prompt\n");
  write(join(agentsDir, "sub", "deep.md"), "---\nname: deep\n---\nNot direct\n");
  write(join(agentsDir, "helper.md"), "Helper prompt\n");
  const sources = { files: [], plugins: [{ name: "caveman", agentsDir }] };
  const { agents, missing } = resolveClaudeAgents(
    [{ name: "caveman:reviewer" }, { name: "caveman:helper" }, { name: "caveman:deep" }, { name: "other:reviewer" }],
    sources,
  );
  assert.deepEqual(agents.map((a) => [a.name, a.claudeName, a.description, a.prompt]), [
    ["caveman-reviewer", "caveman:reviewer", "Reviews plans", "Review prompt"],
    ["caveman-helper", "caveman:helper", "Claude Code agent caveman:helper", "Helper prompt"],
  ]);
  assert.deepEqual(missing, ["caveman:deep", "other:reviewer"]);
});

test("matching: an empty body or an id OpenCode can't take is missing; no listed name means no agents", () => {
  const empty = write(join(root, "m4", "silent.md"), "---\nname: silent\n---\n");
  const { agents, missing } = resolveClaudeAgents([{ name: "silent" }, { name: "bad name!" }], { files: [empty, write(join(root, "m5", "bad name!.md"), "x")], plugins: [] });
  assert.deepEqual(agents, []);
  assert.deepEqual(missing, ["silent", "bad name!"]);
  assert.deepEqual(resolveClaudeAgents([], { files: [empty], plugins: [] }), { agents: [], missing: [] });
});

test("matching: unreadable files are skipped; the description is capped", () => {
  const { agents } = resolveClaudeAgents([{ name: "ok", description: "x ".repeat(400) }], { files: ["/nope/broken.md", "/nope/ok.md"], plugins: [] }, (file) => {
    if (file.endsWith("broken.md")) throw new Error("EACCES");
    return "ok prompt";
  });
  assert.deepEqual(agents.map((a) => a.name), ["ok"]);
  assert.ok(agents[0].description.length <= 500);
});
