#!/usr/bin/env node
// 巡检一轮的脚本骨架：主代理只读 start 的决策包、派子代理、审批决定、跑 run 与 finish。
//
// 用法（--dir 缺省 /tmp/t3-patrol，四个子命令共用）：
//   node patrol-round.mjs start --self <本线程 id>
//       跑完整快照（写 <dir>/snapshot.json），代挂缺失的 PR 监听，按批写研判输入 <dir>/judge-N.json，
//       题库有缺口时写补货输入 <dir>/refill/*.json；stdout 输出决策包（字段见 packOf）。
//   node patrol-round.mjs review <judge-N.out.json …>
//       合并研判结果到 <dir>/decisions.json，输出一行一条的审批表；主代理改 decisions.json 即可否决或修改。
//   node patrol-round.mjs run
//       执行 decisions.json：交接入账/销账，calls 逐条调用并回读（消息等到对应 run 启动，最多 2 分钟；改名、settle 核状态）。
//       重跑只补跑没有成功结果的调用，改过失败项的 calls 后再跑一次即可补救。
//   node patrol-round.mjs finish [--dispatch <dispatch-queue 输出>]
//       写线程状态表与本轮记账，stdout 输出报告骨架（Markdown）。
// 研判结果（每项一条线程）：{ environmentId, threadId, link, title, kind, action, summary, calls?, handoff?, handoffResolve?,
//   closeout?, waitFor?, recheckMinutes?, needsUser?, blocker? }，格式见 references/judge.md。

import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { call, connect, hasSession, NO_SESSION } from "./t3-mcp.mjs";
import { isSettle, runCalls, watchAll } from "./patrol-batch.mjs";
import { inspectMaintenance } from "./patrol-maintenance.mjs";
import { PATROL_MODEL } from "./patrol-config.mjs";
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
      if (h && it.kind !== "maintenance") it.pendingHandoff = h;
    }
    for (let i = 0; i < items.length; i += size) batches.push({ environmentId: env.environmentId, alias: env.alias ?? env.label, items: items.slice(i, i + size) });
  }
  return batches;
}

const poolText = (cap) => (cap?.pools ?? []).map((p) => `${p.name} ${p.used}/${p.max}`).join("，");

export function packOf(snap, { dir, batches, watch = [], dispatch }) {
  const envs = (snap.environments ?? []).map((e) => ({
    alias: e.alias ?? e.label, environmentId: e.environmentId,
    ...(e.error ? { error: e.error } : {
      ...e.checks,
      capacity: poolText(e.capacity), ...(e.capacity?.blocked?.length ? { blocked: e.capacity.blocked } : {}),
      ...(e.capacity?.unverifiedThreads?.length ? { unverified: e.capacity.unverifiedThreads.length } : {}),
    }),
  }));
  const failedWatch = watch.filter((w) => w.error);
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
    watch: { added: watch.filter((w) => w.result).length, skipped: watch.filter((w) => w.skipped).length, failed: failedWatch.map((w) => `${w.url}：${w.error}`) },
    maxConcurrent: snap.config?.subagents?.maxConcurrent ?? 3,
    judge: batches.map((b, i) => ({ file: join(dir, `judge-${i + 1}.json`), out: join(dir, `judge-${i + 1}.out.json`), env: b.alias, items: b.items.length })),
    handoffs: (snap.pendingHandoffs ?? []).filter((h) => !snap.environments?.some((e) => e.environmentId === h.sourceEnvironmentId && e.patrolExcluded?.some((x) => x.id === h.sourceThreadId))).map((h) => ({ source: h.sourceLink, target: h.targetEnvironmentId, blocker: h.blocker, launched: h.launchedThreadLink ?? null })),
    dispatch,
  };
}

export const recoveryMessage = "【巡检恢复】请在原工作区核对已有工作，恢复到故障前的中断点，保留排队中的用户指令。本次维护只核验恢复情况。";

export function judgeInput(snap, batch, { out }) {
  return {
    generatedAt: snap.generatedAt, lastRound: snap.lastRound,
    thresholds: snap.config?.thresholds, convergenceAudit: snap.config?.convergenceAudit, modelSelection: PATROL_MODEL,
    environment: { alias: batch.alias, environmentId: batch.environmentId },
    items: batch.items, out,
    ...(batch.items.some((i) => i.kind === "maintenance") ? { maintenanceRecoveryMessage: recoveryMessage } : {}),
    commands: {
      evidence: `node ${join(SCRIPTS, "patrol-evidence.mjs")} --thread <threadId>@${batch.environmentId} [--pr <owner/repo#N>@<PR URL>] [--after <position>] [--queue]`,
    },
  };
}

// 执行边界以快照身份为准，整批校验先于任何副作用。
export function validateMaintenance(snap, decisions, managed = managedKeys()) {
  const restricted = new Map();
  for (const env of snap.environments ?? []) {
    for (const item of [...(env.patrolExcluded ?? []), ...(env.maintenance ?? [])]) {
      restricted.set(threadKey(env.environmentId, item.id), item);
    }
  }
  for (const d of decisions) {
    const key = threadKey(d.environmentId, d.threadId);
    const item = restricted.get(key) ?? (managed.has(key) ? null : {});
    for (const h of [d.handoff, d.handoffResolve].filter(Boolean)) {
      if (!managed.has(sourceKey(h)) || restricted.has(sourceKey(h))) throw new Error("maintenance 禁止交接");
    }
    if (item && (d.handoff || d.handoffResolve || d.closeout || !["none", "report", "rename", "send", "interrupt"].includes(d.action))) throw new Error("maintenance 动作越界");
    for (const c of d.calls ?? []) {
      const target = threadKey(c.args?.environmentId, c.args?.threadId);
      if (!item && !restricted.has(target) && (!c.args?.threadId || managed.has(target))) continue;
      if (!item || key !== target) throw new Error("maintenance 调用目标不符");
      if (item.needsRename && c.tool === "t3_thread_update" && c.args.action === "rename" && hasRef(c.args.title)) continue;
      if (c.tool === "t3_thread_send" && (c.args.message !== recoveryMessage || Object.keys(c.args).some((k) => !["threadId", "environmentId", "mode", "message"].includes(k)))) throw new Error("maintenance 续跑只允许研判输入中的恢复消息");
      if (item.fault && ["send", "interrupt"].includes(d.action) && hasRef(d.recoveryEvidence) && ["t3_thread_interrupt", "t3_thread_send"].includes(c.tool)) continue;
      throw new Error("maintenance 只允许命名或有证据的故障恢复");
    }
  }
}

export async function refreshRecovery(snap, d, read = call) {
  const item = snap.environments.find((e) => e.environmentId === d.environmentId)?.maintenance?.find((m) => m.id === d.threadId);
  if (!item || !(d.calls ?? []).some((c, i) => !d.results?.[i]?.ok && c.tool !== "t3_thread_update")) return;
  const scope = { environmentId: d.environmentId };
  const r = await read("t3_thread_read", { ...scope, threadId: d.threadId, limit: 1, maxCharsPerItem: 1 });
  const health = await inspectMaintenance({ ...r.thread, threadId: d.threadId }, scope, snap.config.thresholds, Date.now(), read);
  if (!item.faultRunId || health.faultRunId !== item.faultRunId || health.fault !== item.fault ||
      health.lastActivityAt !== item.lastActivityAt || health.queuedRunId !== item.queuedRunId || r.thread?.status !== item.status) {
    throw new Error("maintenance 故障证据已变化或缺少 run 身份，请重新研判");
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
const VERIFY_STEP = Number(process.env.T3_PATROL_VERIFY_STEP_MS ?? 15000);
const VERIFY_MAX = Number(process.env.T3_PATROL_VERIFY_MAX_MS ?? 120000);

// 回读写操作的可观察结果：消息看对应 run，改名看标题，settle 看状态。
async function verify(c, result) {
  const scope = { environmentId: c.args.environmentId, threadId: c.args.threadId };
  for (let waited = 0; ; waited += VERIFY_STEP) {
    const h = await call("t3_thread_read", { ...scope, limit: 1, maxCharsPerItem: 1 }).catch((e) => ({ error: e.message }));
    if (h.error) return { verified: "unknown", error: h.error };
    if (c.tool === "t3_thread_update") return { verified: h.thread?.title === c.args.title ? "renamed" : "title-mismatch" };
    if (c.tool === "t3_thread_organize") return { verified: h.thread?.settled ? "settled" : "not-settled" };
    if (c.tool !== "t3_thread_send") return { verified: h.thread?.status ?? "unknown" };
    if (result?.queuedRunId && (!result.runId || result.delivery === "queued")) return { verified: "queued", queuedRunId: result.queuedRunId };
    const runs = h.recentRuns ?? [];
    const run = result?.runId ? runs.find((r) => (r.runId ?? r.id) === result.runId) : null;
    if (run && STARTED.has(run.status)) return { verified: run.status, runId: run.runId ?? run.id };
    if (waited >= VERIFY_MAX) return { verified: run?.status ?? "not-started" };
    await sleep(VERIFY_STEP);
  }
}

export function reportOf(snap, decisions, { dispatch = null } = {}) {
  const lines = [`## 巡检 ${snap.generatedAt}`, "", `派活模型：${PATROL_MODEL.model}（${PATROL_MODEL.options.thinking}）｜分诊：${snap.triage?.full ? `全量（${snap.triage.reason}）` : "增量"}`];
  for (const e of snap.environments ?? []) {
    lines.push("", `### ${e.alias ?? e.label}`);
    if (e.error) { lines.push(`- 不可读：${e.error}`); continue; }
    for (const d of decisions.filter((x) => x.environmentId === e.environmentId)) {
      const results = (d.results ?? []).map((r) => (r.ok ? r.verified ?? "ok" : `失败：${r.error}`)).join("，");
      lines.push(`- ${d.link ?? d.threadId} ${d.title ?? ""}：${d.summary}${results ? `｜${results}` : ""}`);
    }
    const quiet = (e.candidates ?? []).filter((c) => c.triage === "quiet");
    if (quiet.length) lines.push(`- 静默 ${quiet.length} 个：${quiet.map((c) => c.title).join("、")}`);
    const k = e.checks ?? {};
    lines.push(`- 例行复核：失败 ${k.failedThreads ?? "未知"}，缺监听 ${k.needsWatchThreads ?? "未知"}，命名 ${k.needsRenameThreads ?? "未知"}，久审 ${k.convergenceAuditThreads ?? "未知"}，仅维护 ${k.patrolExcluded ?? "未知"}；容量 ${poolText(e.capacity) || "未知"}`);
  }
  for (const u of snap.unreachable ?? []) lines.push("", `### ${u.alias ?? u.label}`, `- 不可达：${u.error ?? u.status}`);
  if (dispatch) {
    lines.push("", "### 本轮派活");
    if (dispatch.skipped) lines.push(`- 未派：${dispatch.skipped}`);
    for (const h of dispatch.handoffs ?? []) lines.push(`- 交接 ${h.source} → ${h.target ?? "—"}：${h.link ?? h.blocked ?? h.error ?? ""}`);
    for (const l of dispatch.launched ?? []) lines.push(`- ${l.ref ?? l.title} → ${l.device}：${l.link ?? ""}${l.pending ? "（工作树准备中）" : ""}${l.error ? `失败：${l.error}` : ""}${l.planned ? "（dry-run 未执行）" : ""}`);
    for (const d of dispatch.dropped ?? []) lines.push(`- 移出题库 ${d.ref}：${d.reason}`);
    for (const d of dispatch.recheck ?? []) lines.push(`- 转重核 ${d.ref}：${d.reason}`);
    for (const i of dispatch.idle ?? []) lines.push(`- 空位 ${i.device}/${i.pool} 余 ${i.free}：${i.reason ?? "出队未提供原因"}`);
  }
  const ask = decisions.filter((d) => d.needsUser);
  const blocked = decisions.filter((d) => d.blocker || (d.results ?? []).some((r) => !r.ok));
  if (ask.length) lines.push("", "### 需要你决定", ...ask.map((d) => `- ${d.link ?? d.threadId}：${d.needsUser}`));
  if (blocked.length) lines.push("", "### 阻塞", ...blocked.map((d) => `- ${d.link ?? d.threadId}：${d.blocker ?? (d.results ?? []).filter((r) => !r.ok).map((r) => r.error).join("；")}`));
  return `${lines.join("\n")}\n`;
}

async function dispatchStatus(snap, dir) {
  const { loadConfig } = await import(join(DISPATCH, "dispatch-config.mjs"));
  const { config, errors, warnings } = loadConfig();
  if (errors.length) return { enabled: false, reason: errors.join("；") };
  const { existsSync } = await import("node:fs");
  const { configDir } = await import("./patrol-config.mjs");
  if (config.mode === "off" || !config.repos.length) return { enabled: false, reason: config.mode === "off" ? "mode 为 off" : "repos 为空" };
  if (existsSync(join(configDir(), "PAUSE"))) return { enabled: false, reason: "PAUSE 存在" };
  const { slotsOf } = await import(join(DISPATCH, "dispatch-queue.mjs"));
  const free = [...slotsOf(snap).values()].filter((s) => s.free > 0).map((s) => ({ device: s.alias, pool: s.pool, free: s.free }));
  const { refillPlan } = await import(join(DISPATCH, "dispatch-plan.mjs"));
  try {
    const plan = await refillPlan({ capacity: snap, briefDir: join(dir, "refill"), connected: true });
    const skipOf = new Map(plan.repos.filter((r) => r.skip).map((r) => [r.repo, r.skip]));
    return {
      enabled: true, mode: config.mode, free, ...(warnings.length ? { warnings } : {}),
      refill: plan.refill.map((r) => ({ repo: r.repo, stock: r.stock, target: r.target, deficit: r.deficit, deviceGaps: r.deviceGaps, ...(plan.briefs?.[r.repo] ? { brief: plan.briefs[r.repo] } : {}), ...(skipOf.has(r.repo) ? { skip: skipOf.get(r.repo) } : {}), ...(r.unknownDevices ? { unknownDevices: r.unknownDevices } : {}) })),
      ...(plan.warnings ? { refillWarnings: plan.warnings } : {}),
    };
  } catch (e) {
    return { enabled: true, mode: config.mode, free, refillError: e.message };
  }
}

const readJson = (f) => JSON.parse(readFileSync(f, "utf8").replace(/^\uFEFF/, ""));

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [cmd, ...args] = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const dir = opt("dir") ?? "/tmp/t3-patrol";
  const decisionsFile = join(dir, "decisions.json");
  try {
    if (cmd === "start") {
      const self = opt("self");
      if (!self) throw new Error("start 需要 --self <本线程 id>");
      mkdirSync(dir, { recursive: true });
      const s = spawnSync(process.execPath, [join(SCRIPTS, "patrol-snapshot.mjs"), "--self", self], { encoding: "utf8", maxBuffer: 1 << 28 });
      if (s.status !== 0) {
        console.error(s.stderr);
        process.exit(s.status === 2 ? 2 : 1);
      }
      writeFileSync(join(dir, "snapshot.json"), s.stdout);
      const snap = JSON.parse(s.stdout);
      await connect("t3-patrol-round");
      const watch = await watchAll(snap);
      const batches = judgeBatches(snap, { size: snap.config?.subagents?.judgeBatch ?? 4 });
      batches.forEach((b, i) => writeFileSync(join(dir, `judge-${i + 1}.json`), `${JSON.stringify(judgeInput(snap, b, { out: join(dir, `judge-${i + 1}.out.json`) }), null, 1)}\n`));
      const dispatch = await dispatchStatus(snap, dir);
      console.log(JSON.stringify(packOf(snap, { dir, batches, watch, dispatch }), null, 1));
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
        if (d.handoffResolve && (d.calls ?? []).some((c) => settleGuard(d, c, pending))) continue;
        if (d.handoffResolve) resolveHandoff(state, d.handoffResolve);
        if (d.handoff || d.handoffResolve) d.handoffDone = true;
      }
      saveState(state);
      await connect("t3-patrol-round");
      const fresh = [];
      for (const d of decisions) {
        d.results ??= [];
        try {
          await refreshRecovery(snap, d);
        } catch (e) {
          for (const [i, c] of (d.calls ?? []).entries()) {
            if (!d.results[i]?.ok) d.results[i] = { tool: c.tool, ok: false, error: e.message };
          }
          continue;
        }
        for (const [i, c] of (d.calls ?? []).entries()) {
          if (d.results[i]?.ok) continue;
          const blocked = settleGuard(d, c, pending);
          if (blocked) {
            d.results[i] = { tool: c.tool, ok: false, error: blocked };
            continue;
          }
          [d.results[i]] = await runCalls([{ label: `${d.title ?? d.threadId} #${i}`, ...c }], { allowSettle: isSettle(c), roundValidated: true });
          fresh.push([d.results[i], c]);
        }
      }
      await Promise.all(fresh.map(async ([res, c]) => {
        if (res.ok && c.args?.threadId) Object.assign(res, await verify(c, res.result));
      }));
      writeFileSync(decisionsFile, `${JSON.stringify(decisions, null, 1)}\n`);
      const rows = decisions.flatMap((d) => (d.results ?? []).map((r) => `${d.title ?? d.threadId}｜${r.tool}｜${r.ok ? r.verified : `失败：${r.error}`}`));
      console.log(rows.join("\n") || "没有写操作");
      process.exitCode = decisions.some((d) => (d.results ?? []).some((r) => !r.ok)) ? 1 : 0;
    } else if (cmd === "finish") {
      const snap = readJson(join(dir, "snapshot.json"));
      let decisions = [];
      try { decisions = readJson(decisionsFile); } catch (e) { if (e.code !== "ENOENT") throw e; }
      const state = loadState();
      const alive = new Set((snap.environments ?? []).flatMap((e) => (e.candidates ?? []).map((c) => threadKey(e.environmentId, c.id))));
      validateMaintenance(snap, decisions);
      recordDecisions(state, decisions.filter((d) => alive.has(threadKey(d.environmentId, d.threadId))), { alive });
      commitRound(state, snap);
      saveState(state);
      const dispatchFile = opt("dispatch");
      process.stdout.write(reportOf(snap, decisions, { dispatch: dispatchFile ? readJson(dispatchFile) : null }));
    } else {
      console.error("用法：node patrol-round.mjs start --self <id> | review <judge 输出…> | run | finish [--dispatch <文件>]  （均可加 --dir）");
      process.exitCode = 2;
    }
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
