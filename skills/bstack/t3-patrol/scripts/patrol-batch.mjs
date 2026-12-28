#!/usr/bin/env node
// 巡检批量写操作：一条命令执行多条 T3 MCP 调用并回读，取代每轮现写的动作脚本。
//
// 用法：
//   node patrol-batch.mjs --watch <快照>      给快照里全部 needsWatchThreads 代挂监听（PR 已合并/关闭的跳过），再回读 watching
//   node patrol-batch.mjs --calls <文件>      按文件逐条执行 MCP 调用（发消息、改名、interrupt……；settle 走 patrol-round run）
// 两者可同时给。calls 文件（UTF-8 JSON，消息正文写在里面，不进命令行）：
//   [ { "label": "send #28", "tool": "t3_thread_send", "args": { "environmentId": "…", "threadId": "…", "mode": "auto", "message": "【巡检】…" } }, … ]
// 输出 { watch: [{ threadId, environmentId, url, result|skipped|error, watching }], calls: [{ label, tool, threadId, environmentId, ok, result|error }] }；
// result 只留判定字段（messageId、runId、threadId、status、title 等），有失败时退出码 1。
// 只负责执行与即时返回值；对应 run 是否启动由 patrol-round.mjs verify 回读。

import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { call, connect, hasSession, NO_SESSION, pool } from "./t3-mcp.mjs";

import { managedKeys, threadKey } from "./patrol-state.mjs";

const KEEP = ["messageId", "runId", "threadId", "link", "status", "title", "settled", "watching", "queuedRunId", "delivery", "url", "state"];
export function brief(v) {
  if (v == null || typeof v !== "object") return v;
  const out = Object.fromEntries(KEEP.filter((k) => v[k] !== undefined).map((k) => [k, v[k]]));
  if (v.thread && typeof v.thread === "object") Object.assign(out, brief(v.thread));
  return Object.keys(out).length ? out : JSON.stringify(v).slice(0, 300);
}

const WATCH_UNAVAILABLE = /Tool ['"]?watch_pull_request['"]? not found|unknown tool.*watch_pull_request|watch_pull_request.*not found/i;

export async function watchAll(snap, { callTool = call, managed = managedKeys() } = {}) {
  const tasks = [];
  for (const env of snap.environments ?? []) {
    for (const t of env.needsWatchThreads ?? []) {
      if (managed.has(threadKey(env.environmentId, t.id))) tasks.push({ env, t });
    }
  }
  let unavailableReason = null;
  const perThread = await pool(tasks, 4, async ({ env, t }) => {
    const scope = { environmentId: env.environmentId, threadId: t.id };
    const out = [];
    const before = await callTool("list_thread_pull_requests", scope).catch(() => null);
    for (const url of t.urls ?? []) {
      const pr = before?.pullRequests?.find((p) => p.url === url);
      if (pr && pr.state !== "open") {
        out.push({ ...scope, url, skipped: `PR 已 ${pr.state}` });
        continue;
      }
      if (unavailableReason) {
        out.push({ ...scope, url, needsMainThread: true, reason: unavailableReason });
        continue;
      }
      try {
        out.push({ ...scope, url, result: brief(await callTool("watch_pull_request", { ...scope, url })) });
      } catch (e) {
        const msg = String(e.message ?? e);
        if (WATCH_UNAVAILABLE.test(msg)) {
          unavailableReason = msg;
          out.push({ ...scope, url, needsMainThread: true, reason: msg });
        } else {
          out.push({ ...scope, url, error: msg });
        }
      }
    }
    if (out.some((x) => !x.skipped && !x.needsMainThread)) {
      const after = await callTool("list_thread_pull_requests", scope).catch(() => null);
      for (const w of out.filter((x) => !x.skipped && !x.needsMainThread)) w.watching = after?.pullRequests?.find((p) => p.url === w.url)?.watching ?? null;
    }
    return out;
  });
  return perThread.flat();
}

export const isSettle = (c) => c?.tool === "t3_thread_organize" && c.args?.action === "settle";

export async function runCalls(list, { allowSettle = false, roundValidated = false } = {}) {
  if (!Array.isArray(list)) throw new Error("calls 须是数组");
  const out = [];
  const managed = roundValidated ? null : managedKeys();
  for (const [i, c] of list.entries()) {
    const label = c?.label ?? `#${i}`;
    if (!c || typeof c.tool !== "string" || !c.args || typeof c.args !== "object" || Array.isArray(c.args)) {
      out.push({ label, ok: false, error: "缺 tool 或 args" });
      continue;
    }
    const scope = c.args.threadId ? { threadId: c.args.threadId, environmentId: c.args.environmentId } : {};
    if (isSettle(c) && !allowSettle) {
      out.push({ label, tool: c.tool, ...scope, ok: false, error: "settle 必须走 patrol-round run 的结案校验" });
      continue;
    }
    if (managed && !managed.has(threadKey(scope.environmentId, scope.threadId))) {
      out.push({ label, tool: c.tool, ...scope, ok: false, error: "无派出或交接台账，维护调用须走 patrol-round run" });
      continue;
    }
    try {
      out.push({ label, tool: c.tool, ...scope, ok: true, result: brief(await call(c.tool, c.args)) });
    } catch (e) {
      out.push({ label, tool: c.tool, ...scope, ok: false, error: String(e.message ?? e) });
    }
  }
  return out;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const opt = (n) => {
    const i = args.indexOf(`--${n}`);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const watchFile = opt("watch");
  const callsFile = opt("calls");
  if (!watchFile && !callsFile) {
    console.error("用法：node patrol-batch.mjs [--watch <快照>] [--calls <文件>]");
    process.exit(2);
  }
  if (!hasSession()) {
    console.error(NO_SESSION);
    process.exit(2);
  }
  try {
    await connect("t3-patrol-batch");
    const out = {};
    if (watchFile) out.watch = await watchAll(JSON.parse(readFileSync(watchFile, "utf8")));
    if (callsFile) out.calls = await runCalls(JSON.parse(readFileSync(callsFile, "utf8").replace(/^\uFEFF/, "")));
    console.log(JSON.stringify(out, null, 1));
    process.exitCode = (out.watch ?? []).some((w) => w.error) || (out.calls ?? []).some((c) => !c.ok) ? 1 : 0;
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
