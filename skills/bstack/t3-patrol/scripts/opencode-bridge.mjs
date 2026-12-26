// 当前命令独占的反向通道。只有本进程能生产请求，Code Mode 只能领取和回填。
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

const reads = new Set(["t3_environment_links", "t3_project_list", "t3_thread_list", "t3_thread_read",
  "t3_thread_search", "list_thread_pull_requests", "device_list", "orchestrator_capabilities", "task_status"]);
const writes = new Set(["t3_thread_send", "t3_thread_interrupt", "t3_thread_launch", "t3_thread_organize",
  "t3_thread_update", "watch_pull_request"]);

export function allowed(name, args, mode) {
  return reads.has(name) || (name === "t3_queue" && ["list", "read"].includes(args?.action)) ||
    (name === "t3_pending_request" && args?.action === "list") || (mode === "write" && writes.has(name));
}

export async function openBridge(mode, ttl = 600000) {
  if (!["read", "write"].includes(mode)) throw new Error("桥接模式须为 read 或 write");
  const key = randomBytes(32).toString("hex");
  const pending = new Map();
  let wake, closed = false, finishing = false;
  const server = createServer(async (req, res) => {
    const reply = (status, value) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(value));
    };
    if (req.method !== "POST" || req.headers.authorization !== "Bearer " + key ||
        req.headers.origin || req.headers.host !== server.address()?.address + ":" + server.address()?.port)
      return reply(403, false);
    try {
      if (req.url === "/next") {
        if (wake) return reply(409, false);
        req.socket.unref();
        const ready = () => [...pending.values()].filter(x => !x.sent).slice(0, 6);
        if (!ready().length && !closed && !finishing) await new Promise(resolve => {
          const timer = setTimeout(() => wake?.(), 5000).unref();
          wake = () => { clearTimeout(timer); wake = null; resolve(); };
        });
        if (res.destroyed) return;
        const jobs = ready();
        for (const job of jobs) job.sent = true;
        reply(200, { done: closed || finishing, jobs: jobs.map(x => x.job) });
        if (finishing) close();
        return;
      }
      if (req.url !== "/result") return reply(404, false);
      let size = 0;
      const chunks = [];
      for await (const chunk of req) {
        if ((size += chunk.length) > 32 * 1024 * 1024) return reply(413, false);
        chunks.push(chunk);
      }
      const { id, value, error } = JSON.parse(Buffer.concat(chunks).toString());
      const item = pending.get(id);
      if (!item?.sent || (value === undefined && !error)) return reply(409, false);
      reply(200, true);
      item.finish(error ? new Error(String(error)) : null, value);
    } catch { if (!res.headersSent) reply(400, false); }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const url = "http://127.0.0.1:" + server.address().port;
  // 最后一次回填和下一次领取之间，给客户端短暂窗口取得结束标记。
  let grace;
  function finishSession() {
    if (closed) return;
    finishing = true;
    grace = setTimeout(close, 1500);
    wake?.();
  }
  function close() {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    clearTimeout(grace);
    wake?.();
    for (const item of pending.values()) item.finish(new Error("桥接已关闭"));
    server.close();
  }
  const expiry = setTimeout(close, ttl).unref();
  function call(name, args, { timeoutMs } = {}) {
    if (closed || !allowed(name, args, mode)) return Promise.reject(new Error("桥接拒绝 " + name));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("桥接超时 " + name)), timeoutMs > 0 ? timeoutMs : 120000);
      function finish(err, value) {
        clearTimeout(timer);
        const sent = pending.get(id)?.sent;
        pending.delete(id);
        if (err) { err.transportUnknown = Boolean(sent); reject(err); }
        else resolve(value);
      }
      pending.set(id, { job: { id, name, args }, finish, sent: false });
      wake?.();
    });
  }
  return { url, key, call, close, finishSession };
}
