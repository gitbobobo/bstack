#!/usr/bin/env node
// 巡检一轮的脚本骨架：主代理读 start 的决策包、研判与补货、审批决定、跑 run 与 finish。
//
// 用法（--dir 缺省为本轮隔离目录 /tmp/t3-patrol/round-<时间戳>，review/run/finish 自动沿用最近目录）：
//   node patrol-round.mjs start [--self <本线程 id>] [--dir <目录>]
//       进程内跑完整快照（写 <dir>/snapshot.json），并发代挂缺失的 PR 监听、预取研判证据与设备锁核查、生成补货切片；
//       stdout 输出决策包（字段见 packOf）。省略 --self 时自动读取本机 t3_thread_list.currentThreadId。
//   node patrol-round.mjs review <judge-N.out.json …> [--dir <目录>]
//       合并研判结果到 <dir>/decisions.json，输出一行一条的审批表；主代理改 decisions.json 即可否决或修改。
//   node patrol-round.mjs run [--dir <目录>]
//       执行 decisions.json：交接入账/销账，calls 逐条调用并回读（消息用快退避等待对应 run 启动，默认最多 30 秒；改名、settle 核状态）。
//       每次写后落盘，重跑只补缺失调用与回读；失败核实后置对应 results[i]=null。
//   node patrol-round.mjs finish [--dispatch <dispatch-queue 输出>] [--dir <目录>]
//       写线程状态表与本轮记账，stdout 输出报告骨架（Markdown）。
// 研判结果（每项一条线程）：{ environmentId, threadId, link, title, kind, action, summary, calls?, handoff?, handoffResolve?,
//   closeout?, waitFor?, recheckMinutes?, needsUser?, blocker? }，格式见 references/judge.md。

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, connect, hasSession, NO_SESSION, pool } from "./t3-mcp.mjs";
import { isSettle, runCalls, watchAll } from "./patrol-batch.mjs";
import { inspectMaintenance } from "./patrol-maintenance.mjs";
import { PATROL_MODEL } from "./patrol-config.mjs";
import { deviceCheckLocal, deviceToolName, prEvidence, threadEvidence } from "./patrol-evidence.mjs";
import { startRefill, readRound, requireRefillReceipt } from "./patrol-refill.mjs";
import { runSnapshot } from "./patrol-snapshot.mjs";
import { prGateFailed } from "./patrol-triage.mjs";
import { commitRound, loadState, managedKeys, putHandoff, recordDecisions, resolveHandoff, saveState, threadKey } from "./patrol-state.mjs";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const DISPATCH = join(SCRIPTS, "..", "..", "t3-dispatch", "scripts");
const ACTIONS = ["send", "interrupt", "settle", "rename", "handoff", "none", "report"];

// 研判输入：每批同一环境，最多 size 条；有事候选、过滤外失败、静默线程的命名、来源不在候选里的待交接。
export function judgeBatches(snap, { size = 4 } = {}) {
  const batches = [];
  const handoffs = snap.pendingHandoffs ?? [];
  const seen = new Set();
  for (const env of snap.environments ?? []) {
    if (env.error) continue;
    const items = [];
    for (const c of env.candidates ?? []) {
      if (c.triage === "hot") items.push({ kind: "hot", ...c });
      else if ((env.needsRenameThreads ?? []).some((r) => r.id === c.id)) items.push({ kind: "rename", ...c, ...(env.needsRenameThreads.find((r) => r.id === c.id)) });
      seen.add(threadKey(env.environmentId, c.id));
    }
    for (const f of env.failedThreads ?? []) if (f.source === "filtered") items.push({ kind: "failed", ...f });
    for (const m of env.maintenance ?? []) items.push({ ...m, kind: "maintenance" });
    for (const x of env.patrolExcluded ?? []) seen.add(threadKey(env.environmentId, x.id));
    for (const h of handoffs) {
      if (h.sourceEnvironmentId === env.environmentId && !seen.has(threadKey(h.sourceEnvironmentId, h.sourceThreadId))) items.push({ kind: "handoff", id: h.sourceThreadId, link: h.sourceLink, title: h.task, pendingHandoff: h });
    }
    for (const it of items) {
      const h = handoffs.find((x) => x.sourceEnvironmentId === env.environmentId && x.sourceThreadId === it.id);
      if (h && !it.pendingHandoff) it.pendingHandoff = h;
    }
    for (let i = 0; i < items.length; i += size) batches.push({ environmentId: env.environmentId, alias: env.alias ?? env.label, items: items.slice(i, i + size) });
  }
  return batches;
}

const poolText = (cap) => (cap?.pools ?? []).map((p) => `${p.name} ${p.used}/${p.max}`).join("，");

export function packOf(snap, { dir, batches, watch = [], dispatch, issueSync = null }) {
  const envs = (snap.environments ?? []).map((e) => ({
    alias: e.alias ?? e.label, environmentId: e.environmentId,
    ...(e.error ? { error: e.error } : {
      ...e.checks,
      capacity: poolText(e.capacity), ...(e.capacity?.blocked?.length ? { blocked: e.capacity.blocked } : {}),
      ...(e.capacity?.unverifiedThreads?.length ? { unverified: e.capacity.unverifiedThreads.length } : {}),
    }),
  }));
  const failedWatch = watch.filter((w) => w.error);
  const pendingWatch = watch.filter((w) => w.needsMainThread).map((w) => ({
    ...(w.environmentId ? { environmentId: w.environmentId } : {}),
    threadId: w.threadId,
    url: w.url,
  }));
  const warnings = [...(snap.config?.warnings ?? []), ...(snap.environmentsFile?.warnings ?? [])];
  const ef = snap.environmentsFile ?? {};
  if (ef.unlisted?.length || ef.missing?.length) warnings.push(`environments.json 与本轮环境不一致：unlisted ${ef.unlisted?.length ?? 0}，missing ${ef.missing?.length ?? 0}，按 snapshot.md「设备对照」重认`);
  return {
    dir, snapshot: join(dir, "snapshot.json"), generatedAt: snap.generatedAt,
    triage: snap.triage, lastRound: snap.lastRound, modelSelection: PATROL_MODEL,
    ...(warnings.length ? { warnings } : {}),
    ...([...(snap.config?.errors ?? []), ...(ef.errors ?? [])].length ? { errors: [...(snap.config?.errors ?? []), ...(ef.errors ?? [])] } : {}),
    unreachable: (snap.unreachable ?? []).map((u) => u.alias ?? u.label),
    environments: envs,
    watch: {
      added: watch.filter((w) => w.result).length,
      skipped: watch.filter((w) => w.skipped).length,
      failed: failedWatch.map((w) => `${w.url}：${w.error}`),
      ...(pendingWatch.length ? { pending: pendingWatch } : {}),
    },
    ...(issueSync && (issueSync.synced?.length || issueSync.errors?.length) ? { issueSync } : {}),
    judge: batches.map((b, i) => ({ file: join(dir, `judge-${i + 1}.json`), out: join(dir, `judge-${i + 1}.out.json`), env: b.alias, items: b.items.length })),
    handoffs: (snap.pendingHandoffs ?? []).map((h) => ({ source: h.sourceLink, target: h.targetEnvironmentId ?? (h.candidates ?? []).map((c) => c.label ?? c.targetEnvironmentId).join("/"), blocker: h.blocker, launched: h.launchedThreadLink ?? null })),
    dispatch,
  };
}

export const recoveryMessage = "【巡检恢复】请在原工作区核对已有工作，恢复到故障前的中断点，保留排队中的用户指令。本次维护只核验恢复情况。";
const deviceQuery = "调用无参 device_list，若有 open 则逐个按 hostId/deviceId 执行 device_close（Simlock/EAS 传 shutdown:true）并复查。Code Mode 每次查询单独执行 `const r = await tools['<实际 T3 工具名>'].device_list({}); return {open:r.open,hostStatuses:r.hostStatuses}`。回报 open 与失败项。";
const deviceStep = "本次请实际" + deviceQuery;
export const deviceCheckMessage = "【巡检】收结前核查设备锁：巡检未读到有效回执，本次请实际" + deviceQuery + "只核设备，不等确认。";
const cleanupStep = "若仍绑定未留壳的链接树，核实工作区干净、改动已合入且无他用后，按 `$git-prefs` 在当前树根运行 `empty-worktree.mjs` 留壳并删本地分支。";
export const cleanupMessage = "【巡检】收结前回收当前工作树：" + cleanupStep + deviceStep + "只处理以上事项，不等确认。";
const issueStep = "Fast Ship 全需求落地时补挂合并 PR、置工作流 done 并回读两项，保留开关状态（open + done 即完成，无需询问关单）；仍有必交段则保持进行中并说明。";
export const issueCloseoutMessage = "【巡检】收结前核对来源问题状态：按 `$pr-finish` 同步。" + issueStep + cleanupStep + deviceStep + "一次回报问题状态、回收结果和设备锁，只处理以上事项，不等确认。";
export const reviewMessage = "【巡检】交回后有新的失败审查。请核对本线 PR、当前 HEAD 和轮次，按原任务与 `$pr-review-loop` 复核迟到意见，沿用原预算，回报处理依据、剩余门禁和冲突。仅恢复原授权的复审，不扩大范围，不合并。";
export const finishMessage = "【巡检】本线 PR 审查已收敛，请按 `$pr-finish` 整合并清基线；复核当前 HEAD，必需检查通过且无 blocker 才合并，否则回报阻塞。" + issueStep + "合并后回报交接、问题状态、工作树回收和设备锁。" + deviceStep + "不要等我确认。";

const QUEUED_STATUS = new Set(["preparing", "queued", "starting"]);
const LIVE_STATUS = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const isSettleCandidate = (it) => {
  if (it.kind === "rename") return false;
  if (it.kind === "maintenance") return Boolean(it.mergedIdle || it.pendingHandoff);
  const hasOpen = (it.prHealth ?? []).length > 0 || (it.prs ?? []).some((p) => /:open\b/.test(p));
  const hasMerged = (it.prs ?? []).some((p) => /:merged\b/.test(p));
  if (it.pendingHandoff?.launchedThreadLink && it.handoffTarget?.hasWorkActivity) return true;
  if (!hasOpen && hasMerged) return true;
  if (!hasOpen && it.status === "completed" && !it.pendingHandoff) return true;
  return false;
};

function contextOf(snap) {
  return {
    environments: (snap.environments ?? []).map((e) => ({
      alias: e.alias ?? e.label,
      environmentId: e.environmentId,
      ...(e.error ? { error: e.error } : {
        capacity: poolText(e.capacity),
        ...(e.capacity?.blocked?.length ? { blocked: e.capacity.blocked } : {}),
        ...(e.capacity?.freeByRepo ? { freeByRepo: e.capacity.freeByRepo } : {}),
        projects: e.projects ?? [],
      }),
    })),
    unreachable: (snap.unreachable ?? []).map((u) => u.alias ?? u.label),
    ...(snap.handoffPredecessors?.length ? { handoffPredecessors: snap.handoffPredecessors } : {}),
    openThreads: (snap.environments ?? []).flatMap((e) => (e.openThreads ?? []).map((t) => ({
      env: e.alias ?? e.label,
      id: t.id,
      title: t.title,
      status: t.status,
      ...(t.prs?.length ? { prs: t.prs } : {}),
    }))),
  };
}

// 预取研判所需轻量证据（尾活动、排队项、设备锁、问题 PR 详情），避免反复手工补读与重跑快照。
async function prefetchJudge(snap, batches) {
  const localEnvironmentId = snap.localEnvironmentId ?? null;
  const tasks = [];
  for (const b of batches) {
    for (const it of b.items) {
      if (it.kind === "rename") continue;
      tasks.push({ envId: b.environmentId, it });
    }
  }
  const results = await pool(tasks, 4, async ({ envId, it }) => {
    const key = threadKey(envId, it.id);
    const needQueue = QUEUED_STATUS.has(it.status) || it.fault === "stalled-queued";
    const needDevices = isSettleCandidate(it);
    const ev = await threadEvidence(`${it.id}@${envId}`, { items: 12, chars: 500, queue: needQueue, devices: needDevices, localEnvironmentId });
    const needPrs = [];
    if (it.kind === "hot" && it.openPrUrls) {
      const stalePrs = new Set((it.prs ?? []).filter((p) => p.includes("(stale)")).map((p) => p.split(":")[0]));
      for (const h of it.prHealth ?? []) {
        const tag = h.repo ? `${h.repo}${h.pr}` : null;
        if (!tag || !it.openPrUrls[tag]) continue;
        const hasFail = prGateFailed(h);
        const overduePending = (h.checks ?? []).some((c) => c.state === "pending" && Date.parse(c.at ?? "") && Date.now() - Date.parse(c.at) >= (snap.config?.thresholds?.reviewWaitMinutes ?? 30) * 60000);
        if (stalePrs.has(tag) || hasFail || overduePending || it.needsConvergenceAudit) needPrs.push(`${tag}@${it.openPrUrls[tag]}`);
      }
    }
    const prDetails = needPrs.length ? await pool(needPrs, 3, (spec) => prEvidence(spec, { chars: 500 })) : [];
    return [key, {
      ...(ev.error ? { evidenceError: ev.error } : {
        evidence: {
          task: ev.task,
          recentRuns: ev.recentRuns,
          ...(ev.queue ? { queue: ev.queue } : {}),
          activity: ev.activity,
        },
        ...(ev.deviceCheck ? { deviceCheck: ev.deviceCheck } : {}),
      }),
      ...(prDetails.length ? { prDetails } : {}),
    }];
  });
  return new Map(results);
}

export function judgeInput(snap, batch, { out, prefetched = null } = {}) {
  const items = prefetched
    ? batch.items.map((it) => {
        const extra = prefetched.get(threadKey(batch.environmentId, it.id));
        return extra ? { ...it, ...extra } : it;
      })
    : batch.items;
  return {
    generatedAt: snap.generatedAt, lastRound: snap.lastRound,
    thresholds: snap.config?.thresholds, convergenceAudit: snap.config?.convergenceAudit, modelSelection: PATROL_MODEL,
    environment: { alias: batch.alias, environmentId: batch.environmentId },
    context: contextOf(snap),
    items, out,
    ...(batch.items.some((i) => i.kind === "maintenance" || (i.scope === "pr-closeout" && i.fault)) ? { maintenanceRecoveryMessage: recoveryMessage } : {}),
    ...(batch.items.some(isSettleCandidate) ? { maintenanceDeviceCheckMessage: deviceCheckMessage, maintenanceCleanupMessage: cleanupMessage, maintenanceIssueCloseoutMessage: issueCloseoutMessage } : {}),
    ...(batch.items.some((i) => i.lateReview) ? { maintenanceReviewMessage: reviewMessage } : {}),
    ...(batch.items.some((i) => i.openPrIdle || i.baselineReview || i.kind === "hot") ? { maintenanceFinishMessage: finishMessage } : {}),
    commands: {
      evidence: `node ${join(SCRIPTS, "patrol-evidence.mjs")} --thread <threadId>@${batch.environmentId} [--pr <owner/repo#N>@<PR URL>] [--after <position>] [--queue] [--devices]`,
    },
  };
}

// 执行边界以快照身份为准，整批校验先于任何副作用。
const closeoutMessages = new Set([deviceCheckMessage, cleanupMessage, issueCloseoutMessage, reviewMessage, finishMessage]);
const isAllowedSendArgs = (args) => !Object.keys(args ?? {}).some((k) => !["threadId", "environmentId", "mode", "message"].includes(k));

export function validateMaintenance(snap, decisions, persistent = managedKeys()) {
  const managed = new Set(persistent);
  const confirmed = new Set(decisions.filter((d) => hasRef(d.prEvidence)).map((d) => threadKey(d.environmentId, d.threadId)));
  const sentCloseouts = new Set();
  const restricted = new Map();
  for (const env of snap.environments ?? []) {
    for (const t of env.candidates ?? []) {
      const key = threadKey(env.environmentId, t.id);
      if (t.scope !== "pr-closeout" || persistent.has(key)) continue;
      if (confirmed.has(key)) managed.add(key);
      else restricted.set(key, { ...t, needsRename: t.needsRename || env.needsRenameThreads?.some((r) => r.id === t.id) });
    }
    for (const item of [...(env.patrolExcluded ?? []), ...(env.maintenance ?? [])]) {
      restricted.set(threadKey(env.environmentId, item.id), item);
    }
  }
  const canCloseOrHandoff = (item) => Boolean(item?.mergedIdle || item?.pendingHandoff);
  const maintenanceCloseoutOutcomes = new Set(["no-followup", "accepted", "cancelled"]);
  for (const d of decisions) {
    const key = threadKey(d.environmentId, d.threadId);
    const item = restricted.get(key) ?? (managed.has(key) ? null : {});
    for (const h of [d.handoff, d.handoffResolve].filter(Boolean)) {
      const sKey = sourceKey(h);
      const sItem = restricted.get(sKey);
      if (!managed.has(sKey) && !(sItem && canCloseOrHandoff(sItem))) throw new Error("maintenance 禁止交接");
      if (item && sKey !== key) throw new Error("maintenance 交接来源不符");
    }
    if (item) {
      const allowClose = canCloseOrHandoff(item);
      const allowedActions = allowClose
        ? ["none", "report", "rename", "send", "interrupt", "handoff", "settle"]
        : ["none", "report", "rename", "send", "interrupt"];
      const badCloseout = d.closeout && (!allowClose || d.action !== "settle" || !maintenanceCloseoutOutcomes.has(d.closeout.outcome));
      if ((!allowClose && (d.handoff || d.handoffResolve)) || badCloseout || !allowedActions.includes(d.action)) throw new Error("maintenance 动作越界");
    }
    for (const c of d.calls ?? []) {
      const target = threadKey(c.args?.environmentId, c.args?.threadId);
      if (c.tool === "t3_thread_send" && closeoutMessages.has(c.args?.message)) {
        if (sentCloseouts.has(target)) throw new Error("同一目标的收尾缺项须合成一条消息");
        sentCloseouts.add(target);
      }
      if (!item && !restricted.has(target) && (!c.args?.threadId || managed.has(target))) continue;
      if (!item || key !== target) throw new Error("maintenance 调用目标不符");
      if (item.needsRename && c.tool === "t3_thread_update" && c.args.action === "rename" && hasRef(c.args.title)) continue;
      if (canCloseOrHandoff(item) && d.action === "settle" && isSettle(c) && maintenanceCloseoutOutcomes.has(d.closeout?.outcome) && hasRef(d.closeout?.evidenceRef) && hasRef(d.closeout?.deviceRef)) continue;
      if (canCloseOrHandoff(item) && d.action === "send" && c.tool === "t3_thread_send" && [deviceCheckMessage, cleanupMessage, issueCloseoutMessage].includes(c.args.message) && isAllowedSendArgs(c.args)) continue;
      if (item.lateReview && hasRef(d.reviewEvidence) && d.action === "send" && c.tool === "t3_thread_send" && c.args.message === reviewMessage && isAllowedSendArgs(c.args)) continue;
      if ((item.openPrIdle || (item.baselineReview && hasRef(d.baselineEvidence))) && d.action === "send" && c.tool === "t3_thread_send" && c.args.message === finishMessage && isAllowedSendArgs(c.args)) continue;
      if (c.tool === "t3_thread_send" && (c.args.message !== recoveryMessage || !isAllowedSendArgs(c.args))) throw new Error("maintenance 续跑只允许研判输入中的恢复、收尾、工作树回收、来源问题核对或设备锁核验消息");
      if (item.fault && ["send", "interrupt"].includes(d.action) && hasRef(d.recoveryEvidence) && ["t3_thread_interrupt", "t3_thread_send"].includes(c.tool)) continue;
      throw new Error("maintenance 只允许命名、有证据的故障恢复、已收敛 PR 收尾或已合并收尾结案/交接");
    }
  }
}

// 与研判解耦：补读失败、已有空锁证据或同一请求仍未解决时，不再唤醒目标。
export function deviceRequestBlock(ev) {
  const check = ev.deviceCheck;
  if (!check || check.needsReadback) return ev.error ?? check?.reason ?? "需补读设备锁证据";
  if (check.verified) return "已有设备锁证据，改核结案：" + check.evidenceRef;
  const prior = ev.activity?.findLast((i) => i.type === "user_message" && i.text?.startsWith("【巡检】收结前核查设备锁：巡检未读到有效回执"));
  if (prior && !ev.activity.some((i) => i.pos > prior.pos && i.type === "dynamic_tool" && (i.deviceOpened || deviceToolName(i.title) === "device_open"))) {
    return "已请求核验且未见新开设备，核对原回执或记录阻塞";
  }
  return null;
}

export async function refreshRecovery(snap, d, read = call) {
  const env = snap.environments.find((e) => e.environmentId === d.environmentId);
  const item = env?.maintenance?.find((m) => m.id === d.threadId) ??
    (!hasRef(d.prEvidence) && env?.candidates?.find((t) => t.scope === "pr-closeout" && t.id === d.threadId));
  const pendingCalls = (d.calls ?? []).filter((c, i) => !d.results?.[i] && c.tool !== "t3_thread_update");
  if (!item || !pendingCalls.length) return;
  const scope = { environmentId: d.environmentId };
  const r = await read("t3_thread_read", { ...scope, threadId: d.threadId, limit: 1, maxCharsPerItem: 1 });
  const hasRecoveryCall = pendingCalls.some((c) => c.tool === "t3_thread_interrupt" || (c.tool === "t3_thread_send" && c.args?.message === recoveryMessage));
  if (hasRecoveryCall) {
    const health = await inspectMaintenance({ ...r.thread, threadId: d.threadId }, scope, snap.config.thresholds, Date.now(), read);
    if (!item.faultRunId || health.faultRunId !== item.faultRunId || health.fault !== item.fault ||
        health.lastActivityAt !== item.lastActivityAt || health.queuedRunId !== item.queuedRunId || r.thread?.status !== item.status) {
      throw new Error("maintenance 故障证据已变化或缺少 run 身份，请重新研判");
    }
  }
  const hasCloseoutCall = pendingCalls.some((c) => isSettle(c) || (c.tool === "t3_thread_send" && closeoutMessages.has(c.args?.message)));
  if (hasCloseoutCall) {
    if (LIVE_STATUS.has(r.thread?.status) || (item.latestRunId && r.thread?.latestRunId !== item.latestRunId)) {
      throw new Error("maintenance 线程已有新活动，请重新研判");
    }
  }
}

export function mergeDecisions(lists) {
  const out = new Map();
  for (const d of lists.flat()) {
    if (!d?.threadId || !ACTIONS.includes(d.action)) throw new Error(`研判结果缺 threadId 或 action 无效：${JSON.stringify(d).slice(0, 200)}`);
    out.set(threadKey(d.environmentId, d.threadId), d);
  }
  return [...out.values()];
}

export const reviewLine = (d) => [
  [d.title ?? d.threadId, d.kind, d.action, d.summary,
    ...(d.calls ?? []).map((c) => `${c.tool}${c.args?.title ? `「${c.args.title}」` : ""}`),
    d.handoff ? `交接：→${d.handoff.targetEnvironmentId ?? (d.handoff.candidates?.map((c) => c.label ?? c.targetEnvironmentId).join("/") || "待定")}${d.handoff.launch ? ` 建线「${d.handoff.launch.title ?? ""}」` : d.handoff.candidates?.length ? ` 候选 ${d.handoff.candidates.length} 台` : ""}${d.handoff.needsUser ? "（待确认）" : ""}` : "",
    d.handoffResolve ? `销账：${d.handoffResolve.outcome}` : "",
    d.prEvidence ? "本线 PR 依据：" + d.prEvidence : "",
    d.reviewEvidence ? "迟到审查：" + d.reviewEvidence : "",
    d.baselineEvidence ? "基线依据：" + d.baselineEvidence : "",
    d.followUp ? "待验证：" + d.followUp : "",
    d.issueReview ? "主巡检核单：" + d.issueReview : "",
    d.closeout ? `结案：${JSON.stringify(d.closeout)}` : "",
    d.needsUser ? `需要你决定：${d.needsUser}` : "", d.blocker ? `阻塞：${d.blocker}` : ""].filter(Boolean).join("｜"),
  ...(d.calls ?? []).flatMap((c) => c.args?.message ? [`  待发全文：${c.args.message}`] : []),
].join("\n");

const hasRef = (ref) => typeof ref === "string" && Boolean(ref.trim());
const sourceKey = (h) => threadKey(h.sourceEnvironmentId, h.sourceThreadId);
const closeoutOutcomes = new Set(["no-followup", "accepted", "cancelled", "release-deferred"]);

export function settleGuard(d, c, pendingHandoffs) {
  if (!isSettle(c)) return null;
  const key = threadKey(d.environmentId, d.threadId);
  if (key !== threadKey(c.args.environmentId, c.args.threadId)) return "结案证据必须对应 settle 目标";
  if (d.handoff) return "本轮仍需交接入账，保留来源线程";
  const { outcome, evidenceRef, deviceRef } = d.closeout ?? {};
  if (!closeoutOutcomes.has(outcome) || !hasRef(evidenceRef) || !hasRef(deviceRef)) return "settle 缺结案依据或设备锁证据";
  if (pendingHandoffs.some((h) => sourceKey(h) === key)) {
    const expected = outcome === "release-deferred" ? "cancelled" : outcome;
    const resolved = d.handoffResolve;
    if (expected === "no-followup" || !resolved || sourceKey(resolved) !== key || resolved.outcome !== expected || resolved.evidenceRef !== evidenceRef) {
      return "仍有待交接项，settle 需要同一来源、同一证据的销账结论";
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STARTED = new Set(["starting", "running", "completed", "failed", "interrupted", "cancelled"]);
const CUSTOM_VERIFY_STEP = process.env.T3_PATROL_VERIFY_STEP_MS !== undefined ? Number(process.env.T3_PATROL_VERIFY_STEP_MS) : null;
const VERIFY_BACKOFF = [1500, 2500, 4000, 5000];
const VERIFY_MAX = Number(process.env.T3_PATROL_VERIFY_MAX_MS ?? 30000);

export function requireReceipts(decisions) {
  for (const d of decisions) {
    const missing = d.calls?.some((c, i) => {
      const r = d.results?.[i];
      return typeof r?.ok !== "boolean" || (r.ok && c.args?.threadId && !r.verified);
    });
    if (missing || ((d.handoff || d.handoffResolve) && !d.handoffDone && !d.handoffDeferred)) {
      throw new Error(`${d.title ?? d.threadId} 缺执行回执，核实后续跑 run 再 finish`);
    }
  }
}

// 回读写操作的可观察结果：消息用实际截止时间＋快退避看对应 run（并把剩余预算传给在途请求），改名看标题，settle 看状态。
async function verify(c, result) {
  const scope = { environmentId: c.args.environmentId, threadId: c.args.threadId };
  const deadline = Date.now() + VERIFY_MAX;
  for (let attempt = 0; ; attempt++) {
    const budget = Math.max(1000, Math.min(15000, deadline - Date.now()));
    const h = await call("t3_thread_read", { ...scope, limit: 1, maxCharsPerItem: 1 }, { timeoutMs: budget }).catch((e) => ({ error: e.message }));
    if (h.error) return { verified: "unknown", error: h.error };
    if (c.tool === "t3_thread_update") return { verified: h.thread?.title === c.args.title ? "renamed" : "title-mismatch" };
    if (c.tool === "t3_thread_organize") return { verified: h.thread?.settled ? "settled" : "not-settled" };
    if (c.tool !== "t3_thread_send") return { verified: h.thread?.status ?? "unknown" };
    if (result?.queuedRunId && (!result.runId || result.delivery === "queued")) return { verified: "queued", queuedRunId: result.queuedRunId };
    if (!result?.runId) return { verified: "unknown" };
    const runs = h.recentRuns ?? [];
    const run = result?.runId ? runs.find((r) => (r.runId ?? r.id) === result.runId) : null;
    if (run && STARTED.has(run.status)) return { verified: run.status, runId: run.runId ?? run.id };
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { verified: run?.status ?? "not-started" };
    const step = CUSTOM_VERIFY_STEP ?? VERIFY_BACKOFF[Math.min(attempt, VERIFY_BACKOFF.length - 1)];
    await sleep(Math.min(step, remaining));
  }
}

function missedItems(snap, decisions) {
  const judged = new Set(decisions.map(d => threadKey(d.environmentId, d.threadId)));
  return judgeBatches(snap).flatMap(({ environmentId, items }) =>
    items.filter(c => !judged.has(threadKey(environmentId, c.id))).map(c => ({ ...c, environmentId })));
}

export function recordRoundProgress(state, snap, decisions, now = Date.now()) {
  const alive = new Set();
  const observed = new Set();
  state.threads ??= {};
  for (const e of snap.environments ?? []) {
    if (e.error) continue;
    observed.add(e.environmentId);
    for (const c of [...(e.candidates ?? []), ...(e.maintenance ?? []), ...(e.patrolExcluded ?? [])]) {
      const key = threadKey(e.environmentId, c.id);
      alive.add(key);
    }
  }
  for (const c of missedItems(snap, decisions)) {
    const key = threadKey(c.environmentId, c.id);
    alive.add(key);
    state.threads[key] = { waitFor: "上轮研判未完成", ...state.threads[key], recheckAt: new Date(now).toISOString() };
  }
  // 环境离线时无法确认线程已经结束。
  for (const key of Object.keys(state.threads)) {
    if (!observed.has(key.split("/")[0])) alive.add(key);
  }
  recordDecisions(state, decisions.filter(d => alive.has(threadKey(d.environmentId, d.threadId))), {
    alive, now, started: Date.parse(snap.generatedAt) || now, interval: snap.config?.schedule?.everyMinutes,
  });
}

export function reportOf(snap, decisions, { dispatch = null, pendingHandoffs = null, issueSync = null } = {}) {
  const pending = missedItems(snap, decisions);
  const lines = [`## 巡检 ${snap.generatedAt}`, "", `派活模型：${PATROL_MODEL.model}（${PATROL_MODEL.options.reasoningEffort}）｜分诊：${snap.triage?.full ? `全量（${snap.triage.reason}）` : "增量"}`];
  for (const e of snap.environments ?? []) {
    lines.push("", `### ${e.alias ?? e.label}`);
    if (e.error) { lines.push(`- 不可读：${e.error}`); continue; }
    for (const d of decisions.filter((x) => x.environmentId === e.environmentId)) {
      const results = (d.results ?? []).map((r) => (r.ok ? r.verified ?? "ok" : `失败：${r.error}`)).join("，");
      lines.push(`- ${d.link ?? d.threadId} ${d.title ?? ""}：${d.summary}${d.followUp ? `｜待验证：${d.followUp}` : ""}${results ? `｜${results}` : ""}`);
    }
    const missed = pending.filter(c => c.environmentId === e.environmentId);
    if (missed.length) lines.push(`- 研判未完成，下轮复查：${missed.map(c => c.link ?? c.id).join("、")}`);
    const quiet = (e.candidates ?? []).filter((c) => c.triage === "quiet");
    if (quiet.length) lines.push(`- 静默 ${quiet.length} 个：${quiet.map((c) => c.title).join("、")}`);
    const k = e.checks ?? {};
    lines.push(`- 例行复核：失败 ${k.failedThreads ?? "未知"}，缺监听 ${k.needsWatchThreads ?? "未知"}，命名 ${k.needsRenameThreads ?? "未知"}，久审 ${k.convergenceAuditThreads ?? "未知"}，仅维护 ${k.patrolExcluded ?? "未知"}；容量 ${poolText(e.capacity) || "未知"}`);
  }
  for (const u of snap.unreachable ?? []) lines.push("", `### ${u.alias ?? u.label}`, `- 不可达：${u.error ?? u.status}`);
  if (issueSync && (issueSync.synced?.length || issueSync.errors?.length)) {
    lines.push("", "### 看板同步");
    if (issueSync.synced?.length) {
      const refs = issueSync.synced.map((x) => `${x.ref}（${x.from}→${x.to}）`).join("、");
      lines.push(`- 已关闭问题置 done${issueSync.dryRun ? "（dry-run 未执行）" : ""}：${refs}`);
    }
    for (const e of issueSync.errors ?? []) lines.push(`- 同步失败 ${e.repo}${e.ref ? ` ${e.ref}` : ""}：${e.error}`);
  }
  if (dispatch) {
    lines.push("", "### 本轮派活");
    if (dispatch.skipped) lines.push(`- 未派：${dispatch.skipped}`);
    for (const x of dispatch.refillCheck?.reviewed ?? []) {
      lines.push(`- 已续查 ${x.ref}（${x.state}）：${x.reason}｜依据：${x.evidence.join("、")}｜下一步：${x.nextCheck}`);
    }
    if (dispatch.refillCheck?.status === "cutoff") {
      lines.push(`- 补货未完成（已到出队预留时间 ${dispatch.refillCheck.cutoff}）：` +
        dispatch.refillCheck.remaining.map(x => `${x.ref}（${x.devices.join("/")}）：${x.nextCheck}`).join("；"));
    }
    for (const h of dispatch.handoffs ?? []) lines.push(`- 交接 ${h.source} → ${h.target ?? "—"}：${h.link ?? h.blocked ?? h.error ?? ""}`);
    for (const l of dispatch.launched ?? []) lines.push(`- ${l.ref ?? l.title} → ${l.device}：${l.link ?? ""}${l.pending ? "（工作树准备中）" : ""}${l.error ? `失败：${l.error}` : ""}${l.planned ? "（dry-run 未执行）" : ""}`);
    for (const d of dispatch.dropped ?? []) lines.push(`- 移出题库 ${d.ref}：${d.reason}`);
    for (const d of dispatch.recheck ?? []) lines.push(`- 转重核 ${d.ref}：${d.reason}`);
    for (const i of dispatch.idle ?? []) lines.push(`- 空位 ${i.device}/${i.pool} 余 ${i.free}：${i.reason ?? "出队未提供原因"}`);
  }
  const askKeys = new Set();
  const ask = [];
  for (const d of decisions.filter((x) => x.needsUser)) {
    askKeys.add(threadKey(d.environmentId, d.threadId));
    ask.push(`- ${d.link ?? d.threadId}：${d.needsUser}`);
  }
  // 被分诊压住的待交接项若带 needsUser，从最新台账呈报（避免本轮已清除授权后仍误报）。
  for (const h of (pendingHandoffs ?? snap.pendingHandoffs ?? []).filter((x) => x.needsUser)) {
    const key = threadKey(h.sourceEnvironmentId, h.sourceThreadId);
    if (!askKeys.has(key)) ask.push(`- ${h.sourceLink ?? h.sourceThreadId}：${h.needsUser}`);
  }
  const blocked = decisions.filter((d) => d.blocker || (d.results ?? []).some((r) => !r.ok));
  if (ask.length) lines.push("", "### 需要你决定", ...ask);
  if (blocked.length) lines.push("", "### 阻塞", ...blocked.map((d) => `- ${d.link ?? d.threadId}：${d.blocker ?? (d.results ?? []).filter((r) => !r.ok).map((r) => r.error).join("；")}`));
  return `${lines.join("\n")}\n`;
}

export async function syncClosedIssues({ loadConfigFn = null, runIssue = null, pauseCheck = null } = {}) {
  const { loadConfig } = loadConfigFn ? { loadConfig: loadConfigFn } : await import(join(DISPATCH, "dispatch-config.mjs"));
  const { config, errors } = loadConfig();
  if (errors.length) return { skipped: errors.join("；"), synced: [], errors: [] };
  if (config.mode === "off" || !config.repos.length) return { skipped: config.mode === "off" ? "mode 为 off" : "repos 为空", synced: [], errors: [] };
  const isPaused = pauseCheck ?? (async () => {
    const { configDir } = await import("./patrol-config.mjs");
    return existsSync(join(configDir(), "PAUSE"));
  });
  if (await isPaused()) return { skipped: "PAUSE 存在", synced: [], errors: [] };
  const issueRun = runIssue ?? (await import(join(DISPATCH, "issue-source.mjs"))).run;
  const dryRun = config.mode === "dry-run";
  const synced = [];
  const syncErrors = [];
  for (const r of config.repos) {
    if (r.source !== "fast-ship") continue;
    try {
      const res = issueRun("sync-closed", { repo: r.repo, ...(dryRun ? { "dry-run": "1" } : {}) });
      for (const s of res.synced ?? []) synced.push({ repo: r.repo, ...s });
      for (const e of res.errors ?? []) syncErrors.push({ repo: r.repo, ...e });
    } catch (e) {
      syncErrors.push({ repo: r.repo, error: String(e.message ?? e) });
    }
  }
  return { dryRun, synced, errors: syncErrors };
}

async function dispatchStatus(snap, dir) {
  const { readPool } = await import(join(DISPATCH, "candidate-pool.mjs"));
  const disabled = reason => {
    const dispatch = { enabled: false, reason };
    startRefill(dir, snap, dispatch, readPool);
    return dispatch;
  };
  const { loadConfig } = await import(join(DISPATCH, "dispatch-config.mjs"));
  const { config, errors, warnings } = loadConfig();
  if (errors.length) return disabled(errors.join("；"));
  const { existsSync } = await import("node:fs");
  const { configDir } = await import("./patrol-config.mjs");
  if (config.mode === "off" || !config.repos.length) return disabled(config.mode === "off" ? "mode 为 off" : "repos 为空");
  if (existsSync(join(configDir(), "PAUSE"))) return disabled("PAUSE 存在");
  const round = startRefill(dir, snap, { enabled: true }, readPool);
  if (round.error) return { enabled: true, refillError: round.error };
  const { slotsOf } = await import(join(DISPATCH, "dispatch-queue.mjs"));
  const free = [...slotsOf(snap).values()].filter((s) => s.free > 0).map((s) => ({ device: s.alias, pool: s.pool, free: s.free }));
  const { refillPlan } = await import(join(DISPATCH, "dispatch-plan.mjs"));
  try {
    const plan = await refillPlan({ capacity: snap, briefDir: join(dir, "refill"), connected: true });
    const skipOf = new Map(plan.repos.filter((r) => r.skip).map((r) => [r.repo, r.skip]));
    return {
      enabled: true, mode: config.mode, free, ...(warnings.length ? { warnings } : {}),
      refill: plan.refill.map((r) => ({ repo: r.repo, stock: r.stock, target: r.target, deficit: r.deficit, deviceGaps: r.deviceGaps, ...(r.resume ? { resume: r.resume } : {}), ...(plan.briefs?.[r.repo] ? { brief: plan.briefs[r.repo] } : {}), ...(skipOf.has(r.repo) ? { skip: skipOf.get(r.repo) } : {}), ...(r.unknownDevices ? { unknownDevices: r.unknownDevices } : {}) })),
      ...(plan.warnings ? { refillWarnings: plan.warnings } : {}),
    };
  } catch (e) {
    return { enabled: true, mode: config.mode, free, refillError: e.message, pending: round.checkpoints };
  }
}

const readJson = (f) => JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));

const BASE_DIR = "/tmp/t3-patrol";
const LATEST_DIR_FILE = join(BASE_DIR, "latest-dir");
const roundDirPrefix = () => `round-${new Date().toISOString().replace(/[:.]/g, "-")}-`;
function resolveDir(cmd, explicit) {
  if (explicit) return explicit;
  if (cmd === "start") {
    mkdirSync(BASE_DIR, { recursive: true });
    return mkdtempSync(join(BASE_DIR, roundDirPrefix()));
  }
  if (existsSync(LATEST_DIR_FILE)) {
    const saved = readFileSync(LATEST_DIR_FILE, "utf8").trim();
    if (saved) return saved;
  }
  return BASE_DIR;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const explicitDir = opt("dir");
  if (cmd === "start" && !hasSession()) {
    console.error(NO_SESSION);
    process.exit(2);
  }
  const dir = resolveDir(cmd, explicitDir);
  const decisionsFile = join(dir, "decisions.json");
  try {
    if (cmd === "start") {
      await connect("t3-patrol-round");
      let self = opt("self");
      if (!self) {
        const listed = await call("t3_thread_list", { limit: 1 });
        self = listed?.currentThreadId ?? null;
        if (!self) throw new Error("start 未拿到 currentThreadId，请显式传 --self <本线程 id>");
      }
      mkdirSync(dir, { recursive: true });
      const snap = await runSnapshot({ self, connected: true, full: args.includes("--full") });
      writeFileSync(join(dir, "snapshot.json"), `${JSON.stringify(snap, null, 1)}\n`);
      const batches = judgeBatches(snap, { size: snap.config?.subagents?.judgeBatch ?? 4 });
      const [watch, prefetched, dispatch, issueSync] = await Promise.all([
        watchAll(snap),
        prefetchJudge(snap, batches),
        dispatchStatus(snap, dir),
        syncClosedIssues(),
      ]);
      writeFileSync(join(dir, "issue-sync.json"), `${JSON.stringify(issueSync, null, 1)}\n`);
      batches.forEach((b, i) => writeFileSync(join(dir, `judge-${i + 1}.json`), `${JSON.stringify(judgeInput(snap, b, { out: join(dir, `judge-${i + 1}.out.json`), prefetched }), null, 1)}\n`));
      // 仅在快照与研判输入全部落盘成功后再更新 latest-dir，避免失败的 start 污染默认目录。
      if (!explicitDir) writeFileSync(LATEST_DIR_FILE, `${dir}\n`);
      console.log(JSON.stringify(packOf(snap, { dir, batches, watch, dispatch, issueSync }), null, 1));
    } else if (cmd === "review") {
      const files = args.filter((a) => !a.startsWith("--") && a !== opt("dir"));
      const decisions = mergeDecisions(files.map(readJson));
      writeFileSync(decisionsFile, `${JSON.stringify(decisions, null, 1)}\n`);
      console.log([`${decisions.length} 条 → ${decisionsFile}`, ...decisions.map(reviewLine)].join("\n"));
    } else if (cmd === "run") {
      if (!hasSession()) throw new Error(NO_SESSION);
      const decisions = readJson(decisionsFile);
      const snap = readJson(join(dir, "snapshot.json"));
      validateMaintenance(snap, decisions);
      const state = loadState();
      const pending = [...state.pendingHandoffs, ...decisions.flatMap((d) => d.handoff ? [d.handoff] : [])];
      for (const d of decisions) {
        if (d.handoffDone) continue;
        if (d.handoff) putHandoff(state, d.handoff);
        // 补做尚未交回时，保留已建线的接手记录供下轮结案复核。
        delete d.handoffDeferred;
        if (d.handoffResolve && ((d.calls ?? []).some((c) => settleGuard(d, c, pending)) ||
            (d.handoffResolve.outcome === "accepted" && d.calls?.some((c) => c.tool === "t3_thread_send") &&
            pending.some((h) => h.launchedThreadLink && sourceKey(h) === sourceKey(d.handoffResolve))))) {
          d.handoffDeferred = true;
          continue;
        }
        if (d.handoffResolve) resolveHandoff(state, d.handoffResolve);
        if (d.handoff || d.handoffResolve) d.handoffDone = true;
      }
      saveState(state);
      const checkpoint = () => {
        const tmp = decisionsFile + ".tmp";
        writeFileSync(tmp, JSON.stringify(decisions, null, 1) + "\n");
        renameSync(tmp, decisionsFile);
      };
      checkpoint();
      await connect("t3-patrol-round");
      const fresh = [];
      for (const d of decisions) {
        d.results ??= [];
        try {
          await refreshRecovery(snap, d);
        } catch (e) {
          for (const [i, c] of (d.calls ?? []).entries()) {
            if (!d.results[i]) d.results[i] = { tool: c.tool, ok: false, error: e.message };
          }
          continue;
        }
        for (const [i, c] of (d.calls ?? []).entries()) {
          if (d.results[i]) {
            if (d.results[i].ok && !d.results[i].verified) fresh.push([d.results[i], c]);
            continue;
          }
          const blocked = settleGuard(d, c, pending);
          if (blocked) {
            d.results[i] = { tool: c.tool, ok: false, error: blocked };
            continue;
          }
          if (c.tool === "t3_thread_send" && c.args.message === deviceCheckMessage) {
            const ev = await threadEvidence(`${c.args.threadId}@${c.args.environmentId}`, { devices: true, localEnvironmentId: snap.localEnvironmentId });
            const error = deviceRequestBlock(ev);
            if (error) {
              d.results[i] = { tool: c.tool, ok: false, error };
              continue;
            }
          }
          // 执行 settle 前即时复核本机设备锁，防止预取与执行之间重新打开设备。
          if (isSettle(c) && (!c.args?.environmentId || (snap.localEnvironmentId && c.args.environmentId === snap.localEnvironmentId))) {
            const liveCheck = await deviceCheckLocal(c.args.threadId);
            if (liveCheck && !liveCheck.verified) {
              d.results[i] = { tool: c.tool, ok: false, error: `settle 前设备锁复核未通过：${liveCheck.reason}` };
              continue;
            }
          }
          // 若在请求发出和收到响应之间被杀，续跑也不能盲发第二次。
          d.results[i] = { tool: c.tool, ok: false, error: "投递未确认，核对目标活动后再决定是否重试" };
          checkpoint();
          [d.results[i]] = await runCalls([{ label: `${d.title ?? d.threadId} #${i}`, ...c }], { allowSettle: isSettle(c), roundValidated: true });
          checkpoint();
          fresh.push([d.results[i], c]);
        }
      }
      checkpoint();
      await Promise.all(fresh.map(async ([res, c]) => {
        if (res.ok && c.args?.threadId) Object.assign(res, await verify(c, res.result));
      }));
      checkpoint();
      const rows = decisions.flatMap((d) => (d.results ?? []).map((r) => `${d.title ?? d.threadId}｜${r.tool}｜${r.ok ? r.verified : `失败：${r.error}`}`));
      console.log(rows.join("\n") || "没有写操作");
      process.exitCode = decisions.some((d) => (d.results ?? []).some((r) => !r.ok)) ? 1 : 0;
    } else if (cmd === "finish") {
      const snap = readJson(join(dir, "snapshot.json"));
      let decisions = [];
      try { decisions = readJson(decisionsFile); } catch (e) { if (e.code !== "ENOENT") throw e; }
      const state = loadState();
      if (state.lastRound?.snapshotAt && Date.parse(snap.generatedAt) < Date.parse(state.lastRound.snapshotAt)) {
        throw new Error(`拒绝提交过期轮次：本轮快照 ${snap.generatedAt} 早于已记账水位 ${state.lastRound.snapshotAt}`);
      }
      validateMaintenance(snap, decisions);
      requireReceipts(decisions);
      const dispatchFile = opt("dispatch");
      const dispatch = dispatchFile ? readJson(dispatchFile) : null;
      const skipped = requireRefillReceipt(dir, readRound(dir, snap), dispatch, opt("skip-dispatch"));
      recordRoundProgress(state, snap, decisions);
      commitRound(state, snap);
      saveState(state);
      const issueSyncFile = join(dir, "issue-sync.json");
      const issueSync = existsSync(issueSyncFile) ? readJson(issueSyncFile) : null;
      process.stdout.write(reportOf(snap, decisions, { dispatch: dispatch ?? { skipped }, pendingHandoffs: state.pendingHandoffs, issueSync }));
    } else {
      console.error("用法：node patrol-round.mjs start --self <id> | review <judge 输出…> | run | finish [--dispatch <文件> | --skip-dispatch capacity|failure]  （均可加 --dir）");
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
