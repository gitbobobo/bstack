#!/usr/bin/env node
// 出队派活：按快照的实际空位，先建待交接线程，再按题库顺序弹出 ready 题目建线。可用本轮优先清单调整顺序。
//
// 用法：node dispatch-queue.mjs --capacity <快照> [--order <优先清单>] [--patrol --dir <本轮目录> | --user] [--dry-run]
// 快照可以是完整快照或 --capacity-only；--patrol 用巡检固定模型，否则用 t3-dispatch 配置的 model。
// --user 表示用户当面要求派活：跳过 mode 与 PAUSE 闸，perRun 仍封顶。
// 顺序：
//   1. 闸：config.mode 为 off、repos 为空或 ~/.config/bstack/PAUSE 存在时不出队；mode 为 dry-run 等同 --dry-run。
//   2. 交接：pendingHandoffs 中带 launch 且未建线的，先核同需求前序，再按 waitingSince 占目标设备同池空位建线，并回写 launchedThreadLink；
//      每条就绪交接只用一个名额，等待前置或设备的交接保留在队列；带 needsUser（等用户授权）的不建线也不占池，即使写了 launch。
//   3. 题库：各仓库轮流弹出未过期 ready 条目，设备取条目 devices 与配置 devices 的交集中优先保留其他任务独占的空位；
//      弹出前复核来源：已关闭、出了 PR、离开准入状态或加了暂缓标签的移出题库，正文有更新的改回 pending 待重核，都不占空位。
//   4. 派出复用 dispatch-launch（查重、认领、建线、记账、回读）；派出、已有线程或已被认领的从题库移除。
// 每轮总数受 limits.perRun 与 limits.perDay 余量封顶。
// 输出 { budget, handoffs, launched, dropped, recheck, idle }：idle 逐池说明余位原因。有失败时退出码 1，巡检续查未完时退出码 3（未执行任何派发）。

import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./dispatch-config.mjs";
import { ledgerSummary, readLedger, run } from "./issue-source.mjs";
import { dispatchTier, labelPolicy } from "./dispatch-labels.mjs";
import { applyPatch, readPool, removeIds, stockOf } from "./candidate-pool.mjs";
import { launchConfigFor, launchOne } from "./dispatch-launch.mjs";
import { readRound } from "../../t3-patrol/scripts/patrol-refill.mjs";
import { configDir, loadEnvironments, PATROL_MODEL } from "../../t3-patrol/scripts/patrol-config.mjs";
import { handoffKey, latestHandoffOwners, uncheckedOwner, loadState, putHandoff, saveState } from "../../t3-patrol/scripts/patrol-state.mjs";
import { call, connect, hasSession, NO_SESSION } from "../../t3-patrol/scripts/t3-mcp.mjs";

const lower = (s) => String(s ?? "").toLowerCase();

export function slotsOf(capacity) {
  const slots = new Map();
  for (const e of capacity.environments ?? []) {
    if (e.error || !e.capacity) continue;
    for (const p of e.projects ?? []) {
      if (!p.canonicalKey) continue;
      const pool = e.capacity.poolByRepo?.[p.canonicalKey] ?? "general";
      const key = `${e.environmentId}/${pool}`;
      if (!slots.has(key)) slots.set(key, { environmentId: e.environmentId, alias: e.alias ?? e.label, pool, free: e.capacity.freeByRepo?.[p.canonicalKey] ?? 0, used: 0 });
    }
  }
  return slots;
}

const slotFor = (capacity, slots, environmentId, repo) => {
  const e = (capacity.environments ?? []).find((x) => x.environmentId === environmentId);
  const project = (e?.projects ?? []).find((p) => lower(p.canonicalKey) === lower(repo));
  if (!project) return null;
  const s = slots.get(`${environmentId}/${e.capacity?.poolByRepo?.[project.canonicalKey] ?? "general"}`);
  return s ? { slot: s, projectId: project.id } : null;
};

const envAlias = (capacity, environmentId) => {
  const e = (capacity.environments ?? []).find((x) => x.environmentId === environmentId);
  return e ? (e.alias ?? e.label ?? environmentId) : null;
};

function appendRemainingCandidates({ message, verificationOnly }, remaining, capacity) {
  if (!remaining.length || /(?:^|\n)>\s*后续[:：]/.test(message)) return message;
  const names = remaining.map((c) => c.label ?? envAlias(capacity, c.targetEnvironmentId) ?? c.targetEnvironmentId);
  const suffix = remaining.length > 1 ? "（顺序不限，空闲设备优先）" : "";
  const next = verificationOnly ? "回传验收结果后交接给" : "合并后按同一提示词换新 PR 号交接给";
  return `${message.trimEnd()}\n\n> 后续：${next} ${names.join("、")}${suffix}`;
}

// 接手销账不等于合并。即使目标改成 PR 标题或已离开快照，也须核对最近一棒。
function handoffGate(handoffs, managedThreads) {
  const owners = latestHandoffOwners(managedThreads);
  const earlier = new Map();
  for (const h of handoffs) {
    if (h.launchedThreadLink && handoffKey(h)) earlier.set(handoffKey(h), h.launchedThreadLink);
  }
  return (h, target) => {
    const { launch, targetEnvironmentId } = target;
    if (launch?.waitFor) return '待前序：' + launch.waitFor;
    const key = handoffKey(h, target);
    if (!key) return;
    if (earlier.has(key)) return '同需求同目标已有前序：' + earlier.get(key);
    earlier.set(key, h.sourceLink);
    const owner = uncheckedOwner(owners, h, target);
    if (owner) {
      return '待核前序交付：' + threadLink(targetEnvironmentId, owner);
    }
  };
}

// 只决定出队顺序；check(entry, repo) 返回 freshnessOf 结果，不通过的题目不占空位。
export function queuePlan({ capacity, config, environments, pool, ledger, order = [], handoffs = [], managedThreads = [], check = () => ({ ok: true }), now = Date.now() }) {
  const summary = ledgerSummary(ledger, { now });
  const dayLeft = config.limits.perDay > 0 ? Math.max(0, config.limits.perDay - summary.launched) : Infinity;
  let budget = Math.min(config.limits.perRun, dayLeft);
  const slots = slotsOf(capacity);
  const handoffPlan = [];
  const gate = handoffGate(handoffs, managedThreads);
  for (const h of [...handoffs].filter((x) => !x.launchedThreadLink).sort((a, b) => Date.parse(a.waitingSince) - Date.parse(b.waitingSince))) {
    if (h.candidates?.length) {
      const blockers = new Map(h.candidates.map((c) => [c, gate(h, c)]));
      const targetLabel = h.candidates.map((c) => c.label ?? envAlias(capacity, c.targetEnvironmentId) ?? c.targetEnvironmentId).join("/");
      if (h.needsUser) {
        handoffPlan.push({ handoff: h, target: targetLabel, blocked: `等你授权：${h.needsUser}` });
        continue;
      }
      let best = null;
      const reasons = [];
      for (const c of h.candidates) {
        const name = c.label ?? envAlias(capacity, c.targetEnvironmentId) ?? c.targetEnvironmentId;
        if (blockers.get(c)) { reasons.push(`${name} ${blockers.get(c)}`); continue; }
        const hit = slotFor(capacity, slots, c.targetEnvironmentId, h.canonicalKey);
        if (!hit) { reasons.push(`${name} 不可达或无该仓库项目`); continue; }
        const t = `${hit.slot.alias}/${hit.slot.pool}`;
        if (!c.launch) { reasons.push(`${t} 未写 launch`); continue; }
        if (c.launch.projectId !== hit.projectId) { reasons.push(`${t} launch.projectId（${c.launch.projectId}）与目标仓库项目（${hit.projectId}）不一致`); continue; }
        const avail = hit.slot.free - hit.slot.used;
        if (avail <= 0) { reasons.push(`${t} 没有空位`); continue; }
        if (!best || avail > best.avail) best = { candidate: c, hit, target: t, avail };
      }
      if (best) {
        best.hit.slot.used++;
        const remaining = h.candidates.filter((c) => c.targetEnvironmentId !== best.candidate.targetEnvironmentId);
        const waits = remaining.filter((c) => blockers.get(c)).map((c) =>
          (c.label ?? c.targetEnvironmentId) + '：' + blockers.get(c));
        const message = appendRemainingCandidates(best.candidate.launch, remaining, capacity);
        const resolved = {
          ...h,
          targetEnvironmentId: best.candidate.targetEnvironmentId,
          launch: { ...best.candidate.launch, message: waits.length ? message + "\n> 后续建线前须复核：" + waits.join("；") : message },
        };
        handoffPlan.push({ handoff: resolved, target: best.target, slot: best.hit.slot });
      } else {
        handoffPlan.push({ handoff: h, target: targetLabel, blocked: `候选均不可建线：${reasons.join("；")}` });
      }
      continue;
    }
    const hit = slotFor(capacity, slots, h.targetEnvironmentId, h.canonicalKey);
    const target = hit ? `${hit.slot.alias}/${hit.slot.pool}` : h.targetEnvironmentId;
    const blocked = gate(h, h);
    if (h.needsUser) {
      handoffPlan.push({ handoff: h, target, blocked: `等你授权：${h.needsUser}` });
      continue;
    }
    if (blocked) {
      handoffPlan.push({ handoff: h, target, blocked });
      continue;
    }
    if (!hit) {
      handoffPlan.push({ handoff: h, target, blocked: "目标环境不可达或没有该仓库项目" });
      continue;
    }
    if (h.launch && hit.slot.free - hit.slot.used > 0) {
      if (h.launch.projectId !== hit.projectId) {
        handoffPlan.push({ handoff: h, target, blocked: `交接 launch.projectId（${h.launch.projectId}）与目标仓库项目（${hit.projectId}）不一致` });
        continue;
      }
      hit.slot.used++;
      handoffPlan.push({ handoff: h, target, slot: hit.slot });
    } else handoffPlan.push({ handoff: h, target, blocked: h.launch ? `${hit.slot.alias}/${hit.slot.pool} 没有空位` : h.blocker || "未写 launch：研判确认可执行后补" });
  }
  // 已派出与「已认领待对账（pending）」的条目均不再次出队，避免响应丢失留下的认领在下一轮被误判已消费删库。
  const active = new Set([...summary.active.map((e) => e.id), ...summary.pending.map((e) => e.id)]);
  const queues = config.repos.map((r) => {
    const allowed = r.devices?.length ? new Set(r.devices) : null;
    return { repo: r.repo, allowed, entries: stockOf(pool.repos?.[r.repo] ?? [], { now, maxAgeHours: config.stock?.maxAgeHours }).filter((e) => !active.has(e.id)) };
  });
  // 台账按追加顺序记录派活。保留已收尾的历史，未派过的仓库按配置顺序先行。
  const lastLaunch = new Map();
  ledger.forEach((e, i) => {
    if (e.event === "launched") lastLaunch.set(e.repo, i);
  });
  queues.sort((a, b) => (lastLaunch.get(a.repo) ?? -1) - (lastLaunch.get(b.repo) ?? -1));
  // 优先项只重排已准入的库存，仍经过下游容量、来源复核和认领。
  if (!Array.isArray(order)) throw new Error("优先清单须为数组");
  const first = [];
  for (const item of order) {
    if (![item?.repo, item?.id, item?.reason].every(x => typeof x === "string" && x.trim())) {
      throw new Error("优先项须含 repo、id、reason");
    }
    const q = queues.find(q => lower(q.repo) === lower(item.repo));
    const i = q?.entries.findIndex(e => e.id === item.id) ?? -1;
    if (i >= 0) first.push({ ...q, entries: q.entries.splice(i, 1), reason: item.reason });
  }
  queues.unshift(...first);
  const picks = [];
  const dropped = [];
  const recheck = [];
  // 每一档用尽适配空位再进入下一档，临时调序和公平轮询仅在同档生效。
  const tiers = new Set(queues.flatMap(q => q.entries.map(dispatchTier)));
  for (const tier of [...tiers].sort((a, b) => a - b)) {
    for (let progress = true; budget > 0 && progress;) {
      progress = false;
      for (const q of queues) {
        if (budget <= 0) break;
        let e;
        while (!e) {
          const i = q.entries.findIndex((x) => dispatchTier(x) === tier && x.devices.some((alias) => fits(alias, q)));
          if (i < 0) break;
          const [x] = q.entries.splice(i, 1);
          const v = check(x, q.repo);
          if (v.ok) e = x;
          else (v.drop ? dropped : recheck).push({ repo: q.repo, id: x.id, ref: x.ref, reason: v.drop ?? v.recheck ?? v.error });
        }
        if (!e) continue;
        const choices = e.devices.filter(a => fits(a, q));
        const alias = choices.length === 1 ? choices[0] : leastContested(choices, q);
        const hit = slotFor(capacity, slots, environments[alias].environmentId, q.repo);
        hit.slot.used++;
        budget--;
        progress = true;
        picks.push({ ...(q.reason ? { priorityReason: q.reason } : {}), repo: q.repo, entry: e, alias, environmentId: hit.slot.environmentId, projectId: hit.projectId, slot: hit.slot });
      }
    }
  }
  for (const slot of slots.values()) {
    const aliases = Object.keys(environments).filter((alias) => environments[alias]?.environmentId === slot.environmentId);
    slot.enabled = queues.some((q) => aliases.some((alias) => slotForAlias(alias, q) === slot));
    slot.budgetBlocked = budget === 0 && queues.some((q) => q.entries.some((e) => e.devices.some((alias) => slotForAlias(alias, q) === slot)));
  }
  function slotForAlias(alias, q) {
    if (q.allowed && !q.allowed.has(alias)) return null;
    const id = environments[alias]?.environmentId;
    return id ? slotFor(capacity, slots, id, q.repo)?.slot : null;
  }
  function leastContested(choices, q) {
    const demand = new Map();
    for (const other of queues) {
      for (const entry of other.entries) {
        const options = new Set(entry.devices.filter(a => fits(a, other)).map(a => slotForAlias(a, other)));
        if (options.size !== 1) continue;
        const [slot] = options;
        if (!demand.has(slot)) demand.set(slot, []);
        demand.get(slot).push(dispatchTier(entry));
      }
    }
    // 每个池按优先档次预留独占需求。占用一席只会挤掉最后一个可排入的任务。
    const displacedTier = alias => {
      const slot = slotForAlias(alias, q);
      const exclusive = demand.get(slot) ?? [];
      return exclusive.sort((a, b) => a - b)[slot.free - slot.used - 1] ?? Infinity;
    };
    return choices.reduce((best, alias) => displacedTier(alias) > displacedTier(best) ? alias : best);
  }
  function fits(alias, q) {
    const slot = slotForAlias(alias, q);
    return !!slot && slot.free - slot.used > 0;
  }
  return { budget: Math.min(config.limits.perRun, dayLeft), handoffPlan, picks, dropped, recheck, slots: [...slots.values()] };
}

// 在任何认领、交接和建线之前核对预计余位。只拦本轮开局列出的待核项。
export function refillCheck({ round, plan, capacity, pool, config, environments, removals = [], ledger = [], now = Date.now() }) {
  const start = Date.parse(round.generatedAt);
  const duration = capacity.config?.schedule?.everyMinutes * 60000;
  if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0 ||
      !(Date.parse(capacity.generatedAt) >= start)) throw new Error("续查缺少有效轮次或容量早于开局，请刷新容量");
  const cutoff = start + duration - Math.min(300000, duration / 5);
  const slots = new Map(plan.slots.map(s => [`${s.environmentId}/${s.pool}`, s]));
  const remaining = [];
  const reviewed = [];
  const summary = ledgerSummary(ledger, { now });
  const claimed = [...summary.active, ...summary.pending];
  const budgetLeft = plan.budget - plan.picks.length;
  for (const old of round.checkpoints) {
    if (budgetLeft <= 0) break;
    const repo = config.repos.find(r => r.repo === old.repo);
    const current = pool.repos[old.repo]?.find(e => e.id === old.id);
    const matches = x => x.repo === old.repo && x.id === old.id;
    if (!repo || claimed.some(matches) || plan.dropped.some(matches) ||
        plan.picks.some(p => p.repo === old.repo && launchOf(p).ids.includes(old.id))) continue;
    const hasRoom = alias => {
      if (repo.devices?.length && !repo.devices.includes(alias)) return false;
      const slot = slotFor(capacity, slots, environments[alias]?.environmentId, old.repo)?.slot;
      return slot && slot.free > slot.used;
    };
    // 当前适配设备决定能否出队。若仅因收窄范围失去全部余位，仍要核实排除依据。
    const available = (current?.devices ?? old.devices).filter(hasRoom);
    const devices = available.length ? available : old.devices.filter(hasRoom);
    if (!devices.length) continue;
    const recheck = plan.recheck.find(matches);
    const receipt = current ?? removals.find(matches);
    const checked = Date.parse(receipt?.checkedAt);
    const previous = new Set(old.evidenceRefs.map(ref => ref.trim()));
    const evidence = (receipt?.evidenceRefs ?? []).filter(ref => typeof ref === "string" && ref.trim() && !previous.has(ref.trim()));
    const reason = recheck?.reason ?? (current?.state === "ready" && available.length ? "未入选出队计划，核库存时效和设备" :
      !receipt?.reason?.trim() ? "缺移除回执" :
      !(checked >= start && checked <= now && checked > Date.parse(old.checkedAt)) ? "缺本轮有效核验时间" :
      !evidence.length ? "缺新增证据" : null);
    if (!reason) {
      reviewed.push({ repo: old.repo, ref: old.ref, state: current?.state ?? "removed", reason: receipt.reason, evidence, nextCheck: current?.nextCheck ?? "已移出" });
      continue;
    }
    remaining.push({ repo: old.repo, id: old.id, ref: old.ref, devices, reason, nextCheck: current?.nextCheck ?? old.nextCheck });
  }
  const status = !remaining.length ? "complete" : now >= cutoff ? "cutoff" : "retry";
  return { generatedAt: round.generatedAt, at: new Date(now).toISOString(), cutoff: new Date(cutoff).toISOString(), status, reviewed, remaining };
}

export function idleOf(plan) {
  return plan.slots.filter((s) => s.free > s.used).map((s) => ({
    device: s.alias, pool: s.pool, free: s.free - s.used,
    reason: s.unlaunchedHandoff ? "交接建线失败，见交接结果" : !s.enabled ? "无启用的派活仓库"
      : s.unlaunched ? "有题目未建线，见派活结果" : s.budgetBlocked ? "派活预算用尽，仍有待复核题目" : "当前 ready 库存无适配题目",
  }));
}

// 弹出前复核：只看来源的准入事实，源码与设备由补货时的研判负责。
export function freshnessOf(entry, issue, repoCfg) {
  if (issue.state && issue.state !== "open") return { drop: `问题已 ${issue.state}` };
  if (issue.prs > 0 || issue.pullRequests?.length) return { drop: "问题已关联 PR" };
  if (repoCfg.statuses && issue.status && !repoCfg.statuses.includes(issue.status)) return { drop: `状态已变为 ${issue.status}` };
  if (labelPolicy(issue.labels).deferred) return { drop: "加了 bstack:defer" };
  if (!entry.issueUpdatedAt || Date.parse(entry.issueUpdatedAt) !== Date.parse(issue.updatedAt)) return { recheck: `来源在 ${issue.updatedAt} 有更新` };
  return { ok: true };
}

export const launchOf = (p) => ({
  repo: p.repo,
  ids: [p.entry.id, ...(p.entry.mergeIds ?? [])],
  environmentId: p.environmentId,
  projectId: p.projectId,
  title: p.entry.threadTitle ?? `${p.entry.ref} ${p.entry.title}`.slice(0, 30),
  reason: `${p.entry.reason}\n范围：${p.entry.scope}`,
});

// 已建线、已有线程在做或已被别人认领的题目不再留在题库。
export const consumed = (r) => !!(r.threadId || r.duplicate || /主问题认领失败/.test(r.error ?? ""));

const threadLink = (environmentId, threadId) => `t3-thread://v2/${environmentId}/${threadId}`;

const ORCHESTRATOR = "/t3-orchestrator";
const ORCHESTRATOR_REMINDER = "请先加载并按 `t3-orchestrator` 技能执行；小任务直接做。";

function handoffMessage({ launch: { message, verificationOnly }, sourceEnvironmentId, sourceThreadId }) {
  if (verificationOnly === true) {
    return `${message.trimEnd()}\n\n纯验收：只验证，不改仓库文件、不提交、不开 PR。无论通过、失败或受阻，都用 t3_thread_send 向原线程（environmentId=${sourceEnvironmentId}，threadId=${sourceThreadId}）回传版本、结果、证据与未测项，确认发送成功后回报回执。`;
  }
  const lineEnd = /\r\n|\n|\r/.exec(message);
  const firstLine = lineEnd ? message.slice(0, lineEnd.index) : message;
  const newline = lineEnd?.[0] ?? "\n";
  const command = /^[ \t]*(\/[\w-]+(?::[\w-]+)?)(?=[ \t]|$)/.exec(firstLine)?.[1];
  if (command === ORCHESTRATOR || command === "/skill:t3-orchestrator") return message;
  if (!command) return `${ORCHESTRATOR}${newline}${newline}${message}`;
  // 其他斜杠命令仍是首行；补的是正文提醒，不是第二条命令。
  const rest = message.slice(firstLine.length);
  const reminder = `${newline}${newline}${ORCHESTRATOR_REMINDER}`;
  return rest.startsWith(reminder) ? message : `${firstLine}${reminder}${newline}${rest}`;
}

export async function launchHandoff(h, modelSelection, config, callTool = call) {
  const repoCfg = config.repos.find((r) => r.repo === lower(h.canonicalKey));
  const r = await callTool("t3_thread_launch", {
    environmentId: h.targetEnvironmentId,
    projectId: h.launch.projectId,
    title: h.launch.title,
    modelSelection,
    runtimeMode: config.runtimeMode,
    workspaceStrategy: { type: "worktree", baseRef: repoCfg?.baseRef ?? "main", startFromOrigin: true },
    message: handoffMessage(h),
    clientRequestId: `t3-patrol-handoff-${h.sourceThreadId}`,
  });
  return { threadId: r.threadId, link: r.link };
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  try {
    const file = opt("capacity");
    if (!file) {
      console.error("用法：node dispatch-queue.mjs --capacity <快照> [--order <优先清单>] [--patrol --dir <本轮目录> | --user] [--dry-run]");
      process.exit(2);
    }
    const { config, errors } = loadConfig();
    if (errors.length) throw new Error(errors.join("；"));
    const user = args.includes("--user");
    const patrol = args.includes("--patrol");
    if (patrol && user) throw new Error("--patrol 与 --user 互斥");
    if (args.includes("--model-tier")) throw new Error("--model-tier 已移除：巡检出队请用 --patrol");
    const dir = opt("dir");
    const round = patrol ? readRound(dir) : null;
    if (round?.error || round?.disabled) throw new Error(round.error || round.disabled);
    const gate = user ? null : config.mode === "off" ? "mode 为 off" : !config.repos.length ? "repos 为空" : existsSync(join(configDir(), "PAUSE")) ? "PAUSE 存在" : null;
    if (gate) {
      console.log(JSON.stringify({ skipped: gate, ...(round ? { refillCheck: { generatedAt: round.generatedAt, at: new Date().toISOString() } } : {}) }));
      process.exit(0);
    }
    const dryRun = args.includes("--dry-run") || (!user && config.mode === "dry-run");
    const modelSelection = patrol ? PATROL_MODEL : config.model;
    const capacity = JSON.parse(readFileSync(file, "utf8"));
    const environments = loadEnvironments().environments;
    const state = loadState();
    const showCache = new Map();
    const check = (entry, repo) => {
      try {
        const issue = run("show", { repo, id: entry.id });
        showCache.set(`${repo}#${entry.id}`, issue);
        return freshnessOf(entry, issue, config.repos.find((r) => r.repo === repo));
      } catch (e) { return { error: `来源复核失败：${e.message}` }; }
    };
    if (args.includes("--order") && (!opt("order") || opt("order").startsWith("--"))) throw new Error("--order 缺少文件路径");
    const order = args.includes("--order") ? JSON.parse(readFileSync(opt("order"), "utf8").replace(/^\uFEFF/, "")) : [];
    const pool = readPool().state;
    const ledger = readLedger();
    const plan = queuePlan({ capacity, config, order, environments, pool, ledger, handoffs: state.pendingHandoffs, managedThreads: state.managedThreads, check });
    const out = { budget: plan.budget, dryRun, modelSelection, handoffs: [], launched: [], dropped: plan.dropped, recheck: plan.recheck };
    if (round) {
      const file = join(dir, "refill-removals.json");
      const removals = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
      out.refillCheck = refillCheck({ round, plan, capacity, pool, config, environments, removals, ledger });
      if (out.refillCheck.status === "retry") {
        writeFileSync(join(dir, "refill-retry.json"), JSON.stringify({ generatedAt: round.generatedAt, at: Date.now() }));
        writeFileSync(1, JSON.stringify({ refillCheck: out.refillCheck, action: "尚未出队。按 remaining 补查并写回题库，刷新容量后重试。" }, null, 1) + "\n");
        process.exit(3);
      }
    }
    for (const x of plan.handoffPlan) out.handoffs.push({ source: x.handoff.sourceLink, target: x.target, ...(x.blocked ? { blocked: x.blocked } : {}) });
    const launches = plan.picks;
    if (order.length) out.prioritized = launches.filter(p => p.priorityReason).map(p => ({
      repo: p.repo, id: p.entry.id, reason: p.priorityReason,
    }));
    if (dryRun) {
      out.launched = launches.map((p) => ({ ...launchOf(p), device: p.alias, planned: true }));
    } else {
      if (!hasSession()) throw new Error(NO_SESSION);
      await connect("t3-dispatch-queue");
      let dirty = false;
      for (const x of plan.handoffPlan.filter((y) => y.slot)) {
        const row = out.handoffs.find((r) => r.source === x.handoff.sourceLink);
        try {
          const r = await launchHandoff(x.handoff, modelSelection, config);
          putHandoff(state, { ...x.handoff, launchedThreadLink: threadLink(x.handoff.targetEnvironmentId, r.threadId) });
          dirty = true;
          Object.assign(row, r);
        } catch (e) {
          row.error = `交接建线失败：${e.message}`;
          x.slot.used--;
          x.slot.unlaunchedHandoff = true;
        }
      }
      if (dirty) saveState(state);
      const dir = mkdtempSync(join(tmpdir(), "t3-dispatch-"));
      try {
        const cfg = launchConfigFor({ modelSelection }, config);
        for (const p of launches) {
          const result = await launchOne(launchOf(p), cfg, dir, { capacity, prefetchedIssue: showCache.get(`${p.repo}#${p.entry.id}`) ?? null });
          out.launched.push({ device: p.alias, ref: p.entry.ref, ...result });
          if (!result.threadId) {
            p.slot.used--;
            p.slot.unlaunched = true;
          }
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
      const byRepo = new Map();
      for (const [i, r] of out.launched.entries()) if (consumed(r)) byRepo.set(launches[i].repo, [...(byRepo.get(launches[i].repo) ?? []), ...r.ids]);
      for (const d of out.dropped) byRepo.set(d.repo, [...(byRepo.get(d.repo) ?? []), d.id]);
      for (const [repo, ids] of byRepo) removeIds({ repo, ids });
      for (const r of out.recheck.filter((x) => !/复核失败/.test(x.reason))) {
        const { revision, state: poolState } = readPool();
        const e = (poolState.repos[r.repo] ?? []).find((x) => x.id === r.id);
        if (e) applyPatch({ repo: r.repo, patch: { revision, remove: [], upsert: [{ ...e, state: "pending", deferredBy: "evidence", nextCheck: `${r.reason}，重读正文与共识后重判准入` }] } });
      }
    }
    out.idle = idleOf(plan);
    console.log(JSON.stringify(out, null, 1));
    process.exitCode = out.launched.some((r) => r.error) || out.handoffs.some((h) => h.error) ? 1 : 0;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
