#!/usr/bin/env node
// 巡检快照：经 T3 MCP 的 HTTP 端点一次性收集所有环境的候选线程与尾部消息，
// 只输出判定需要的字段，避免把 t3_thread_list / t3_thread_read 的原始大 JSON 灌进上下文。
//
// 用法：node patrol-snapshot.mjs [--self <本线程 id>] [--tail 4] [--chars 600] [--capacity-only] [--full]
// 巡检每轮经 patrol-round.mjs start 调用它；--capacity-only 只输出各环境的容量、项目与未 settle 顶层线程标题（派活用），
// 跳过候选详情与 PR 实况。--full 强制全量分诊（所有候选按「有事」输出）。
// 依赖 T3 向 harness 进程注入的 MCP 会话（以实际注入为准；缺席时退出码 2，改用 MCP 工具手工取证）。

import { existsSync, realpathSync, statfsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig, loadEnvironments } from "./patrol-config.mjs";
import { capacityOf, countsCapacity, isReviewBot, occupancyDecision } from "./patrol-capacity.mjs";
export { isReviewBot } from "./patrol-capacity.mjs";
import { call, connect, hasSession, NO_SESSION, pool } from "./t3-mcp.mjs";
import { configure as configurePr, prLiveOf } from "./pr-live.mjs";
import { uncheckedOwner, latestHandoffOwners, loadState, managedThreadsOf, threadKey } from "./patrol-state.mjs";
import { inspectMaintenance } from "./patrol-maintenance.mjs";
import { bgKillsOf, commandInputOf, commandTextOf, fullRoundOf, triageOf, WAIT_MARK } from "./patrol-triage.mjs";

const LIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const clip = (s, n = 600) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
// 尾部消息保留首尾：代理常在长汇报末尾才提问或说「等你合并」，只截开头会把这句截掉。
const clipEnds = (s, n = 600) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const head = Math.floor(n * 0.4);
  return `${t.slice(0, head)} …[略]… ${t.slice(t.length - (n - head))}`;
};
// 旧版留下的探测线程不是待判任务，也不占名额。
export const isProbe = (t) => /^(?:额度|资源)探测$/.test(String(t.title ?? "").trim());
const isSubagent = (t) => t.parentThreadId || t.threadId.startsWith("thread:delegated-task:");
// 代理派活的执行线程：首条消息就是派活模板。它们做完即完成，验收由派活方负责，不该占巡检候选。
// 判据只能用内容，不能用 `mcp:launch:` 前缀——那只是 launch 方式，代理也会用它建长期验收/总单线程。
// 有工作树的一律留下：那说明它绑着一段真实工作，被过滤掉就再没人看得见它。
const isDelegatedTask = (task, hasWorktree) =>
  !hasWorktree && /^\s*(Act as|你是|作为).{0,80}(sub-?agent|子代理|审查者|审查代理)/i.test(String(task ?? ""));

async function listAll(environmentId) {
  const out = [];
  let cursor = 0;
  for (;;) {
    // 不带 includeSubagents:false 时列表含全部未 settle 的子代理线程（本机常有上百条），多翻页且每页慢上一倍。
    const args = { allProjects: true, settled: false, includeSubagents: false, limit: 100, cursor, ...(environmentId ? { environmentId } : {}) };
    // 列表偶发 orchestration_error，重试一次；整个环境因一次抖动缺席代价太大。
    const page = await call("t3_thread_list", args).catch(async () => {
      await new Promise((r) => setTimeout(r, 1500));
      return call("t3_thread_list", args);
    });
    out.push(...page.threads);
    if (page.nextCursor == null) return out;
    cursor = page.nextCursor;
  }
}

async function listProjects(environmentId) {
  const out = new Map();
  let cursor = 0;
  for (;;) {
    const page = await call("t3_project_list", { limit: 100, cursor, ...(environmentId ? { environmentId } : {}) });
    for (const p of page.projects) out.set(p.id, p.repositoryIdentity ?? null);
    if (page.nextCursor == null) return out;
    cursor = page.nextCursor;
  }
}

// 只量本机 T3 工作树所在盘（零成本的保底闸）；远程磁盘由在那里干活的线程自己查，不足时留 WAIT_MARK。
function localDiskFreeGB() {
  try {
    const root = join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "worktrees");
    const st = statfsSync(existsSync(root) ? root : homedir());
    return Math.round(((st.bavail * st.bsize) / 1e9) * 10) / 10;
  } catch {
    return null;
  }
}

// 最后一条消息是代理留下的「等待资源」标记且线程已停：返回 { at, line }。
function waitOf(status, lastMsg) {
  if (LIVE.has(status) || !lastMsg || lastMsg.type !== "assistant_message") return null;
  const text = String(lastMsg.text ?? "").trimStart();
  return text.startsWith(WAIT_MARK) ? { at: lastMsg.updatedAt, line: clip(text.split("\n")[0], 200) } : null;
}

function executionStateOf(r) {
  if (!r?.thread || typeof r.thread.status !== "string") throw new Error("线程详情缺少 status，无法核实容量");
  const latest = r.thread?.latestRunId
    ? (r.recentRuns ?? []).find((x) => x.runId === r.thread.latestRunId)
    : r.recentRuns?.[0];
  return {
    status: r.thread?.status,
    activeRunId: r.thread?.activeRunId ?? null,
    pendingRequestCount: r.thread?.pendingRequestCount ?? 0,
    capacityPrs: r.thread?.pullRequests ?? [],
    lastRunId: r.thread?.latestRunId ?? latest?.runId ?? null,
    lastRunStatus: latest?.status ?? null,
    worktreePath: r.thread?.worktreePath ?? null,
    hasWorktree: Boolean(r.thread?.worktreePath),
    lastRunEndedAt: latest?.completedAt ?? latest?.startedAt ?? latest?.requestedAt ?? null,
  };
}

// --capacity-only 复用一次停驻回读：等待资源、绑定工作树和最近 run 时间同源。
async function idleStateOf(scope, t, ctx) {
  if (LIVE.has(t.status) || !countsCapacity(t, ctx.self)) return {};
  try {
    const r = await call("t3_thread_read", { threadId: t.threadId, afterPosition: Math.max(0, (t.itemCount ?? 0) - 20), limit: 50, maxCharsPerItem: 400, ...scope });
    const last = (r.items ?? []).filter((i) => i.type === "user_message" || i.type === "assistant_message").at(-1);
    return {
      ...executionStateOf(r),
      waitingResources: waitOf(t.status, last),
    };
  } catch (e) {
    return { error: String(e.message ?? e) };
  }
}

async function tailMessagesOf(env, t, ctx) {
  let meta = null;
  let msgs = [];
  for (const back of [40, 200, 1000]) {
    let after = Math.max(0, (t.itemCount ?? 0) - back);
    const items = [];
    for (let guard = 0; guard < 20; guard++) {
      const r = await call("t3_thread_read", { threadId: t.threadId, afterPosition: after, limit: 50, maxCharsPerItem: 20000, ...env });
      meta = r;
      items.push(...r.items);
      if (!r.hasMore || r.nextPosition == null) break;
      after = r.nextPosition;
    }
    msgs = items.filter((i) => i.type === "user_message" || i.type === "assistant_message");
    if (msgs.length >= ctx.tail || after === 0) break;
  }
  return { meta, msgs };
}

async function tailOf(environmentId, t, ctx, now) {
  const env = environmentId ? { environmentId } : {};
  // 首条用户消息（显式 afterPosition:-1）、尾部消息、尾部活动（合并维护检查）并发读取，减少每线程串行往返。
  const [head, tailRes, act] = await Promise.all([
    call("t3_thread_read", { threadId: t.threadId, afterPosition: -1, limit: 1, maxCharsPerItem: ctx.chars, ...env }),
    tailMessagesOf(env, t, ctx),
    activityOf(environmentId, t, ctx, now),
  ]);
  const meta = tailRes.meta ?? head;
  const msgs = tailRes.msgs;
  const first = head.items.find((i) => i.type === "user_message");
  const lastMsgAt = Date.parse(msgs.at(-1)?.updatedAt ?? "") || null;
  const minutesSinceLastMessage = LIVE.has(t.status) && lastMsgAt ? Math.round((now - lastMsgAt) / 60000) : undefined;
  return {
    ...act,
    ...(minutesSinceLastMessage !== undefined ? { minutesSinceLastMessage } : {}),
    // t3_thread_list 不带 worktreePath，只有 t3_thread_read 的 thread 有。
    ...executionStateOf(meta),
    task: clip(first?.text, 300),
    pendingRequestCount: meta.thread?.pendingRequestCount ?? 0,
    runs: (meta.recentRuns ?? []).slice(0, 3).map((r) => `${r.ordinal}:${r.status}${r.startedAt ? "" : "(未启动)"}@${r.completedAt ?? r.startedAt ?? r.requestedAt}`),
    waitingResources: waitOf(t.status, msgs.at(-1)),
    tail: msgs.slice(-ctx.tail).map((i) => `[${i.updatedAt?.slice(5, 16)} ${i.type === "user_message" ? (i.createdBy === "user" ? "用户" : "注入") : "代理"}] ${clipEnds(i.text, ctx.chars)}`),
    lastMsgAt: msgs.at(-1)?.updatedAt ?? null,
  };
}

// 尾部活动一次读取同时覆盖：
// - 后台进程随工具超时被杀（bgKills，不论在跑还是停着）；
// - 在跑线程的空转与真实实质活动时间 lastActivityAt（排除 user_message、reasoning 与历史 run，尾页不完整时留空不误报健康）；
// - 在跑久无活动时的 queued 故障核查（合并原 inspectMaintenance 对纳管线程的重复读）。
async function activityOf(environmentId, t, ctx, now) {
  const env = environmentId ? { environmentId } : {};
  // 600 字够装下启动命令和紧跟其后的超时输出。
  // 停着的线程只为 bgKills 多读这一次，读不到不把线程记成取证失败。
  const r = await call("t3_thread_read", { threadId: t.threadId, view: "activity", afterPosition: Math.max(0, (t.itemCount ?? 0) - 60), limit: 60, maxCharsPerItem: 600, ...env }).catch((e) => {
    if (LIVE.has(t.status)) throw e;
    return null;
  });
  if (!r) return {};
  const bgKills = bgKillsOf(r.items);
  const out = bgKills ? { bgKills } : {};
  if (!LIVE.has(t.status)) return out;
  const calls = r.items.filter((i) => i.type === "command_execution" || i.type === "dynamic_tool").slice(-30);
  const norm = (i) => String(
    i.type === "command_execution" ? (commandInputOf(i) || i.text || i.title || "") : (i.text ?? i.title ?? ""),
  ).replace(/\s+/g, " ").slice(0, 120);
  const runId = r.thread?.activeRunId ?? null;
  const run = (r.recentRuns ?? []).find((x) => x.runId === runId);
  // 仅当读到尾部且无截断时计算实质活动时间；排除用户消息、排队回执、历史 run 与单独 reasoning。
  let lastActivityAt = null;
  let fault = null;
  let queuedRunId = null;
  if (!r.hasMore && r.thread?.status === "running") {
    const substantive = (r.items ?? []).filter(
      (i) => i.type !== "user_message" && i.type !== "reasoning" && (!runId || !i.runId || i.runId === runId),
    );
    const ts = Math.max(Date.parse(run?.startedAt) || 0, ...substantive.map((i) => Date.parse(i.updatedAt) || 0));
    if (ts > 0) {
      lastActivityAt = ts;
      if (now - ts >= ctx.cfg.thresholds.silenceMinutes * 60000) {
        const q = await call("t3_queue", { threadId: t.threadId, action: "list", limit: 1, ...env }).catch(() => null);
        queuedRunId = q?.items?.[0]?.queuedRunId ?? null;
        if (queuedRunId) fault = "stalled-queued";
      }
    }
  }
  return {
    ...out,
    ...(lastActivityAt !== null ? { lastActivityAt } : {}),
    ...(fault ? { fault, faultRunId: runId, queuedRunId } : {}),
    recentToolCalls: calls.length,
    distinctRecentCommands: new Set(calls.map(norm)).size,
    sampleCommand: calls.length ? clip(norm(calls.at(-1)), 160) : null,
  };
}

// 命名体检：标题是侧栏里唯一的识别入口。三类必须改：原文堆砌（raw）、超宽（wide，>20 个汉字，ASCII 算半个）、
// 有 open PR 却没带号（stale-id）。算成字段而不是靠巡检记得去看——靠记得的那一步漏过好几天。
const titleWidth = (s) => [...s].reduce((w, ch) => w + (ch.charCodeAt(0) < 128 ? 0.5 : 1), 0);
export function renameOf(title, prs) {
  const t = String(title ?? "");
  const reasons = [];
  if (/\/t3-orchestrator|Act as|## |\n/.test(t)) reasons.push("raw");
  if (titleWidth(t.trim()) > 20) reasons.push("wide");
  const openNums = (prs ?? []).filter((p) => /:open\b/.test(p)).map((p) => p.match(/#(\d+):/)?.[1]).filter(Boolean);
  if (openNums.length && !openNums.some((n) => new RegExp(`#${n}(?!\\d)`).test(t))) reasons.push("stale-id");
  return reasons.length ? { needsRename: true, renameReasons: reasons } : { needsRename: false };
}

// 久审未收敛：开放时长或轮次越线、且 24 小时内还有 P0–P2 行内意见。
// 这类线程看起来最健康（一直在跑、一直有新结论），却正是最该发预算收口的。
function convergenceOf(health) {
  const hit = (health ?? []).filter((h) => h?.needsConvergenceAudit);
  if (!hit.length) return { needsConvergenceAudit: false };
  return {
    needsConvergenceAudit: true,
    convergenceAuditPrs: hit.map((h) => `#${h.num}(${h.openHours}h/${h.reviewRounds ?? "?"}轮/${h.inlineP0P2}条P0-P2@24h/${h.repo})`),
  };
}

// 占用名额的实现线程：有活跃 run/子代理，或 PR 仍 open 且最近窗口内跑过。
// 巡检、探测与 Fast Ship 只读审查在活动/PR 判定前统一排除；不用会被同步刷新的 updatedAt。

// 父线程把活交给子代理后，自己的 run 会 completed，等子代理完成时唤醒；工作树仍在被子代理改写、编译，按占用算。
async function liveSubagentRoots(environmentId, top) {
  const scope = environmentId ? { environmentId } : {};
  const parentOf = new Map();
  for (let cursor = 0; ; ) {
    const page = await call("t3_thread_list", { allProjects: true, includeSubagents: true, statuses: [...LIVE], limit: 100, cursor, ...scope });
    for (const t of page.threads) if (t.parentThreadId) parentOf.set(t.threadId, t.parentThreadId);
    if (page.nextCursor == null) break;
    cursor = page.nextCursor;
  }
  const topIds = new Set(top.map((t) => t.threadId));
  const roots = new Set();
  for (const id of [...parentOf.keys()]) {
    let cur = parentOf.get(id);
    // 中间层子代理可能已 completed、不在活跃列表里，逐层回读找顶层。
    for (let depth = 0; depth < 6 && cur && !topIds.has(cur); depth++) {
      if (!parentOf.has(cur)) {
        const readParent = async () => {
          const r = await call("t3_thread_read", { threadId: cur, limit: 1, maxCharsPerItem: 1, ...scope });
          if (!r?.thread || !Object.hasOwn(r.thread, "parentThreadId")) throw new Error(`子代理祖先 ${cur} 缺少 parentThreadId`);
          return r.thread.parentThreadId;
        };
        const parent = await readParent().catch(async () => {
          await new Promise((resolve) => setTimeout(resolve, 1500));
          return readParent();
        });
        parentOf.set(cur, parent);
      }
      cur = parentOf.get(cur);
    }
    if (!cur || !topIds.has(cur)) throw new Error(`活跃子代理 ${id} 的顶层归属无法核实，暂停本环境派活`);
    roots.add(cur);
  }
  return roots;
}

// rootsP 与 projectsP 提前发起、与候选取证并行。
// waiting：本设备上在等资源的线程标题，非空时这台设备不建新线程。
async function occupancyOf(env, top, detailsOf, now, rootsP, projectsP, waiting, ctx) {
  const { roots, error } = await rootsP;
  if (error) throw error;
  const decisions = top.filter((t) => countsCapacity(t, ctx.self)).map((t) => ({
    threadId: t.threadId, title: t.title,
    ...occupancyDecision({ thread: t, details: detailsOf(t), liveChild: roots.has(t.threadId) }),
  }));
  const occupyingIdsNow = new Set(decisions.filter((d) => d.occupies).map((d) => d.threadId));
  const occupying = top.filter((t) => occupyingIdsNow.has(t.threadId));
  // 项目清单取不到时归属不可信，暂停本设备派活并报告。
  const { projects, projectsError } = await projectsP;
  const unverifiedThreads = top.filter((t) => countsCapacity(t, ctx.self) && detailsOf(t)?.error)
    .map((t) => ({ threadId: t.threadId, title: t.title, error: detailsOf(t).error }));
  const base = capacityOf({
    threads: occupying,
    projects,
    device: ctx.deviceOf.get(env.environmentId),
    cfg: ctx.cfg.capacity,
    diskFreeGB: env.isLocal ? localDiskFreeGB() : null,
    waiting,
    self: ctx.self,
  });
  const capacity = {
    ...base,
    decisions,
    ...(unverifiedThreads.length ? { unverifiedThreads } : {}),
    ...(projectsError ? { projectsError, blocked: [projectsError], freeByRepo: {}, freeOther: 0 } : {}),
  };
  return { occupying, capacity, projects };
}

// 未 settle 顶层线程的标题与身份：派活按问题编号查重、按台账核对线程是否还开着。
const openThreadsOf = (top) => top
  .filter((t) => !isProbe(t) && !isReviewBot(t))
  .map((t) => ({ id: t.threadId, link: t.link, title: clip(t.title, 80), status: t.status, projectId: t.projectId, prs: (t.pullRequests ?? []).map((p) => `${p.repository}#${p.number}:${p.state}`) }));

// --capacity-only：只算容量，供派活使用。停驻线程一次回读绑定、run 与资源标记，不读活动与 PR 实况。
// 另给项目清单（按仓库找 projectId）与未 settle 顶层线程的标题（按问题编号查重）。
async function capacityEnv(env, ctx) {
  const now = Date.now();
  const scope = env.isLocal ? {} : { environmentId: env.environmentId };
  const envArg = env.isLocal ? null : env.environmentId;
  const projectsP = listProjects(envArg).then((projects) => ({ projects, projectsError: null }), (e) => ({ projects: new Map(), projectsError: String(e.message ?? e) }));
  const top = (await listAll(envArg)).filter((t) => !isSubagent(t));
  const rootsP = liveSubagentRoots(envArg, top).then((roots) => ({ roots }), (error) => ({ error }));
  const states = await pool(top, ctx.conc, (t) => idleStateOf(scope, t, ctx));
  const byId = new Map(top.map((t, i) => [t.threadId, states[i]]));
  const waiting = top.filter((t, i) => states[i].waitingResources && countsCapacity(t, ctx.self)).map((t) => clip(t.title, 40));
  const { occupying, capacity, projects } = await occupancyOf(env, top, (t) => byId.get(t.threadId), now, rootsP, projectsP, waiting, ctx);
  return {
    environmentId: env.environmentId,
    label: env.label,
    activeTopLevel: occupying.length,
    occupying: occupying.map((t) => clip(t.title, 40)),
    capacity,
    projects: [...projects].map(([id, identity]) => ({ id, canonicalKey: identity?.canonicalKey ?? null })),
    openThreads: openThreadsOf(top),
  };
}

const QUIET_FIELDS = ["scope", "pendingHandoff", "latestRunId", "id", "link", "title", "status", "prs", "lastMsgAt", "lastRunEndedAt", "lastActivityAt", "minutesSinceLastMessage", "distinctRecentCommands", "waitingResources", "hold", "triage", "triageReasons"];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));

const HANDOFF_LINK_RE = /^<?t3-thread:\/\/v2\/([^/]+)\/([^/<>]+)>?$/;
const TRIVIAL_CMD_RE = /^\$?\s*(?:pwd|ls(?:\s|$)|git\s+status(?:\s|$)|echo(?:\s|$))/;
const TRIVIAL_TOOL_RE = /^(?:read|tool_search|list_dir|find_by_name)$/i;

// 仅用于唤醒研判与提供短尾证据，绝不据此自动销账；实际接手与交付匹配仍由研判核实。
async function handoffTargetOf(h, reachableIds, localEnvId) {
  const m = String(h.launchedThreadLink ?? "").match(HANDOFF_LINK_RE);
  if (!m) return null;
  const [, targetEnvId, targetThreadId] = m;
  if (!reachableIds.has(targetEnvId)) return { threadId: targetThreadId, environmentId: targetEnvId, error: "目标环境不可达" };
  const scope = targetEnvId === localEnvId ? {} : { environmentId: targetEnvId };
  try {
    const r = await call("t3_thread_read", { threadId: targetThreadId, view: "activity", limit: 20, maxCharsPerItem: 400, ...scope });
    const t = r.thread ?? {};
    const latestRun = (r.recentRuns ?? [])[0] ?? null;
    const nonReason = (r.items ?? []).filter((i) => i.type !== "reasoning");
    const hasWorkActivity = nonReason.some(
      (i) => i.type === "file_change"
        || (i.type === "command_execution" && (() => { const cmd = commandInputOf(i); return Boolean(cmd) && !TRIVIAL_CMD_RE.test(cmd); })())
        || (i.type === "dynamic_tool" && !TRIVIAL_TOOL_RE.test(String(i.title ?? "").trim())),
    );
    const lastActivityAt = Math.max(0, ...nonReason.filter((i) => i.type !== "user_message").map((i) => Date.parse(i.updatedAt) || 0)) || null;
    return {
      threadId: targetThreadId,
      environmentId: targetEnvId,
      link: t.link ?? h.launchedThreadLink,
      status: t.status ?? null,
      worktreePath: t.worktreePath ?? null,
      itemCount: t.itemCount ?? null,
      queuedSince: latestRun?.requestedAt ?? null,
      lastActivityAt: lastActivityAt ? new Date(lastActivityAt).toISOString() : null,
      hasWorkActivity,
      tail: nonReason.slice(-8).map((i) => ({ pos: i.position, at: i.updatedAt?.slice(0, 19), type: i.type, ...(i.title ? { title: i.title } : {}), text: i.type === "command_execution" ? commandTextOf(i, 350) : clip(i.text, 350) })),
    };
  } catch (e) {
    return { threadId: targetThreadId, environmentId: targetEnvId, error: String(e.message ?? e) };
  }
}

// 只筛研判候选。检查失败是否仅来自基线，需结合交回全文另证。
export function maintenancePrGate(health, count, lastRunEndedAt) {
  if (!count || health.length !== count || health.some((h) =>
    h.pendingChecks > 0 || h.checks?.some((c) => c.state === "pending") ||
    (!h.checks?.length && !(h.reviewsOnHead > 0)) || /REQUEST_CHANGES|CHANGES_REQUESTED/i.test(h.headReview?.state ?? "")
  )) return {};
  const reviewFailure = (c) => c.state === "failure" && /审查|review/i.test(c.name);
  if (health.some((h) => h.checks?.some(reviewFailure))) {
    const end = Date.parse(lastRunEndedAt);
    const h = health[0];
    return count === 1 && h.head && Date.parse(h.headAt) <= end &&
      h.checks.some((c) => reviewFailure(c) && Date.parse(c.at) > end) ? { lateReview: true } : {};
  }
  const failed = health.filter((h) => h.failChecks?.length || h.checks?.some((c) => c.state === "failure"));
  if (failed.length) {
    const approved = (h) => h.head && (/^APPROVE[D]?$/i.test(h.headReview?.state ?? "") ||
      h.checks?.some((c) => c.state === "success" && /代码审查|code[-_ ]?review/i.test(c.name)));
    return failed.every(approved) ? { baselineReview: true } : {};
  }
  return { openPrIdle: true };
}

const directPr = (p) => ["created", "agent", "manual"].includes(p.source);

async function snapshotEnv(env, ctx) {
  const now = Date.now();
  const envArg = env.isLocal ? null : env.environmentId;
  const projectsP = listProjects(envArg).then((projects) => ({ projects, projectsError: null }), (e) => ({ projects: new Map(), projectsError: String(e.message ?? e) }));
  const all = await listAll(envArg);
  const top = all.filter((t) => !isSubagent(t));
  const rootsP = liveSubagentRoots(envArg, top).then((roots) => ({ roots }), (error) => ({ error }));
  const eligible = top.filter((t) => !isReviewBot(t) && !isProbe(t) && t.threadId !== ctx.self);
  // 命名和故障检查覆盖所有合格顶层线程；纳管线程的运行活动合并到 tailOf/activityOf 单次读取。
  const scope = env.isLocal ? {} : { environmentId: env.environmentId };
  const maintenance = [];
  const patrolExcluded = [];
  const idleStates = new Map();
  const classified = await pool(eligible, ctx.conc, async (t) => {
    const persistent = ctx.isManaged(env.environmentId, t.threadId);
    let lookupError;
    const lookup = !persistent && (t.pullRequestCount || t.openPullRequestCount || t.pullRequests?.length)
      ? await call("list_thread_pull_requests", { threadId: t.threadId, ...scope }).catch((e) => {
          lookupError = "PR 关联读取失败：" + e.message;
          return null;
        })
      : null;
    // 旧版缺 source 的记录仅作维护证据，堆叠关系不授予本线收尾权限。
    const prList = (lookup?.pullRequests ?? []).filter((p) => p.source == null || directPr(p));
    const closeoutPrs = prList.filter(directPr);
    const closeout = closeoutPrs.some((p) => ["open", "merged"].includes(p.state));
    if (persistent || closeout) {
      const fault = ["failed", "interrupted", "cancelled"].includes(t.status) ? { fault: "failed", faultRunId: t.latestRunId ?? null } : {};
      return { ...t, ...fault, ...(persistent ? {} : { closeoutPrs }) };
    }
    const naming = renameOf(t.title, (t.pullRequests ?? []).filter((p) => p.source === "created").map((p) => `${p.repository}#${p.number}:${p.state}`));
    const [health, idle] = await Promise.all([
      inspectMaintenance(t, scope, ctx.cfg.thresholds, now),
      idleStateOf(scope, t, ctx),
    ]);
    const openPrs = prList.filter((p) => p.state === "open");
    const mergedPrs = prList.filter((p) => p.state === "merged").map((p) => `${p.repository}#${p.number}:merged`);
    const mergedIdle = Boolean(!LIVE.has(t.status) && !openPrs.length && mergedPrs.length);
    const maintPrHealth = !LIVE.has(t.status) && openPrs.length
      ? (await pool(openPrs, ctx.conc, async (p) => {
          const tag = `${p.repository}#${p.number}:${p.state}${p.watching === false ? "(unwatched)" : ""}`;
          const live = await prLiveOf(tag, p.url);
          if (!live || live.unavailable) return null;
          return {
            repo: live.repo, pr: `#${live.num}`, host: live.host, head: live.head, headAt: live.headAt,
            headReview: live.headReview, reviewsOnHead: live.reviewsOnHead, checks: live.checks,
            lastCommentAt: live.lastCommentAt, lastCommentBy: live.lastCommentBy, latestAt: live.latestAt,
            failChecks: live.failChecks, pendingChecks: live.pendingChecks, mergeable: live.mergeable ?? null,
          };
        })).filter(Boolean)
      : [];
    const gate = maintenancePrGate(maintPrHealth, openPrs.length, idle.lastRunEndedAt);
    const reviewIdle = gate.openPrIdle || gate.baselineReview || gate.lateReview;
    const openPrTags = openPrs.map((p) => `${p.repository}#${p.number}:${p.state}${p.watching === false ? "(unwatched)" : ""}`);
    const pendingHandoff = ctx.state.pendingHandoffs.find((h) => h.sourceEnvironmentId === env.environmentId && h.sourceThreadId === t.threadId) ?? null;
    const hold = ctx.state.threads[threadKey(env.environmentId, t.threadId)] ?? null;
    const item = {
      id: t.threadId, title: clip(t.title, 80), link: t.link, status: t.status, scope: "maintenance",
      ...(t.latestRunId ? { latestRunId: t.latestRunId } : {}),
      ...(mergedIdle ? { mergedIdle: true, prs: mergedPrs } : {}),
      ...(reviewIdle ? { ...gate, prs: openPrTags, prHealth: maintPrHealth } : {}),
      ...(pendingHandoff ? { pendingHandoff } : {}),
      ...(hold ? { hold } : {}),
      ...(t.updatedAt ? { updatedAt: t.updatedAt } : {}),
      ...naming, ...health, ...(lookupError ? { error: lookupError } : {}),
    };
    if (health.fault || naming.needsRename || item.error || mergedIdle || reviewIdle || pendingHandoff) maintenance.push(item);
    patrolExcluded.push({ id: item.id, title: item.title, link: item.link, reason: "无派活、交接目标或本线 PR 依据" });
    idleStates.set(t.threadId, idle);
    return null;
  });
  const candidates = classified.filter(Boolean);
  const owned = (t) => candidates.some((c) => c.threadId === t.threadId);
  const enriched = await pool(candidates, ctx.conc, async (t) => {
      const base = {
        id: t.threadId,
        link: t.link,
        title: clip(t.title, 80),
        fault: t.fault, faultRunId: t.faultRunId, latestRunId: t.latestRunId, queuedRunId: t.queuedRunId, lastActivityAt: t.lastActivityAt,
        ...(t.closeoutPrs ? { scope: "pr-closeout" } : {}),
        createdBy: t.createdBy,
        status: t.status,
        updatedAt: t.updatedAt,
        projectId: t.projectId,
        model: `${t.providerInstanceId}/${t.model}`,
        prs: (t.closeoutPrs ?? t.pullRequests ?? []).map((p) => `${p.repository}#${p.number}:${p.state}${p.watching === false ? "(unwatched)" : ""}`),
      };
      try {
        // tailOf 与 list_thread_pull_requests 并发，减少串行往返。
        const [tail, livePrsResp] = await Promise.all([
          tailOf(envArg, t, ctx, now),
          t.closeoutPrs ? { pullRequests: t.closeoutPrs } : call("list_thread_pull_requests", { threadId: t.threadId, ...scope }).catch(() => null),
        ]);
        const livePrs = livePrsResp?.pullRequests;
        // 挂了监听的 open PR 仍要对账：订阅存在 ≠ 事件真的唤醒了线程。
        // latestAt 晚于线程最后消息说明有新结论而线程没反应——标 (stale)，按「监听掉了」处理。
        const lastMsgMs = Date.parse(tail.lastMsgAt ?? "") || 0;
        const health = [];
        const unwatched = new Map();
        const prs = livePrs
          ? await pool(
              livePrs, ctx.conc, async (p) => {
                let tag = `${p.repository}#${p.number}:${p.state}${p.watching === false ? "(unwatched)" : ""}`;
                if (p.state !== "open") return tag;
                if (p.watching === false && p.url) unwatched.set(p.url, tag);
                const live = await prLiveOf(tag, p.url);
                if (!live) return tag;
                if (live.unavailable) return `${tag}(health-unavailable)`;
                health.push(live);
                if (live.latestAt && Date.parse(live.latestAt) > lastMsgMs) tag += "(stale)";
                return tag;
            })
          : base.prs;
        const prHealth = health.map((h) => ({
          repo: h.repo,
          pr: `#${h.num}`,
          host: h.host,
          head: h.head,
          headAt: h.headAt,
          headReview: h.headReview,
          reviewsOnHead: h.reviewsOnHead,
          checks: h.checks,
          lastCommentAt: h.lastCommentAt,
          lastCommentBy: h.lastCommentBy,
          latestAt: h.latestAt,
          failChecks: h.failChecks,
          pendingChecks: h.pendingChecks,
          mergeable: h.mergeable ?? null,
          openHours: h.openHours,
          rounds: h.reviewRounds,
          inline24h: h.inline24h,
          inlineP0P2: h.inlineP0P2,
        }));
        const openPrUrls = Object.fromEntries((livePrs ?? []).filter((p) => p.state === "open" && p.url).map((p) => [`${p.repository}#${p.number}`, p.url]));
        return { ...base, prs, ...tail, ...(Object.keys(openPrUrls).length ? { openPrUrls } : {}), needsWatch: unwatched.size > 0, ...(unwatched.size ? { needsWatchUrls: [...unwatched.keys()], needsWatchPrs: [...unwatched.values()] } : {}), ...renameOf(t.title, prs), ...convergenceOf(health), ...(prHealth.length ? { prHealth } : {}) };
      } catch (e) {
        // 取不到详情 ≠ 线程没事：标成 incomplete，报告必须逐条交代（否则会被当成「推进中」）。
        return { ...base, ...renameOf(t.title, base.prs), error: String(e.message ?? e), incomplete: true };
      }
  });
  const byId = new Map(enriched.map((x) => [x.id, x]));
  // 排除的是巡检处置，不是实际占用；仅补容量所需的只读绑定/run/资源字段。
  for (const [id, state] of idleStates) byId.set(id, state);
  const waiting = top.filter((t) => byId.get(t.threadId)?.waitingResources && countsCapacity(t, ctx.self)).map((t) => clip(t.title, 40));
  const { occupying, capacity, projects } = await occupancyOf(env, top, (t) => byId.get(t.threadId), now, rootsP, projectsP, waiting, ctx);
  return {
    env,
    now,
    top,
    owned,
    enriched,
    occupying,
    capacity,
    projects,
    patrolExcluded,
    maintenance,
  };
}

function finalizeEnv(raw, ctx, { targetBySource, envCapacityById }) {
  const { env, now, top, owned, enriched, occupying, capacity, projects, patrolExcluded, maintenance: rawMaintenance } = raw;
  const sinceMs = ctx.round.full ? null : (Date.parse(ctx.round.since ?? "") || null);
  const owners = latestHandoffOwners(ctx.state.managedThreads);
  const needsPredecessor = (h) => h && !h.launchedThreadLink && !h.needsUser &&
    (h.candidates ?? [h]).some((target) => target.launch?.waitFor || uncheckedOwner(owners, h, target));
  const attachHandoff = (item, key) => {
    const pendingHandoff = item.pendingHandoff ?? ctx.state.pendingHandoffs.find((h) => h.sourceEnvironmentId === env.environmentId && h.sourceThreadId === item.id);
    const handoffTarget = pendingHandoff ? targetBySource.get(key) ?? null : null;
    let handoffTargetPoolReady = false;
    if (pendingHandoff && !pendingHandoff.launchedThreadLink && !pendingHandoff.launch && !pendingHandoff.candidates?.length && !pendingHandoff.needsUser) {
      const targetCap = envCapacityById.get(pendingHandoff.targetEnvironmentId);
      const repoKey = Object.keys(targetCap?.freeByRepo ?? {}).find((k) => k.toLowerCase() === String(pendingHandoff.canonicalKey ?? "").toLowerCase());
      handoffTargetPoolReady = Boolean(targetCap && !(targetCap.blocked?.length) && repoKey && targetCap.freeByRepo[repoKey] > 0);
    }
    return { pendingHandoff, handoffTarget, handoffTargetPoolReady };
  };
  const maintenance = [];
  for (const m of rawMaintenance) {
    const key = threadKey(env.environmentId, m.id);
    const { pendingHandoff, handoffTarget, handoffTargetPoolReady } = attachHandoff(m, key);
    const updatedMs = Date.parse(m.updatedAt ?? "") || 0;
    const handoffWake = Boolean(needsPredecessor(pendingHandoff) || handoffTarget?.hasWorkActivity || handoffTargetPoolReady || pendingHandoff?.needsUser);
    const heldMerged = Boolean(
      (m.mergedIdle || m.baselineReview || pendingHandoff) && !m.openPrIdle && !m.fault && !m.needsRename && !m.error && !handoffWake
      && m.hold?.recheckAt && Date.parse(m.hold.recheckAt) > now
      && sinceMs !== null && updatedMs <= sinceMs,
    );
    if (heldMerged) continue;
    const { updatedAt: _u, ...rest } = m;
    maintenance.push({
      ...rest,
      ...(pendingHandoff ? { pendingHandoff } : {}),
      ...(handoffTarget ? { handoffTarget } : {}),
      ...(handoffTargetPoolReady ? { handoffTargetPoolReady } : {}),
    });
  }
  const prevUsed = ctx.state.lastRound?.occupancy?.[env.environmentId];
  const deviceFreed = Number.isInteger(prevUsed) && capacity.used < prevUsed;
  const active = occupying.length;
  const occupyingTitles = occupying.map((t) => clip(t.title, 40));
  const real = enriched
    .filter((x) => !isDelegatedTask(x.task, x.hasWorktree))
    .map((x) => {
      const key = threadKey(env.environmentId, x.id);
      const { pendingHandoff, handoffTarget, handoffTargetPoolReady } = attachHandoff(x, key);
      const candidate = {
        ...x,
        ...(needsPredecessor(pendingHandoff) ? { needsPredecessor: true } : {}),
        ...(pendingHandoff ? { pendingHandoff } : {}),
        ...(handoffTarget ? { handoffTarget } : {}),
        ...(handoffTargetPoolReady ? { handoffTargetPoolReady } : {}),
      };
      const hold = ctx.state.threads[key] ?? null;
      return { ...candidate, ...(hold ? { hold } : {}), ...triageOf(candidate, { since: ctx.round.full ? null : ctx.round.since, thresholds: ctx.cfg.thresholds, now, deviceFreed, resourceWakeHours: ctx.cfg.triage.resourceWakeHours, hold }) };
    });
  // 兜底对账：被任何过滤规则排除、但停在失败态的真实顶层线程。
  const realIds = new Set(real.map((x) => x.id));
  const failedTopLevel = top
    .filter((t) => owned(t) && ["failed", "interrupted", "cancelled"].includes(t.status) && !realIds.has(t.threadId) && !isProbe(t) && !isReviewBot(t))
    .map((t) => ({
      id: t.threadId,
      link: t.link,
      title: clip(t.title, 60),
      status: t.status,
      model: `${t.providerInstanceId}/${t.model}`,
      prs: (t.pullRequests ?? []).map((p) => `${p.repository}#${p.number}:${p.state}`),
      updatedAt: t.updatedAt,
      source: "filtered",
    }));
  const failedThreads = [
    ...real
      .filter((x) => ["failed", "interrupted", "cancelled"].includes(x.status))
      .map((x) => ({
        id: x.id,
        link: x.link,
        title: x.title,
        status: x.status,
        model: x.model,
        hasWorktree: x.hasWorktree,
        prs: x.prs,
        runs: x.runs,
        task: x.task,
        tail: x.tail,
        source: "candidates",
      })),
    ...maintenance.filter((x) => x.fault === "failed").map((x) => ({ ...x, source: "maintenance" })),
    ...failedTopLevel,
  ];
  const needsWatchThreads = real
    .filter((x) => x.needsWatch)
    .map((x) => ({ id: x.id, link: x.link, prs: x.needsWatchPrs, urls: x.needsWatchUrls ?? [] }));
  const needsRenameThreads = real
    .filter((x) => x.needsRename)
    .map((x) => ({ id: x.id, title: x.title, reasons: x.renameReasons, prs: x.prs, task: x.task, tail: x.tail }));
  needsRenameThreads.push(...maintenance.filter((x) => x.needsRename));
  const convergenceAuditThreads = real
    .filter((x) => x.needsConvergenceAudit)
    .map((x) => ({ id: x.id, link: x.link, prs: x.convergenceAuditPrs }));
  return {
    environmentId: env.environmentId,
    label: env.label,
    activeTopLevel: active,
    occupying: occupyingTitles,
    capacity,
    projects: [...projects].map(([id, identity]) => ({ id, canonicalKey: identity?.canonicalKey ?? null })),
    openThreads: openThreadsOf(top),
    // 静默候选只留识别与分诊字段：巡检对它们只记一行，不再深读。
    candidates: real.map((x) => (x.triage === "quiet" ? pick(x, QUIET_FIELDS) : x)),
    delegatedExcluded: enriched.length - real.length,
    patrolExcluded,
    maintenance,
    failedTopLevel,
    failedThreads,
    needsWatchThreads,
    needsRenameThreads,
    convergenceAuditThreads,
    // 汇报只允许引用这里的计数；从候选摘要或记忆里估数会把漏做的体检写成 0。
    checks: {
      patrolExcluded: patrolExcluded.length,
      candidates: real.length,
      hot: real.filter((x) => x.triage === "hot").length,
      quiet: real.filter((x) => x.triage === "quiet").length,
      failedThreads: failedThreads.length,
      needsWatchThreads: needsWatchThreads.length,
      needsRenameThreads: needsRenameThreads.length,
      convergenceAuditThreads: convergenceAuditThreads.length,
    },
  };
}

export async function runSnapshot({ self = null, tail = 4, chars = 600, concurrency = 6, capacityOnly = false, full = false, connected = false } = {}) {
  if (!hasSession()) {
    const err = new Error(NO_SESSION);
    err.exitCode = 2;
    throw err;
  }
  const state = loadState();
  const managed = new Set(managedThreadsOf(state).map((x) => JSON.stringify([x.environmentId, x.threadId])));
  const prefs = loadConfig();
  const cfg = prefs.config;
  const known = loadEnvironments();
  const aliasOf = new Map(Object.entries(known.environments).map(([alias, e]) => [e.environmentId, { alias, device: e.device }]));
  const deviceOf = new Map(cfg.capacity.devices.map((d) => [known.environments[d.device]?.environmentId, d]).filter(([id]) => id));
  const round = full ? { full: true, reason: "--full" }
    : !state.lastRound?.handoffQueueVersion ? { full: true, reason: "待交接队列首次对账" }
      : fullRoundOf(state.lastRound, cfg.triage);
  configurePr({ convergenceAudit: cfg.convergenceAudit });
  const ctx = {
    self, tail, chars, conc: concurrency, state, cfg, known, aliasOf, deviceOf, round,
    isManaged: (environmentId, threadId) => managed.has(JSON.stringify([environmentId, threadId])),
  };
  // 以开始时间作快照时间：取证过程中发生的事件留给下一轮的分诊去看见。
  const generatedAt = new Date().toISOString();
  if (!connected) await connect("t3-patrol");
  const links = await call("t3_environment_links", {});
  const envs = [{ environmentId: links.environmentId, label: "本机", isLocal: true }];
  const unreachable = [];
  for (const l of links.links ?? []) {
    if (l.status === "reachable") envs.push({ environmentId: l.environmentId, label: l.label });
    else unreachable.push({ environmentId: l.environmentId, label: l.label, status: l.status, error: l.lastError });
  }
  let results;
  if (capacityOnly) {
    results = await pool(
      envs.map((e) => () => capacityEnv(e, ctx).catch((err) => ({ environmentId: e.environmentId, label: e.label, error: String(err.message ?? err) }))),
      4,
      (run) => run(),
    );
  } else {
    const reachableIds = new Set(envs.map((e) => e.environmentId));
    const launchedHandoffs = (state.pendingHandoffs ?? []).filter((h) => h.launchedThreadLink);
    const [rawEnvs, handoffTargets] = await Promise.all([
      pool(
        envs.map((e) => () => snapshotEnv(e, ctx).catch((err) => ({ environmentId: e.environmentId, label: e.label, error: String(err.message ?? err) }))),
        4,
        (run) => run(),
      ),
      pool(launchedHandoffs, 4, async (h) => [threadKey(h.sourceEnvironmentId, h.sourceThreadId), await handoffTargetOf(h, reachableIds, links.environmentId)]),
    ]);
    const targetBySource = new Map(handoffTargets);
    const envCapacityById = new Map(rawEnvs.filter((r) => !r.error && r.capacity).map((r) => [r.env.environmentId, r.capacity]));
    results = rawEnvs.map((r) => (r.error ? r : finalizeEnv(r, ctx, { targetBySource, envCapacityById })));
  }
  const { version, ...prefsRest } = cfg;
  const config = { source: prefs.source, warnings: prefs.warnings, errors: prefs.errors, ...prefsRest };
  for (const d of cfg.capacity.devices) {
    if (!known.environments[d.device]) config.warnings.push(`capacity.devices：设备 ${d.device} 不在 environments.json，它的池本轮不生效`);
  }
  const linked = new Set([...envs, ...unreachable].map((e) => e.environmentId));
  // unlisted/missing 非空说明环境集合与 environments.json 不一致，对照表需要重新认。
  const environmentsFile = {
    source: known.source,
    warnings: known.warnings,
    errors: known.errors,
    unlisted: [...linked].filter((id) => !aliasOf.has(id)),
    missing: Object.keys(known.environments).filter((alias) => !linked.has(known.environments[alias].environmentId)),
  };
  const environments = results.map((r) => ({ ...(aliasOf.get(r.environmentId) ?? {}), ...r }));
  for (const u of unreachable) Object.assign(u, aliasOf.get(u.environmentId) ?? {});
  const triage = capacityOnly ? undefined : { full: round.full, ...(round.full ? { reason: round.reason } : { since: round.since }) };
  const lastRound = state.lastRound ? { at: state.lastRound.at } : null;
  const owners = latestHandoffOwners(state.managedThreads);
  const handoffPredecessors = state.pendingHandoffs.filter((h) => !h.launchedThreadLink).flatMap((h) =>
    (h.candidates ?? [h]).flatMap((target) => {
      const threadId = uncheckedOwner(owners, h, target);
      return threadId ? [{ source: h.sourceLink, environmentId: target.targetEnvironmentId, threadId }] : [];
    }));
  return { generatedAt, localEnvironmentId: links.environmentId, config, lastRound, pendingHandoffs: state.pendingHandoffs, handoffPredecessors, triage, environmentsFile, unreachable, environments };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (name, dflt) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
  };
  const snapshot = await runSnapshot({
    self: opt("self", null),
    tail: Number(opt("tail", 4)),
    chars: Number(opt("chars", 600)),
    concurrency: Number(opt("concurrency", 6)),
    capacityOnly: args.includes("--capacity-only"),
    full: args.includes("--full"),
  });
  console.log(JSON.stringify(snapshot, null, 1));
}

// 技能常经符号链接安装：比较 realpath，否则直接运行时静默不执行。
if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    if (e.exitCode === 2) {
      console.error(e.message);
      process.exit(2);
    }
    console.error(e.stack ?? String(e));
    process.exitCode = 1;
  });
}
