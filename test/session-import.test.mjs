import { test } from "node:test";
import assert from "node:assert/strict";

const { selectImport, renderImportList, replayBlocks, buildTranscript, renderImported, MAX_TRANSCRIPT_CHARS } = await import("../dist/plugin/session-import.js");
const { isBridgeNotice, BRIDGE_NOTICE } = await import("../dist/provider/history.js");

const rows = [
  { sessionId: "aaaaaaaa-1111", cwd: "/proj/a", title: "Fix login", updatedAt: "2026-11-01T10:00:00Z" },
  { sessionId: "aaaabbbb-2222", cwd: "/proj/b", title: "Deploy", updatedAt: "2026-11-02T10:00:00Z" },
  { sessionId: "cccccccc-3333", cwd: "/other", title: null },
];

test("selectImport: id or unique prefix imports; ambiguous and filters list", () => {
  assert.equal(selectImport(rows, "aaaaaaaa-1111").kind, "import");
  assert.equal(selectImport(rows, "cccccc").row.sessionId, "cccccccc-3333");
  assert.equal(selectImport(rows, "aaaa").kind, "list"); // < 6 chars: a filter, not a prefix
  assert.equal(selectImport(rows, "aaaaaa").row.sessionId, "aaaaaaaa-1111");
  assert.equal(selectImport(rows, "").rows.length, 3);
  assert.deepEqual(selectImport(rows, "deploy").rows.map((r) => r.sessionId), ["aaaabbbb-2222"]);
  assert.equal(selectImport([{ ...rows[0] }, { ...rows[0], sessionId: "aaaaaaaa-9999" }], "aaaaaaaa").kind, "ambiguous");
});

test("renderImportList: bridge notice, marks linked sessions", () => {
  const text = renderImportList([{ ...rows[0], linkedTo: "ses_1" }], { total: 3, arg: "" });
  assert.ok(isBridgeNotice({ role: "user", content: text }));
  assert.match(text, /already in OpenCode: `ses_1`/);
  assert.match(text, /Showing 1 of 3/);
});

const chunk = (kind, text) => ({ sessionUpdate: kind, content: { type: "text", text } });

test("replayBlocks/buildTranscript: merges chunks, one line per tool, drops thoughts", () => {
  const updates = [
    chunk("user_message_chunk", "fix the "), chunk("user_message_chunk", "bug"),
    chunk("agent_thought_chunk", "hmm"),
    chunk("agent_message_chunk", "Looking."),
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read a.ts", status: "pending" },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
    chunk("agent_message_chunk", "Done."),
  ];
  assert.equal(replayBlocks(updates).length, 4);
  const text = buildTranscript(updates, { sessionId: "s1", cwd: "/p", title: "T" });
  assert.match(text, /\*\*User:\*\* fix the bug/);
  assert.match(text, /↳ tool: Read a\.ts\n/);
  assert.doesNotMatch(text, /hmm/);
  assert.ok(isBridgeNotice({ role: "user", content: text })); // for other models only: never reaches Claude
});

test("buildTranscript: caps the size keeping the tail", () => {
  const updates = [];
  for (let i = 0; i < 100; i++) updates.push(chunk("user_message_chunk", `q${i} ` + "x".repeat(3500)), chunk("agent_message_chunk", `a${i} ` + "y".repeat(3500)));
  const text = buildTranscript(updates, { sessionId: "s", cwd: "/p" });
  assert.ok(text.length < MAX_TRANSCRIPT_CHARS + 1000);
  assert.match(text, /a99 /);
  assert.doesNotMatch(text, /q0 /);
  assert.match(text, /Only the most recent part/);
});

test("renderImported: notice with resume command", () => {
  const text = renderImported({ sessionId: "s1", cwd: "/p", ocSession: "ses_9", messages: 7 });
  assert.ok(text.startsWith(BRIDGE_NOTICE));
  assert.match(text, /claude --resume s1/);
});

test("setImportedLink: length 0 + flag; the next setLink drops the flag", async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  process.env.HOME = mkdtempSync(join(tmpdir(), "acp-home-"));
  const { setImportedLink, setLink, getLink } = await import("../dist/plugin/sessions.js?imp");
  setImportedLink("ses_i", "claude-1", "/proj");
  assert.deepEqual({ ...getLink("ses_i"), ts: 0 }, { acpSessionId: "claude-1", sentHistoryLen: 0, ts: 0, cwd: "/proj", imported: true });
  setLink("ses_i", "claude-1", 2, undefined, undefined, "/proj");
  assert.equal(getLink("ses_i").imported, undefined);
});

test("renderImported: without an agent (outside preset) the notice says it continues on this provider", () => {
  const text = renderImported({ sessionId: "s2", cwd: "/p", ocSession: "ses_10", messages: 3 });
  assert.match(text, /continue on this provider/);
  assert.doesNotMatch(text, /with the `/);
  const named = renderImported({ sessionId: "s2", cwd: "/p", ocSession: "ses_10", messages: 3, agent: "claude" });
  assert.match(named, /continue with the `claude` agent/);
});

