import { call } from "./t3-mcp.mjs";

export async function inspectMaintenance(t, scope, thresholds, now, read = call) {
  const target = { ...scope, threadId: t.threadId };
  const failed = ["failed", "interrupted", "cancelled"].includes(t.status);
  if (failed) return { fault: "failed", faultRunId: t.latestRunId ?? null };
  if (t.status !== "running") return {};
  try {
    const r = await read("t3_thread_read", { ...target, view: "activity", afterPosition: Math.max(0, (t.itemCount ?? 0) - 50), limit: 100, maxCharsPerItem: 1 });
    const runId = r.thread?.activeRunId;
    const activity = (r.items ?? []).filter((i) => i.type !== "user_message" && i.type !== "reasoning" && (!runId || !i.runId || i.runId === runId));
    const run = r.recentRuns?.find((x) => x.runId === runId);
    const lastActivityAt = Math.max(Date.parse(run?.startedAt) || 0, ...activity.map((i) => Date.parse(i.updatedAt) || 0));
    if (r.hasMore || r.thread?.status !== "running" || !lastActivityAt || now - lastActivityAt < thresholds.silenceMinutes * 60000) return {};
    const q = await read("t3_queue", { ...target, action: "list", limit: 1 });
    const queuedRunId = q.items?.[0]?.queuedRunId;
    return { fault: queuedRunId ? "stalled-queued" : "silent", faultRunId: runId ?? null, lastActivityAt, queuedRunId: queuedRunId ?? null };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}
