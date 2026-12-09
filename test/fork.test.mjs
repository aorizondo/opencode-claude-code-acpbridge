// Forks OpenCode made of a linked session (`session.fork`): the child's agent session is forked
// from the parent's, so the parent's prompt cache carries over and only the new messages go out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setup, opts, run, sys, user, asst, decisions } from "./helpers.mjs";

const { getLink } = await import("../dist/plugin/sessions.js");
const { forkInfoOf, forkParentOf } = await import("../dist/plugin/fork.js");
const { boundaryType } = await import("../dist/provider/fork.js");

const SYS = sys("You are the build agent.");
const AGENT = { name: "claude-agent-acp", version: "0.112.0" };
const slug = process.cwd().replace(/[^a-zA-Z0-9]/g, "-");
const line = (o) => JSON.stringify(o) + "\n";

async function reply(agent, sid, r, text) {
  await agent.chunk(sid, text);
  agent.endTurn(sid, { stopReason: "end_turn" });
  return r.done;
}

function transcriptDir() {
  const configDir = mkdtempSync(join(tmpdir(), "acp-cfg-"));
  const dir = join(configDir, "projects", slug);
  mkdirSync(dir, { recursive: true });
  return { configDir, dir };
}

/** The provider options the plugin sends a fork: its parent's registry link and OpenCode's cut. */
const forkOf = (link, boundary = { type: "through", messageID: "msg_parent" }) => ({ parent: forkParentOf(link), boundary });

/** A parent conversation with two turns (uno, dos), linked in the registry like any other. */
async function parentOf(session, agentOpts = { agentInfo: AGENT }) {
  const s = setup({ agent: agentOpts, claudeCode: { historyMode: "v2" } });
  const r1 = run(s.model, opts([SYS, user("uno")], { session }));
  const ns = await s.agent.next("newSession");
  await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
  await reply(s.agent, ns.sessionId, r1, "R1");
  const r2 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos")], { session }));
  await s.agent.next("prompt", (e) => /dos/.test(e.text));
  await reply(s.agent, ns.sessionId, r2, "R2");
  return { s, acp: ns.sessionId, link: getLink(session) };
}

test("boundaryType: only `before` and `through` are known cuts", () => {
  assert.equal(boundaryType({ type: "before", messageID: "m" }), "before");
  assert.equal(boundaryType({ type: "through", messageID: "m" }), "through");
  assert.equal(boundaryType({ type: "sideways" }), undefined);
  assert.equal(boundaryType(undefined), undefined);
});

test("plugin: the fork relation comes from the session info; a session that is not a fork has none", () => {
  assert.deepEqual(forkInfoOf({ fork: { sessionID: "ses_p", boundary: { type: "through", messageID: "m" } } }), {
    parentID: "ses_p", boundary: { type: "through", messageID: "m" },
  });
  assert.equal(forkInfoOf({ location: { directory: "/x" } }), undefined);
  // a parent that was never linked gives the provider nothing to fork
  assert.equal(forkParentOf(getLink("ses_fork_never_linked")), undefined);
});

test("fork of a complete parent history: the parent's session is forked, only the new messages are sent", async () => {
  const { s, acp, link } = await parentOf("ses_fp_whole");
  try {
    assert.equal(link.sentHistoryLen, 3);
    const r = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos"), asst("R2"), user("tres")], {
      session: "ses_fp_child", extra: { forkOf: forkOf(link) },
    }));
    const fk = await s.agent.next("forked");
    assert.equal(fk.from, acp, "the parent's agent session is the one forked");
    assert.equal(s.agent.log.find((e) => e.type === "forkRaw").params.cursorId, undefined, "the whole session, no cut");
    const p = await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.match(p.text, /tres/);
    assert.doesNotMatch(p.text, /uno|dos|R1|R2/, "no replay of the history");
    assert.equal(s.agent.log.filter((e) => e.type === "newSession").length, 1, "only the parent's session was ever created");
    await reply(s.agent, fk.sessionId, r, "R3");
    const d = (await decisions("ses_fp_child")).find((x) => x.decision === "fork-of-parent");
    assert.deepEqual([d.cut, d.at, d.parent], ["whole", 3, acp]);
    assert.equal(getLink("ses_fp_child").acpSessionId, fk.sessionId, "the registry links the child to the fork");
  } finally { s.done(); }
});

test("fork with a boundary the bridge does not know: the history is replayed into a new session", async () => {
  const { s, link } = await parentOf("ses_fp_bnd");
  try {
    const r = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos"), asst("R2"), user("tres")], {
      session: "ses_fp_bnd_child", extra: { forkOf: forkOf(link, { type: "sideways" }) },
    }));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /uno/, "replayed");
    assert.equal(s.agent.log.filter((e) => e.type === "forkSession").length, 0);
    await reply(s.agent, ns.sessionId, r, "R3");
    const d = (await decisions("ses_fp_bnd_child")).find((x) => x.decision === "fork-of-parent-skipped");
    assert.equal(d.reason, "boundary unknown");
  } finally { s.done(); }
});

test("parent without a link: nothing is offered to fork, and the child replays", async () => {
  const s = setup();
  try {
    const r = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos")], { session: "ses_fp_nolink" }));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /uno/);
    assert.equal(s.agent.log.filter((e) => e.type === "forkSession").length, 0);
    await reply(s.agent, ns.sessionId, r, "R2");
  } finally { s.done(); }
});

test("unstable_forkSession fails: the child falls back to a replay and the reason is recorded", async () => {
  const { s, link } = await parentOf("ses_fp_fail", { agentInfo: AGENT, forkFails: true });
  try {
    const r = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos"), asst("R2"), user("tres")], {
      session: "ses_fp_fail_child", extra: { forkOf: forkOf(link) },
    }));
    const ns = await s.agent.next("newSession");
    const p = await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    assert.match(p.text, /uno/, "replayed");
    assert.match(p.text, /tres/);
    assert.ok(s.agent.log.some((e) => e.type === "forkRaw"), "the fork was attempted");
    await reply(s.agent, ns.sessionId, r, "R3");
    const d = (await decisions("ses_fp_fail_child")).find((x) => x.decision === "fork-of-parent-skipped");
    assert.equal(d.reason, "fork failed: Internal error — fork not possible");
  } finally { s.done(); }
});

test("fork cut before the parent's last turn: forked at the matching rewind point, the rest is sent", async () => {
  const { configDir, dir } = transcriptDir();
  const s = setup({ agent: { agentInfo: AGENT }, claudeCode: { configDir, historyMode: "v2" } });
  try {
    const r1 = run(s.model, opts([SYS, user("uno")], { session: "ses_fp_cp" }));
    const ns = await s.agent.next("newSession");
    await s.agent.next("prompt", (e) => e.sessionId === ns.sessionId);
    await reply(s.agent, ns.sessionId, r1, "R1");
    // what Claude Code wrote for turn 1, then the start of turn 2 (its rewind point is a-1)
    const file = join(dir, `${ns.sessionId}.jsonl`);
    writeFileSync(file, line({ type: "user", uuid: "u-0", message: { role: "user", content: [{ type: "text", text: "uno" }] } })
      + line({ type: "assistant", uuid: "a-1" }));
    const r2 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("dos")], { session: "ses_fp_cp" }));
    await s.agent.next("prompt", (e) => /dos/.test(e.text));
    appendFileSync(file, line({ type: "user", uuid: "u-1", message: { role: "user", content: [{ type: "text", text: "dos" }] } })
      + line({ type: "assistant", uuid: "a-2" }));
    await reply(s.agent, ns.sessionId, r2, "R2");
    const link = getLink("ses_fp_cp");
    assert.equal(link.checkpoints[0].uuid, "a-1");
    // the child was cut before "dos" and then got another message
    const r3 = run(s.model, opts([SYS, user("uno"), asst("R1"), user("otro")], { session: "ses_fp_cp_child", extra: { forkOf: forkOf(link) } }));
    const fk = await s.agent.next("forked");
    assert.equal(fk.from, ns.sessionId);
    assert.equal(s.agent.log.find((e) => e.type === "forkRaw").params.cursorId, "before:u-1");
    const p = await s.agent.next("prompt", (e) => e.sessionId === fk.sessionId);
    assert.match(p.text, /otro/);
    assert.doesNotMatch(p.text, /uno|dos/);
    await reply(s.agent, fk.sessionId, r3, "R3");
    const d = (await decisions("ses_fp_cp_child")).find((x) => x.decision === "fork-of-parent");
    assert.deepEqual([d.cut, d.at], ["checkpoint", 2]);
  } finally { s.done(); }
});
