#!/usr/bin/env node
// 巡检补读：给「有事」的线程与 PR 取判定所需的原文，一次命令批量取完，只输出判定字段。
// 取代每轮现写的 MCP 客户端与 PR 抓取脚本。
//
// 用法：
//   node patrol-evidence.mjs --thread <threadId>[@<environmentId>] ... [--items 30] [--chars 1500] [--after <position>] [--queue] [--devices]
//   node patrol-evidence.mjs --pr <owner/repo#N>[@<PR URL>] ...
//   node patrol-evidence.mjs --from <快照|取证|台账|batch结果|dispatch-launch结果.json> [--select all|hot|failed]
// 两种可以混用、各自重复。本机线程省略 @environmentId。
// 线程输出：thread（状态、工作树、分支、活跃 run、待答请求）、recentRuns（含 runId，用于发后回读对应 run）、
//   task（首条用户消息原文）、activity（尾部条目，略去 reasoning；--after 从指定 position 往后读，用于读某条消息之后的活动）。
// --queue 另给每条线程的排队项（全部分页、逐项全文）：queuedRunId、text，系统生成的 PR 状态通知标 prNotice（PR 号与 URL），
//   供故障恢复「队列恢复」逐条判定；取消仍由巡检用 t3_queue 逐项执行。
// --devices 另给每条线程的设备锁核查结果 deviceCheck（本机按精确 thread_id 走索引查库 <10ms，远端查尾部活动）：
//   仅在确认存在目标线程成功的 device_list open=[] 且后续无新 device_open 时 verified:true；否则标明原因，供按结案门槛请目标线程核实。
// PR 输出：快照里的判定字段，加 detail（PR 描述、最近一次 review 正文与行内意见、最近评论）。

import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./patrol-config.mjs";
import { commandTextOf } from "./patrol-triage.mjs";
import { call, connect, hasSession, NO_SESSION, pool } from "./t3-mcp.mjs";
import { configure as configurePr, prDetailOf } from "./pr-live.mjs";

const clip = (s, n) => {
  const t = String(s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…[截断，共 ${t.length} 字]` : t;
};

// 输入只携带定位与已观察状态；选择不等于授权，恢复前仍须重判。
export function threadInputs(data, select = "all") {
  if (!["all", "hot", "failed"].includes(select)) throw new Error("select 须为 all / hot / failed");
  let rows;
  if (Array.isArray(data)) {
    // dispatch-launch 的失败/重复项可能尚无线程，留在原结果里对账；只回读已建线项。
    rows = data.filter((t) => {
      if (t?.threadId) return true;
      if (t?.error || t?.duplicate) return false;
      throw new Error("派活结果条目缺有效 threadId，也没有 error/duplicate");
    });
  } else if (Array.isArray(data.environments)) {
    if (data.environments.some((e) => !Array.isArray(e.candidates) && ("hot" in e || "quiet" in e))) throw new Error("brief 摘要不含完整线程定位，请使用原始 patrol-snapshot.json");
    rows = data.environments.flatMap((e) => [
      ...(e.candidates ?? []).map((t) => ({ ...t, environmentId: e.environmentId })),
      ...(e.failedThreads ?? []).map((t) => ({ ...t, environmentId: e.environmentId })),
    ]);
  } else if (Array.isArray(data.threads)) {
    rows = data.threads.map((t) => ({ ...t, ...t.thread, id: t.threadId }));
  } else if (Array.isArray(data.active)) rows = data.active;
  else if (Array.isArray(data.calls) || Array.isArray(data.watch)) {
    rows = [...(data.watch ?? []), ...(data.calls ?? [])].filter((c) => c.threadId).map((c) => ({ ...c.result, threadId: c.threadId, environmentId: c.environmentId }));
  } else throw new Error("输入须为快照、取证、台账、batch 结果或 dispatch-launch 结果数组");
  const unique = new Map();
  for (const t of rows) {
    const id = t.threadId ?? t.id;
    if (typeof id !== "string" || !id || (t.environmentId != null && (typeof t.environmentId !== "string" || !t.environmentId))) throw new Error("输入条目缺有效 threadId/environmentId");
    if (select === "hot" && t.triage !== "hot") continue;
    if (select === "failed" && !t.error && !["failed", "interrupted", "cancelled"].includes(t.status)) continue;
    const key = JSON.stringify([t.environmentId ?? null, id]);
    unique.set(key, { ...t, id, threadId: id });
  }
  return [...unique.values()];
}

export function parseArgs(argv) {
  const out = { threads: [], prs: [], from: [], select: "all", items: 30, chars: 1500, after: null, queue: false, devices: false };
  for (let i = 0; i < argv.length; i++) {
    const [k, v] = [argv[i], argv[i + 1]];
    if (["--thread", "--pr", "--from", "--select", "--items", "--chars", "--after"].includes(k) && (!v || v.startsWith("--"))) throw new Error(`${k} 缺少值`);
    if (k === "--from") out.from.push(v), i++;
    else if (k === "--select") out.select = v, i++;
    else if (k === "--thread") out.threads.push(v), i++;
    else if (k === "--pr") out.prs.push(v), i++;
    else if (k === "--items") (out.items = Number(v)), i++;
    else if (k === "--chars") (out.chars = Number(v)), i++;
    else if (k === "--after") (out.after = Number(v)), i++;
    else if (k === "--queue") out.queue = true;
    else if (k === "--devices") out.devices = true;
    else throw new Error(`未知参数：${k}`);
  }
  for (const file of out.from) {
    for (const t of threadInputs(JSON.parse(readFileSync(file, "utf8")), out.select)) out.threads.push(`${t.id}${t.environmentId ? `@${t.environmentId}` : ""}`);
  }
  out.threads = [...new Set(out.threads)];
  if (!["all", "hot", "failed"].includes(out.select)) throw new Error("select 须为 all / hot / failed");
  if (![out.items, out.chars].every((n) => Number.isInteger(n) && n > 0) || (out.after != null && (!Number.isInteger(out.after) || out.after < 0))) throw new Error("items/chars 须为正整数，after 须为非负整数");
  return out;
}

// threadId 本身可能含冒号（mcp:launch:…），环境用 @ 分隔。
const splitAt = (s) => {
  const i = s.lastIndexOf("@");
  return i > 0 ? [s.slice(0, i), s.slice(i + 1)] : [s, null];
};

const PR_NOTICE = /^Update on pull request #(\d+) \((\S+?)\), which T3 Code is watching for you:/;

async function queueOf(threadId, scope) {
  const out = [];
  let cursor;
  for (let guard = 0; guard < 20; guard++) {
    const q = await call("t3_queue", { threadId, action: "list", limit: 100, ...(cursor != null ? { cursor } : {}), ...scope });
    for (const i of q.items ?? []) {
      const full = await call("t3_queue", { threadId, action: "read", queuedRunId: i.queuedRunId, ...scope }).catch(() => null);
      const text = full?.text ?? i.text ?? "";
      const m = text.match(PR_NOTICE);
      out.push({ queuedRunId: i.queuedRunId, ...(m ? { prNotice: { pr: Number(m[1]), url: m[2] } } : {}), truncated: Boolean(full?.truncated), text: clip(text, 800) });
    }
    if (q.nextCursor == null) break;
    cursor = q.nextCursor;
  }
  return out;
}

function parseDeviceListOpen(rawOutput) {
  let obj = rawOutput;
  if (typeof obj === "string") {
    try { obj = JSON.parse(obj); } catch { return { ok: false, open: null }; }
  }
  if (obj && typeof obj === "object") {
    if (Array.isArray(obj.open)) return { ok: true, open: obj.open };
    if (obj.structuredContent && Array.isArray(obj.structuredContent.open)) return { ok: true, open: obj.structuredContent.open };
    if (Array.isArray(obj.content)) {
      for (const c of obj.content) {
        if (typeof c?.text === "string") {
          const parsed = parseDeviceListOpen(c.text);
          if (parsed.ok) return parsed;
        }
      }
    }
  }
  return { ok: false, open: null };
}

// Code Mode 只接受单次全量查询的原样返回或固定投影。永不执行线程代码。
const listCall = String.raw`tools\s*\[\s*["']t3-code-[\w-]+["']\s*\]\s*\.device_list\s*\(\s*\{\s*\}\s*\)`;
const directList = new RegExp(String.raw`^\s*return[ \t]+(?:await\s+)?${listCall}\s*;?\s*$`);
const returnedList = new RegExp(String.raw`^\s*const\s+([a-zA-Z_$][\w$]*)\s*=\s*await\s+${listCall}\s*;\s*return[ \t]+\1\s*;?\s*$`);
const projectedList = new RegExp(String.raw`^\s*const\s+(\w+)\s*=\s*await\s+${listCall}\s*;\s*return[ \t]+\{\s*open\s*:\s*\1\.open\s*([\s\S]*?)\}\s*;?\s*$`);
function trustedList(code) {
  if (directList.test(code) || returnedList.test(code)) return true;
  const match = projectedList.exec(code);
  if (!match) return false;
  const [, name, rest] = match;
  const fields = rest.replace(/\s/g, "");
  return !fields || fields === "," || fields === ",hostStatuses:" + name + ".hostStatuses"
    || fields === ",failures:Object.entries(" + name + ".hostStatuses).filter(([,s])=>s.status==='failed'||s.incompletePlatforms?.length)";
}

export function deviceToolName(name) {
  return /(?:^t3-code\.|^|__)(device_(?:list|open|close))$/.exec(name)?.[1];
}

function deviceEvent(p, item = {}) {
  // 无标题的截断回执只从顶层首字段识别调用，结果仍须补全后解析。
  const prefixName = !p && item.textTruncated
    ? /^\s*\{\s*"toolName"\s*:\s*"([^"]+)"/.exec(item.text)?.[1]
    : undefined;
  const toolName = p?.toolName ?? p?.name ?? item.title ?? prefixName ?? "";
  const action = deviceToolName(toolName);
  if (action) return { toolName: action, input: p?.input, output: p?.output };
  if (!/(?:^|__)execute$/.test(toolName) && !(item.textTruncated && !p && /"toolName"\s*:\s*"execute"/.test(item.text))) return null;
  const code = p?.input?.code ?? (item.textTruncated ? item.text : "");
  if (typeof code !== "string") return null;
  // 混合调用优先记新开，不能用同段中的空清单抵消它。
  if (/\bdevice_open\b/.test(code)) return { toolName: "device_open" };
  if (/\bdevice_list\b/.test(code)) {
    if (!trustedList(code)) return { toolName: "device_list", untrusted: true };
    return { toolName: "device_list", input: {}, output: p.output };
  }
  if (/\bdevice_close\b/.test(code)) return { toolName: "device_close" };
  return null;
}

function activityDevice(item) {
  if (item.type !== "dynamic_tool") return null;
  let p;
  try { p = JSON.parse(item.text); } catch {}
  const event = deviceEvent(p, item);
  return event && { ...event, truncated: Boolean(item.textTruncated || !p) };
}

function summarizeDeviceEvents(events, { source, complete }) {
  let deviceOpenCount = 0;
  let deviceCloseCount = 0;
  let deviceListCount = 0;
  let lastList = null;
  let openAfterLastList = false;
  let pendingDeviceOp = false;
  let filteredListSeen = false;
  let scopeUnknownSeen = false;
  for (const ev of events) {
    const name = String(ev.toolName ?? "");
    const status = String(ev.status ?? "");
    const isList = name === "device_list";
    const isOpen = name === "device_open";
    const isClose = name === "device_close";
    if (!isList && !isOpen && !isClose) continue;
    if (["pending", "running", "waiting"].includes(status)) pendingDeviceOp = true;
    if (isOpen) {
      deviceOpenCount++;
      if (lastList) openAfterLastList = true;
    } else if (isClose) {
      deviceCloseCount++;
    } else if (isList) {
      deviceListCount++;
      if (ev.untrusted && !ev.truncated) { lastList = null; continue; }
      // 仅采信无截断、无 hostId 过滤、结果可完整结构化解析的 device_list：带 hostId 会漏掉其他宿主机上的锁。
      const inputKnown = ev.input !== undefined && ev.input !== null && typeof ev.input === "object" && !Array.isArray(ev.input);
      const hasHostFilter = inputKnown && ev.input.hostId != null && String(ev.input.hostId).trim() !== "";
      if (hasHostFilter) {
        filteredListSeen = true;
        continue;
      }
      if (!inputKnown || ev.truncated) {
        scopeUnknownSeen = true;
        continue;
      }
      if (status === "completed" || !status) {
        const parsed = parseDeviceListOpen(ev.output);
        if (parsed.ok) {
          scopeUnknownSeen = false;
          lastList = { ref: ev.ref, at: ev.at ?? null, parseOk: true, openCount: parsed.open.length };
          openAfterLastList = false;
        } else scopeUnknownSeen = true;
      }
    }
  }
  const needsReadback = !complete || pendingDeviceOp || scopeUnknownSeen;
  const verified = Boolean(!needsReadback && lastList?.parseOk && lastList.openCount === 0 && !openAfterLastList);
  let reason = null;
  if (!verified) {
    if (!complete) reason = "未读到当前尾部，先补读目标线程活动";
    else if (pendingDeviceOp) reason = "存在未完成的设备工具调用，需等结束并复核 device_list";
    else if (scopeUnknownSeen) reason = "device_list 参数或结果不完整，补读原工具回执，勿重发核验";
    else if (openAfterLastList) reason = "最近一次全量 device_list 后仍有新的 device_open，需请目标线程复核无参数 device_list 并关闭会话";
    else if (lastList && lastList.parseOk && lastList.openCount > 0) reason = `目标线程最近全量 device_list 仍有 ${lastList.openCount} 个未关会话，需发消息请其 device_close 后复核`;
    else if (filteredListSeen) reason = "仅见带 hostId 过滤的 device_list，未覆盖全部宿主机，需请目标线程执行无参数 device_list 核实";
    else reason = `未见目标线程完整且无过滤的 device_list open=[] 回读（device_open=${deviceOpenCount}），按结案门槛需请目标线程执行无参数 device_list 核实`;
  }
  return {
    source,
    verified,
    ...(needsReadback ? { needsReadback: true } : {}),
    deviceOpenCount,
    deviceCloseCount,
    deviceListCount,
    ...(lastList ? { lastDeviceList: lastList } : {}),
    ...(openAfterLastList ? { openAfterLastList: true } : {}),
    ...(verified ? { evidenceRef: `${source} ${lastList.ref} @${lastList.at ?? "?"} 全量 device_list open=[]，后续无新 device_open` } : { reason }),
  };
}

let sqliteModPromise = null;
async function loadSqlite() {
  if (!sqliteModPromise) sqliteModPromise = import("node:sqlite").catch(() => null);
  return sqliteModPromise;
}

// 本机线程按精确 thread_id 走 (thread_id, type, status) 索引查询（<10ms），杜绝 24GB 库上的 LIKE '%...%' 全表扫。
export async function deviceCheckLocal(threadId, { dbPath } = {}) {
  const file = dbPath ?? join(process.env.T3CODE_HOME || join(homedir(), ".t3"), "userdata", "statev2.sqlite");
  if (!existsSync(file)) return null;
  const mod = await loadSqlite();
  if (!mod?.DatabaseSync) return null;
  const db = new mod.DatabaseSync(file, { readOnly: true });
  try {
    const rows = db.prepare(
      `SELECT ordinal, status, updated_at, payload_json
       FROM orchestration_v2_projection_turn_items
       WHERE thread_id = ? AND type = 'dynamic_tool'
       ORDER BY ordinal ASC`,
    ).all(threadId);
    const events = [];
    for (const r of rows) {
      let p;
      try { p = JSON.parse(r.payload_json); } catch { continue; }
      const event = deviceEvent(p);
      if (event) events.push({ ...event, ref: `ordinal ${r.ordinal}`, at: r.updated_at?.slice(0, 19) ?? null, status: r.status });
    }
    return summarizeDeviceEvents(events, { source: "local-db", complete: true });
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export function deviceCheckFromActivity(items, { readToTail = true, threadId = null } = {}) {
  const events = [];
  for (const i of items ?? []) {
    if (i.type !== "dynamic_tool") continue;
    // 排除从父线程/上游继承的活动项，只采信目标线程自身的回读。
    if (threadId && i.sourceThreadId && i.sourceThreadId !== threadId) continue;
    const event = activityDevice(i);
    if (!event) continue;
    events.push({
      ...event, ref: `pos ${i.position ?? i.pos ?? "?"}`,
      at: i.updatedAt?.slice(0, 19) ?? i.at ?? null, status: i.status,
    });
  }
  return summarizeDeviceEvents(events, { source: "mcp-activity", complete: readToTail });
}

// 只补最新设备清单，避免放大整批命令输出。续页不完整或版本变化时保留截断标记。
async function completeList(item, scope, read) {
  let part = item;
  let text = item.text;
  for (let n = 0; n < 5 && part.textTruncated; n++) {
    const offset = part.nextTextOffset;
    if (!item.itemId || !Number.isInteger(offset) || offset !== text?.length) return item;
    const page = await read("t3_thread_read", { ...scope, view: "activity", itemId: item.itemId, textOffset: offset, maxCharsPerItem: 20000 }).catch(() => null);
    part = page?.items?.[0];
    if (part?.itemId !== item.itemId || part.updatedAt !== item.updatedAt || part.sourceThreadId !== item.sourceThreadId || !part.text) return item;
    text += part.text;
  }
  // T3 末页可省略截断标记，此时不能还有续读偏移。
  const complete = part.textTruncated === false || (part.textTruncated === undefined && part.nextTextOffset == null);
  if (!complete) return item;
  // 拼接失败时保留原始截断事件，避免回退采信更早的空清单。
  try { JSON.parse(text); } catch { return item; }
  return { ...item, text, textTruncated: false };
}

export async function deviceCheckOf(threadId, environmentId, { localEnvironmentId = null, tailItems = null, readToTail = true, dbPath, read = call } = {}) {
  const isLocal = !environmentId || (localEnvironmentId && environmentId === localEnvironmentId);
  if (isLocal) {
    const local = await deviceCheckLocal(threadId, { dbPath });
    if (local) return local;
  }
  const items = [...(tailItems ?? [])];
  const last = items.findLastIndex((i) => i.type === "dynamic_tool" && (!i.sourceThreadId || i.sourceThreadId === threadId) && activityDevice(i)?.toolName === "device_list");
  if (readToTail && items[last]?.textTruncated) {
    items[last] = await completeList(items[last], { threadId, environmentId }, read);
  }
  return deviceCheckFromActivity(items, { readToTail, threadId });
}

export async function threadEvidence(spec, { items = 30, chars = 1500, messageChars = null, after = null, queue = false, devices = false, localEnvironmentId = null, read = call } = {}) {
  const [threadId, environmentId] = splitAt(spec);
  const scope = environmentId ? { environmentId } : {};
  try {
    // 显式 afterPosition:-1 取首条用户消息（默认不传游标时 T3 从最新端倒序返回）。
    const head = await read("t3_thread_read", { threadId, afterPosition: -1, limit: 1, maxCharsPerItem: 6000, ...scope });
    const t = head.thread;
    // MCP 按响应体积裁页，不能从 itemCount 推算起点再赌十页够读到尾部。
    const rawActivity = [];
    const msgChars = messageChars ?? Math.max(chars, 4000);
    const activityChars = Math.max(devices ? 4000 : chars, msgChars);
    let cursor = after;
    let readToTail = false;
    for (let guard = 0; guard < 10; guard++) {
      const paging = cursor == null ? {} : after == null ? { beforePosition: cursor } : { afterPosition: cursor };
      const r = await read("t3_thread_read", { threadId, view: "activity", ...paging, limit: 50, maxCharsPerItem: activityChars, ...scope });
      if (after != null) {
        rawActivity.push(...r.items);
        if (!r.hasMore || r.nextPosition == null || r.nextPosition <= cursor) break;
        cursor = r.nextPosition;
        continue;
      }
      if (!guard) readToTail = !r.hasMore && (r.items.length > 0 || t.itemCount === 0);
      rawActivity.unshift(...r.items);
      const earlier = r.earlierPosition;
      if (rawActivity.length >= items * 2 || !earlier || (cursor != null && earlier >= cursor)) break;
      cursor = earlier;
    }
    const got = rawActivity.filter((i) => i.type !== "reasoning");
    const [queueItems, deviceCheck] = await Promise.all([
      queue ? queueOf(threadId, scope) : null,
      devices ? deviceCheckOf(threadId, environmentId, { localEnvironmentId, tailItems: rawActivity, readToTail, read }) : null,
    ]);
    return {
      threadId,
      environmentId,
      link: t.link,
      thread: {
        title: t.title,
        status: t.status,
        model: `${t.providerInstanceId}/${t.model}`,
        worktreePath: t.worktreePath,
        branch: t.branch,
        activeRunId: t.activeRunId,
        pendingRequestCount: t.pendingRequestCount,
        pullRequests: (t.pullRequests ?? []).map((p) => `${p.url ?? p.number}:${p.state}`),
        itemCount: t.itemCount,
      },
      recentRuns: (head.recentRuns ?? []).slice(0, 3).map((r) => ({ runId: r.runId, ordinal: r.ordinal, status: r.status, model: r.model, requestedAt: r.requestedAt, startedAt: r.startedAt, completedAt: r.completedAt })),
      task: clip(head.items.find((i) => i.type === "user_message")?.text, 6000),
      ...(queue ? { queue: queueItems } : {}),
      ...(devices ? { deviceCheck } : {}),
      activity: (after == null ? got.slice(-items) : got.slice(0, items)).map((i) => ({
        pos: i.position,
        at: i.updatedAt?.slice(0, 19),
        type: i.type,
        ...(devices && (!i.sourceThreadId || i.sourceThreadId === threadId) && activityDevice(i)?.toolName === "device_open" ? { deviceOpened: true } : {}),
        ...(i.title ? { title: i.title } : {}),
        ...(i.type === "user_message" ? { from: i.createdBy === "user" ? "用户" : "注入", messageId: i.messageId } : {}),
        text: i.type === "command_execution"
          ? commandTextOf(i, chars)
          : clip(i.text, i.type === "assistant_message" || i.type === "user_message" ? msgChars : chars),
      })),
    };
  } catch (e) {
    return { threadId, environmentId, error: String(e.message ?? e) };
  }
}

export async function prEvidence(spec, { chars = 1500 } = {}) {
  const [pr, url] = splitAt(spec);
  try {
    return { pr, ...(await prDetailOf(pr, url, { chars: Math.min(chars, 800) })) };
  } catch (e) {
    return { pr, error: String(e.message ?? e) };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.threads.length && !opts.prs.length && !opts.from.length) {
    console.error("用法：node patrol-evidence.mjs [--from <JSON> --select all|hot|failed] [--thread <threadId>[@<environmentId>]] [--pr <owner/repo#N>[@<PR URL>]] [--devices] ...");
    process.exit(2);
  }
  configurePr({ convergenceAudit: loadConfig().config.convergenceAudit });
  const out = { threads: [], prs: [] };
  if (opts.threads.length) {
    if (!hasSession()) {
      console.error(NO_SESSION);
      process.exit(2);
    }
    await connect("t3-patrol-evidence");
    const localEnvironmentId = opts.devices ? (await call("t3_environment_links", {}).catch(() => null))?.environmentId ?? null : null;
    out.threads = await pool(opts.threads, 4, (s) => threadEvidence(s, { ...opts, localEnvironmentId }));
  }
  out.prs = await pool(opts.prs, 3, (s) => prEvidence(s, opts));
  console.log(JSON.stringify(out, null, 1));
  if ([...out.threads, ...out.prs].some((r) => r.error)) process.exitCode = 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((e) => {
    console.error(e.stack ?? String(e));
    process.exitCode = 1;
  });
}
