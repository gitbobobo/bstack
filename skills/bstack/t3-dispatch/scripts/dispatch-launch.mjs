#!/usr/bin/env node
// 派出：按计划文件逐条认领、渲染提示词、建工作树线程、记账、回读，失败归还。dispatch-queue 出队后复用 launchOne；
// 用户当面点名问题时直接写计划文件调用。
//
// 用法：node dispatch-launch.mjs --plan <计划 JSON> [--capacity <建线前复核的 capacity-only 快照>] [--dry-run]
// 计划 JSON（UTF-8 文件，推荐理由写在里面，不进命令行）：
//   { "launches": [ { "repo": "<repos[].repo>", "ids": ["<问题 ID>", …], "environmentId": "…", "projectId": "…",
//                     "title": "INT-1234 主题", "reason": "推荐理由" } ], "modelSelection": { "instanceId": "…", "model": "…", "options": {} } }
// modelSelection 可省略；额度换档时按技能规则填本轮模型，仅覆盖本次派出，不写配置。
//   ids 第一个是主问题（提示词按它渲染），其余是合并进同一线程的重复问题，一并认领、记账。
// 逐条执行，一条做完再做下一条：
//   0. 按实时项目清单校验目标环境/projectId 的 canonicalKey，再查重：按主问题编号在各可达环境该仓库的项目里 t3_thread_search，标题或任务书命中未结线程就跳过整条
//      （题库研判到派出之间可能已有人接手）；
//   1. 认领 ids（主问题认领失败就跳过整条；附带问题失败只记下）；
//   2. 推荐理由写临时文件，按主问题渲染提示词；
//   3. t3_thread_launch：模型取计划 modelSelection（缺省取配置），runtimeMode 取配置，workspaceStrategy 为 worktree（repos[].baseRef，startFromOrigin），
//      clientRequestId = t3-dispatch-<主问题 ID>-<认领时间>，重试不会建出第二个线程；
//   4. 每个 id 记账（record）；
//   5. 回读：每 10 秒读一次，最多 90 秒，直到 run 进入 starting/running 且有 worktreePath。
// 建线程报错、或线程/run 已失败时归还本条认领的全部问题。90 秒后仍在 preparing/queued 不算失败（大仓库建工作树就要这么久）：
// 认领与台账保留，输出 pending，下一轮巡检按候选核对；归还会把已经开工的问题状态改回去。
// --capacity 先按快照的实际空位（同设备同池合计）校验整份计划，超额就整份不执行。
// --dry-run 只校验计划格式（仓库在配置里、字段齐全）与 --capacity 名额，不认领不建线程。
// 输出 [{ title, ids, claimed, link, threadId, status, worktreePath, pending, duplicate, error, released }]；有失败时退出码 1。

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./dispatch-config.mjs";
import { run } from "./issue-source.mjs";
import { findOpenThread } from "./dispatch-duplicates.mjs";
import { call, connect, hasSession, NO_SESSION } from "../../t3-patrol/scripts/t3-mcp.mjs";

export function validatePlan(plan, config) {
  const errors = [];
  if (!Array.isArray(plan?.launches) || !plan.launches.length) errors.push("计划里没有 launches");
  if (plan?.modelSelection !== undefined) {
    const m = plan.modelSelection;
    if (!m || typeof m !== "object" || Array.isArray(m)
      || ![m.instanceId, m.model].every((x) => typeof x === "string" && x.trim())
      || (m.options !== undefined && (!m.options || typeof m.options !== "object" || Array.isArray(m.options)))
      || Object.keys(m).some((k) => !["instanceId", "model", "options"].includes(k))) {
      errors.push("modelSelection：须带非空字符串 instanceId 与 model，options 为对象；仅支持这三个键");
    }
  }
  for (const [i, l] of (plan?.launches ?? []).entries()) {
    const at = `launches[${i}]`;
    if (!config.repos.some((r) => r.repo === String(l.repo ?? "").toLowerCase())) errors.push(`${at}.repo：${l.repo} 不在 t3-dispatch.json 的 repos 里`);
    if (!Array.isArray(l.ids) || !l.ids.length || !l.ids.every((x) => typeof x === "string" && x)) errors.push(`${at}.ids：须为非空的问题 ID 数组`);
    for (const k of ["environmentId", "projectId", "title", "reason"]) if (typeof l[k] !== "string" || !l[k].trim()) errors.push(`${at}.${k}：缺失`);
  }
  return errors;
}

// 同设备同池的仓库共享 freeByRepo 给出的池余位。
export function capacityErrors(plan, capacity) {
  const errors = [];
  const used = new Map();
  for (const [i, l] of (plan?.launches ?? []).entries()) {
    const e = (capacity?.environments ?? []).find((x) => x.environmentId === l.environmentId);
    const key = (e?.projects ?? []).find((p) => p.id === l.projectId)?.canonicalKey;
    if (!e || e.error || !key) {
      errors.push(`launches[${i}]：复核快照里找不到 ${l.environmentId}/${l.projectId}`);
      continue;
    }
    const pool = `${l.environmentId}/${e.capacity?.poolByRepo?.[key] ?? "?"}`;
    const free = e.capacity?.freeByRepo?.[key] ?? 0;
    const n = (used.get(pool) ?? 0) + 1;
    used.set(pool, n);
    if (n > free) errors.push(`launches[${i}]（${l.title}）：${pool} 实际空位 ${free}，计划占到第 ${n} 个`);
  }
  return errors;
}

export const launchConfigFor = (plan, config) => ({ ...config, model: plan.modelSelection ?? config.model });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const FAILED = new Set(["failed", "interrupted", "cancelled"]);
const READY = new Set(["starting", "running", "completed"]);

// 各可达环境里该仓库的项目，按仓库缓存；跨环境并发拉取。
const scopeCache = new Map();
async function scopesOf(repo, { capacity = null } = {}) {
  // 仅当快照里全部可达环境均无 error/projectsError 且带完整 projects 时才复用，避免漏查故障环境导致重复派活。
  if (
    capacity?.environments?.length
    && capacity.environments.every((e) => !e.error && !e.capacity?.projectsError && Array.isArray(e.projects))
  ) {
    const fromCap = [];
    for (const e of capacity.environments) {
      for (const p of e.projects) {
        if (p.canonicalKey?.toLowerCase() === repo) fromCap.push({ environmentId: e.environmentId, projectId: p.id });
      }
    }
    if (fromCap.length) return fromCap;
  }
  if (scopeCache.has(repo)) return scopeCache.get(repo);
  const links = await call("t3_environment_links", {});
  const envs = [null, ...(links.links ?? []).filter((x) => x.status === "reachable").map((x) => x.environmentId)];
  const perEnv = await Promise.all(envs.map(async (environmentId) => {
    const found = [];
    const seen = new Set();
    let cursor = 0;
    for (;;) {
      if (seen.has(cursor)) throw new Error(`项目清单分页游标重复：${environmentId ?? links.environmentId}/${cursor}，未缓存目录`);
      seen.add(cursor);
      const r = await call("t3_project_list", { limit: 100, cursor, ...(environmentId ? { environmentId } : {}) }).catch((e) => {
        throw new Error(`项目清单读取失败：${environmentId ?? links.environmentId}，${e.message}；未缓存目录`);
      });
      for (const p of r.projects ?? []) if (p.repositoryIdentity?.canonicalKey?.toLowerCase() === repo) found.push({ environmentId: environmentId ?? links.environmentId, projectId: p.id });
      if (r.nextCursor == null) break;
      cursor = r.nextCursor;
    }
    return found;
  }));
  const scopes = perEnv.flat();
  scopeCache.set(repo, scopes);
  return scopes;
}

// 只认标题或任务书命中：代理在别的线程里顺口提到这个编号不算在做它。
export async function openThreadFor(ref, repo, opts = {}) {
  return findOpenThread(ref, await scopesOf(repo, opts), call);
}

const CUSTOM_READBACK_STEP = process.env.T3_DISPATCH_READBACK_STEP_MS !== undefined ? Number(process.env.T3_DISPATCH_READBACK_STEP_MS) : null;
const READBACK_BACKOFF = [1500, 2500, 4000, 5000];
const READBACK_MAX_MS = Number(process.env.T3_DISPATCH_READBACK_MAX_MS ?? 90000);

export async function launchOne(l, config, dir, { capacity = null, prefetchedIssue = null } = {}) {
  const repoCfg = config.repos.find((r) => r.repo === l.repo.toLowerCase());
  const out = { title: l.title, ids: l.ids, claimed: [], environmentId: l.environmentId };
  const releaseAll = () => {
    out.released = [];
    for (const id of out.claimed) {
      try {
        out.released.push(run("release", { repo: l.repo, id }));
      } catch (e) {
        out.released.push({ id, error: String(e.message ?? e) });
      }
    }
  };
  let issue = prefetchedIssue;
  try {
    const scopes = await scopesOf(l.repo.toLowerCase(), { capacity });
    if (!scopes.some((s) => s.environmentId === l.environmentId && s.projectId === l.projectId)) {
      return { ...out, error: `目标项目身份未确认：${l.environmentId}/${l.projectId} 不属于仓库 ${l.repo}，或项目清单不可达；未认领、未建线` };
    }
    issue ??= run("show", { repo: l.repo, id: l.ids[0] });
    const ref = issue.ref;
    const dup = ref && (await findOpenThread(ref, scopes, call));
    if (dup) return { ...out, duplicate: { title: dup.title, link: dup.link, threadId: dup.threadId, environmentId: dup.environmentId }, error: `${ref} 回读确认未结线程「${dup.title}」，认领前须按查重规则复核任务范围` };
  } catch (e) {
    return { ...out, error: `查重失败：${e.message}` };
  }
  let at;
  for (const [i, id] of l.ids.entries()) {
    try {
      const c = run("claim", { repo: l.repo, id });
      out.claimed.push(id);
      if (i === 0) at = c.at;
    } catch (e) {
      if (i === 0) return { ...out, error: `主问题认领失败：${e.message}` };
      (out.claimErrors ??= []).push({ id, error: String(e.message ?? e) });
    }
  }
  let threadId;
  const clientRequestId = `t3-dispatch-${l.ids[0]}-${at}`;
  try {
    const reasonFile = join(dir, `${l.ids[0]}.txt`);
    writeFileSync(reasonFile, l.reason, "utf8");
    const { message } = run("render", { repo: l.repo, id: l.ids[0], "reason-file": reasonFile, ...(issue ? { issue } : {}) });
    const r = await call("t3_thread_launch", {
      environmentId: l.environmentId,
      projectId: l.projectId,
      title: l.title,
      modelSelection: config.model,
      runtimeMode: config.runtimeMode,
      workspaceStrategy: { type: "worktree", baseRef: repoCfg.baseRef ?? "main", startFromOrigin: true },
      message,
      clientRequestId,
    });
    threadId = r.threadId;
    out.threadId = threadId;
    out.link = r.link;
  } catch (e) {
    if (e?.transportUnknown) {
      // 传输层响应丢失时服务端可能已创建线程：不释放认领、不自动重放，保留 clientRequestId 供按编号查重对账。
      out.error = `建线程响应丢失（结果未知，已保留认领，clientRequestId=${clientRequestId}）：${e.message}`;
      return out;
    }
    out.error = `建线程失败：${e.message}`;
    releaseAll();
    return out;
  }
  for (const id of out.claimed) run("record", { repo: l.repo, id, env: l.environmentId, thread: threadId });
  const deadline = Date.now() + READBACK_MAX_MS;
  for (let attempt = 0; ; attempt++) {
    const budget = Math.max(1000, Math.min(15000, deadline - Date.now()));
    const h = await call("t3_thread_read", { environmentId: l.environmentId, threadId, limit: 1, maxCharsPerItem: 1 }, { timeoutMs: budget }).catch(() => null);
    out.status = h?.recentRuns?.[0]?.status ?? h?.thread?.status ?? null;
    out.worktreePath = h?.thread?.worktreePath ?? null;
    if (out.worktreePath && READY.has(out.status)) return out;
    if (FAILED.has(out.status) || FAILED.has(h?.thread?.status)) {
      out.error = `线程已建但 run ${out.status}，交给巡检按「工作树准备失败」恢复`;
      releaseAll();
      return out;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const step = CUSTOM_READBACK_STEP ?? READBACK_BACKOFF[Math.min(attempt, READBACK_BACKOFF.length - 1)];
    await sleep(Math.min(step, remaining));
  }
  out.pending = `${READBACK_MAX_MS / 1000} 秒后仍是 ${out.status ?? "未知"}，工作树还在准备；认领与台账保留，下一轮巡检核对`;
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const i = args.indexOf("--plan");
  const file = i >= 0 ? args[i + 1] : null;
  const c = args.indexOf("--capacity");
  const capacityFile = c >= 0 ? args[c + 1] : null;
  if (!file || (c >= 0 && !capacityFile)) {
    console.error("用法：node dispatch-launch.mjs --plan <计划 JSON> [--capacity <capacity-only 快照>] [--dry-run]");
    process.exit(2);
  }
  try {
    const { config, errors: cfgErrors } = loadConfig();
    if (cfgErrors.length) throw new Error(cfgErrors.join("；"));
    const plan = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    const errors = validatePlan(plan, config);
    if (capacityFile) errors.push(...capacityErrors(plan, JSON.parse(readFileSync(capacityFile, "utf8"))));
    if (errors.length) throw new Error(errors.join("\n"));
    if (args.includes("--dry-run")) {
      console.log(JSON.stringify({ formatValid: true, projectBinding: "not-checked", launches: plan.launches.length }, null, 1));
      process.exit(0);
    }
    const launchConfig = launchConfigFor(plan, config);
    if (!hasSession()) throw new Error(NO_SESSION);
    await connect("t3-dispatch-launch");
    const dir = mkdtempSync(join(tmpdir(), "t3-dispatch-"));
    const results = [];
    try {
      for (const l of plan.launches) results.push(await launchOne(l, launchConfig, dir));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    console.log(JSON.stringify(results, null, 1));
    process.exitCode = results.some((r) => r.error) ? 1 : 0;
  } catch (e) {
    console.error(e.message);
    process.exitCode = e.message?.startsWith("用法") ? 2 : 1;
  }
}
