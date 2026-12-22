// `/restart-acp`: what the restart stopped, posted as a bridge notice (never reaches the model).
import { BRIDGE_NOTICE } from "../provider/history.js";
import type { RestartReport } from "../provider/model.js";

export function renderRestart(reports: RestartReport[], failed: string[] = []): string {
  const running = reports.filter((r) => r.hadProcess);
  const sessions = reports.reduce((n, r) => n + r.sessions, 0);
  const interrupted = reports.reduce((n, r) => n + r.interrupted, 0);
  const lines = [BRIDGE_NOTICE, "**Claude Code agent restart** (acpbridge)", ""];
  if (!running.length && !sessions && !failed.length) {
    lines.push("No Claude Code agent was running: the next message starts one.");
    return lines.join("\n");
  }
  for (const f of failed) lines.push(`- Could not restart an agent: ${f}`);
  const pids = running.map((r) => r.pid).filter((p): p is number => typeof p === "number");
  lines.push(`- Agent processes stopped: ${running.length}${pids.length ? ` (pid ${pids.join(", ")})` : ""}`);
  lines.push(`- Claude Code sessions closed: ${sessions}`);
  if (interrupted) lines.push(`- Turns interrupted: ${interrupted} — send those messages again`);
  lines.push("", "The next message starts a new agent and resumes the same Claude Code session; nothing is replayed.");
  return lines.join("\n");
}
