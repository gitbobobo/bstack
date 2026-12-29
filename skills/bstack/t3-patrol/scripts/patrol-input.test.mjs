import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { deviceCheckFromActivity, deviceCheckLocal, deviceCheckOf, parseArgs, threadEvidence, threadInputs } from "./patrol-evidence.mjs";

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "patrol-input-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name, data) => { const file = join(dir, name); writeFileSync(file, JSON.stringify(data)); return file; };
}
const evidence = { threads: [{ threadId: "mcp:launch:t", environmentId: "e", thread: { status: "failed", title: "任务" }, task: "原任务" }] };

test("文件输入覆盖快照、取证、台账、batch，按环境去重并保留失败定位", () => {
  const rows = threadInputs({ environments: [{ environmentId: "e", candidates: [{ id: "a", triage: "hot" }, { id: "q", triage: "quiet" }], failedThreads: [{ id: "a", status: "failed" }] }] });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].status, "failed");
  assert.equal(threadInputs({ environments: [{ environmentId: "e", candidates: [{ id: "q", triage: "quiet" }] }] }, "hot").length, 0);
  assert.equal(threadInputs(evidence, "failed")[0].id, "mcp:launch:t");
  assert.equal(threadInputs({ active: [{ threadId: "a", environmentId: "e" }, { threadId: "a", environmentId: "other" }] }).length, 2);
  assert.equal(threadInputs({ calls: [{ threadId: "a", environmentId: "e", result: { status: "failed" } }] }, "failed")[0].environmentId, "e");
  const watch = [{ threadId: "watched", environmentId: "remote" }];
  assert.equal(threadInputs({ watch })[0].id, "watched");
  assert.deepEqual(threadInputs({ watch, calls: [{ ...watch[0], result: {} }, { threadId: "sent", environmentId: "e" }] }).map((t) => t.id), ["watched", "sent"]);
  assert.throws(() => threadInputs({ threads: [{}] }), /缺有效/);
  assert.throws(() => threadInputs({}), /输入须为/);
  assert.deepEqual(threadInputs([{ threadId: "launched", environmentId: "remote", status: "running" }, { title: "未建线", error: "认领失败" }]).map((t) => t.id), ["launched"]);
  assert.throws(() => threadInputs([{}]), /threadId/);
  assert.throws(() => threadInputs({ environments: [{ hot: [], quiet: [] }] }, "hot"), /brief/);
  assert.equal(threadInputs({ threads: [{ threadId: "unknown", error: "unreachable" }] }, "failed")[0].error, "unreachable");
});

test("CLI 参数合并文件与单条输入，空选集正常返回，拼错参数非零", (t) => {
  const put = fixture(t);
  const file = put("evidence.json", evidence);
  const opts = parseArgs(["--from", file, "--select", "failed", "--thread", "mcp:launch:t@e"]);
  assert.deepEqual(opts.threads, ["mcp:launch:t@e"]);
  for (const args of [["--from"], ["--select", "typo"], ["--items", "NaN"], ["--typo"]]) assert.throws(() => parseArgs(args));
  const empty = put("empty.json", { threads: [] });
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./patrol-evidence.mjs", import.meta.url)), "--from", empty], { env: { PATH: process.env.PATH }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), { threads: [], prs: [] });
});

test("批量调用逐条执行，坏条目单独失败，结果可直接作补读输入", async (t) => {
  const put = fixture(t);
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += chunk;
    const rpc = JSON.parse(body);
    let result = {};
    if (rpc.method === "tools/call") {
      const { name, arguments: a } = rpc.params;
      calls.push({ name, a });
      if (name === "t3_thread_read") result = a.threadId === "active"
        ? { thread: { status: "running", activeRunId: "active-run" } }
        : { thread: { status: "failed" }, recentRuns: [{ runId: "unrelated", status: "completed" }] };
      if (name === "t3_thread_send") result = { runId: "sent-run", status: "queued" };
      const failure = (a.threadId === "bad-refresh" && name === "t3_thread_read") || (a.threadId === "bad-configure" && name === "t3_thread_configure") || (a.threadId === "bad-send" && name === "t3_thread_send");
      result = failure ? { isError: true, content: [{ text: "模拟工具失败" }] } : { structuredContent: result };
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const batchFile = put("calls.json", [{ label: "先成功发送", tool: "t3_thread_send", args: { environmentId: "e", threadId: "active" } }, { tool: "t3_thread_read", args: null }, null]);
  const config = mkdtempSync(join(tmpdir(), "batch-config-"));
  t.after(() => rmSync(config, { recursive: true, force: true }));
  mkdirSync(join(config, "state"));
  writeFileSync(join(config, "state", "t3-dispatch.jsonl"), JSON.stringify({ event: "launched", environmentId: "e", threadId: "active" }));
  const batch = spawn(process.execPath, [fileURLToPath(new URL("./patrol-batch.mjs", import.meta.url)), "--calls", batchFile], { env: { PATH: process.env.PATH, BSTACK_CONFIG_DIR: config, T3_MCP_URL: `http://127.0.0.1:${server.address().port}`, T3_MCP_BEARER_TOKEN: "test-only" } });
  t.after(() => { if (batch.exitCode === null) batch.kill(); });
  let batchOut = "", batchErr = "";
  batch.stdout.on("data", (b) => batchOut += b);
  batch.stderr.on("data", (b) => batchErr += b);
  assert.equal(await new Promise((resolve) => batch.on("close", resolve)), 1, batchErr);
  assert.equal(JSON.parse(batchOut).calls[0].result.runId, "sent-run");
  assert.deepEqual(JSON.parse(batchOut).calls.map((c) => c.ok), [true, false, false]);
  assert.equal(threadInputs(JSON.parse(batchOut))[0].threadId, "active");
  assert.equal(threadInputs(JSON.parse(batchOut))[0].environmentId, "e");
});

test("长输出裁页从最新活动倒读，保留尾部新开的设备；显式 after 仍向前读", async () => {
  const read = async (_, args) => {
    const thread = { itemCount: 1217 };
    if (!args.view) return { thread, items: [] };
    const position = args.afterPosition != null ? args.afterPosition + 1 : (args.beforePosition ?? 1217) - 1;
    const title = position === 1215 ? "device_open" : "device_list";
    const text = JSON.stringify({ input: {}, output: { open: [] } });
    const item = { position, type: "dynamic_tool", title, text, status: "completed" };
    if (position === 1216) item.type = "checkpoint";
    return { items: [item], earlierPosition: position, nextPosition: position, hasMore: args.afterPosition != null && position < 1216 };
  };
  const opts = { read, devices: true, items: 30 };
  const tail = await threadEvidence("t@remote", opts);
  assert.equal(tail.activity.at(-1).pos, 1216);
  assert.equal(tail.deviceCheck.openAfterLastList, true);
  assert.equal(tail.deviceCheck.verified, false);
  const partial = await threadEvidence("t@remote", { ...opts, after: 1213 });
  assert.deepEqual(partial.activity.map(i => i.pos), [1214, 1215, 1216]);
  assert.equal(partial.deviceCheck.needsReadback, true);
});

test("远端长清单只续读最新一条；旧空回执不能掩盖新回执缺页", async () => {
  const title = "mcp__t3-code__device_list";
  const text = JSON.stringify({ toolName: title, input: {}, output: { structuredContent: { devices: ["x".repeat(7200)], open: [] } } });
  const old = { position: 1, sourceThreadId: "t", type: "dynamic_tool", title, status: "completed", text };
  const item = { ...old, position: 2, itemId: "latest", text: text.slice(0, 4000), textTruncated: true, nextTextOffset: 4000 };
  const tailItems = [old, item];
  const read = async (tool, args) => {
    assert.equal(tool, "t3_thread_read");
    assert.equal(args.environmentId, "remote");
    assert.equal(args.itemId, "latest");
    assert.equal(args.textOffset, 4000);
    return { items: [{ ...item, text: text.slice(4000), textTruncated: false }] };
  };
  const ok = await deviceCheckOf("t", "remote", { tailItems, read });
  assert.equal(ok.verified, true);
  assert.match(ok.evidenceRef, /pos 2/);
  // 远端活动可省略 title，末页也会省略 textTruncated 和 nextTextOffset。
  const { title: _title, textTruncated, nextTextOffset, ...base } = item;
  const first = { ...base, textTruncated, nextTextOffset };
  const last = { ...base, text: text.slice(4000) };
  const check = (head, page) => deviceCheckOf("t", "remote", {
    tailItems: [old, head], read: async () => ({ items: [page] }),
  });
  assert.equal((await check(item, last)).verified, true);
  assert.match((await check(first, last)).evidenceRef, /pos 2/);
  for (const page of [{ ...last, nextTextOffset: text.length }, { ...last, text: last.text.slice(0, -1) }]) {
    assert.equal((await check(first, page)).verified, false);
  }
  for (const fail of [async () => { throw Error("offline"); }, async () => ({ items: [{ ...item, itemId: "other", text: text.slice(4000), textTruncated: false }] })]) {
    const result = await deviceCheckOf("t", "remote", { tailItems, read: fail });
    assert.equal(result.verified, false);
    assert.equal(result.needsReadback, true);
  }
  tailItems.push({ ...old, position: 3, title: "device_open", text: "{}" });
  assert.equal((await deviceCheckOf("t", "remote", { tailItems, read })).verified, false);
});

const query = "tools['t3-code-52a3e49d53f2d5d3'].device_list({})";
function execute(code, output = { open: [] }) {
  return { type: "dynamic_tool", status: "completed", text: JSON.stringify({ toolName: "execute", input: { code }, output: JSON.stringify(output) }) };
}

function dotted(action) {
  return { type: "dynamic_tool", text: JSON.stringify({ toolName: "t3-code.device_" + action, input: {}, output: { open: [] } }) };
}

test("点号前缀设备清单与重新开锁按事件顺序核验", () => {
  const list = dotted("list");
  const reopen = dotted("open");
  const close = dotted("close");
  assert.equal(deviceCheckFromActivity([list]).verified, true);
  assert.equal(deviceCheckFromActivity([execute(`return ${query}`), reopen, close]).verified, false);
  assert.equal(deviceCheckFromActivity([list, { ...close, status: "running" }]).verified, false);
  assert.equal(deviceCheckFromActivity([reopen, close, list]).verified, true);
  assert.equal(deviceCheckFromActivity([{ ...list, text: list.text.replace("t3-code.", "other.") }]).verified, false);
});

test("Code Mode 仅采信单次无过滤清单，重新开锁与在途操作阻止结案", async () => {
  const list = execute(`const r = await ${query}; return {open:r.open,hostStatuses:r.hostStatuses}`);
  const legacy = execute(`const r=await ${query};return {open:r.open,failures:Object.entries(r.hostStatuses).filter(([,s])=>s.status==='failed'||s.incompletePlatforms?.length)}`, { open: [], failures: [] });
  const direct = execute(`return await ${query}`);
  for (const item of [list, legacy, direct, execute(`const r = await ${query};\nreturn r;`)]) assert.equal(deviceCheckFromActivity([item]).verified, true);
  const reopen = execute(query.replace("device_list", "device_open"));
  const close = execute(query.replace("device_list", "device_close"));
  for (const item of [
    execute(`const r = await ${query}; return other;`),
    execute(`const r = await ${query}; r.open = []; return r;`),
    execute(`const r = await ${query}; return r;`, { open: ["busy"] }),
    execute(`const d = await ${query}; return { open: d.open ?? [], devices: d.devices ?? [], hostStatuses: d.hostStatuses ?? {} };`),
    execute(`return ${query.replace("{}", "{hostId:'h'}")}`),
    execute(`const r=await ${query};return {open:[]}`),
    execute(`return ${query}`, { open: ["busy"] }),
    { ...list, textTruncated: true }, { ...close, status: "running" }, reopen,
  ]) assert.equal(deviceCheckFromActivity([list, item]).verified, false, item.text);
  assert.equal(deviceCheckFromActivity([list, reopen, close]).verified, false);
  assert.equal(deviceCheckFromActivity([reopen, close, list]).verified, true);
  const cut = { ...direct, itemId: "x", textTruncated: true, text: direct.text.slice(0, -8), nextTextOffset: direct.text.length - 8 };
  const result = await deviceCheckOf("t", "remote", { tailItems: [cut], read: async () => ({
    items: [{ ...cut, textTruncated: false, text: direct.text.slice(-8) }],
  }) });
  assert.equal(result.verified, true);
});

test("设备锁核查：仅完整、无过滤、目标自身的 device_list open=[] 且后续无新 device_open 才通过", async (t) => {
  assert.equal(parseArgs(["--thread", "t1@e1", "--devices"]).devices, true);
  const ok = deviceCheckFromActivity([
    { position: 1, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_open", text: '{"toolName":"device_open","input":{"hostId":"a"}}' },
    { position: 2, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_list", updatedAt: "2026-12-07T10:00:00Z", text: '{"toolName":"device_list","input":{},"output":{"open":[]}}' },
  ], { readToTail: true, threadId: "t1" });
  assert.equal(ok.verified, true);
  assert.match(ok.evidenceRef, /pos 2.*open=\[\]/);
  // 带 hostId 过滤的 device_list 不得放行
  assert.equal(deviceCheckFromActivity([
    { position: 2, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_list", text: '{"toolName":"device_list","input":{"hostId":"host-b"},"output":{"open":[]}}' },
  ], { readToTail: true, threadId: "t1" }).verified, false, "按 hostId 过滤的回读不得放行");
  // 截断文本不得放行
  assert.equal(deviceCheckFromActivity([
    { position: 2, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_list", textTruncated: true, text: '{"toolName":"device_list","input":{},"output":{"open":[]}}' },
  ], { readToTail: true, threadId: "t1" }).verified, false, "截断回读不得放行");
  // 继承自父线程的 device_list 不得冒充目标自身回读
  assert.equal(deviceCheckFromActivity([
    { position: 2, sourceThreadId: "parent-thread", type: "dynamic_tool", status: "completed", title: "device_list", text: '{"toolName":"device_list","input":{},"output":{"open":[]}}' },
  ], { readToTail: true, threadId: "t1" }).verified, false, "父线程继承项不得放行");
  assert.equal(deviceCheckFromActivity([
    { position: 2, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_list", text: '{"toolName":"device_list","input":{},"output":{"open":[]}}' },
  ], { readToTail: false, threadId: "t1" }).verified, false, "未读到尾部不得放行");
  assert.equal(deviceCheckFromActivity([
    { position: 2, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_list", text: '{"toolName":"device_list","input":{},"output":{"open":[]}}' },
    { position: 3, sourceThreadId: "t1", type: "dynamic_tool", status: "completed", title: "device_open", text: '{"toolName":"device_open","input":{}}' },
  ], { readToTail: true, threadId: "t1" }).verified, false, "回读后又打开设备不得放行");
  assert.equal(deviceCheckFromActivity([], { readToTail: true, threadId: "t1" }).verified, false, "无 device_list 回读不得自动放行");

  const sqlite = await import("node:sqlite").catch(() => null);
  if (sqlite?.DatabaseSync) {
    const dir = mkdtempSync(join(tmpdir(), "device-db-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "statev2.sqlite");
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`CREATE TABLE orchestration_v2_projection_turn_items (
      thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT
    );`);
    const ins = db.prepare("INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?)");
    ins.run("t-ok", 1, "dynamic_tool", "completed", "2026-12-07T10:00:00Z", JSON.stringify({ toolName: "mcp__t3-code__device_list", input: {}, output: { content: [{ type: "text", text: JSON.stringify({ open: [] }) }] } }));
    ins.run("t-filtered", 1, "dynamic_tool", "completed", "2026-12-07T10:00:00Z", JSON.stringify({ toolName: "mcp__t3-code__device_list", input: { hostId: "only-one" }, output: { open: [] } }));
    ins.run("t-none", 1, "command_execution", "completed", "2026-12-07T10:00:00Z", JSON.stringify({ input: "echo hi" }));
    ins.run("t-reopen", 1, "dynamic_tool", "completed", "2026-12-07T10:00:00Z", JSON.stringify({ toolName: "device_list", input: {}, output: { open: [] } }));
    ins.run("t-reopen", 2, "dynamic_tool", "completed", "2026-12-07T10:01:00Z", JSON.stringify({ toolName: "device_open", input: {}, output: {} }));
    ins.run("dot", 1, "dynamic_tool", "completed", null, dotted("list").text);
    assert.equal((await deviceCheckLocal("dot", { dbPath })).verified, true);
    ins.run("dot", 2, "dynamic_tool", "completed", null, dotted("open").text);
    assert.equal((await deviceCheckLocal("dot", { dbPath })).verified, false);
    ins.run("code", 1, "dynamic_tool", "completed", null, execute(`return ${query}`).text);
    assert.equal((await deviceCheckLocal("code", { dbPath })).verified, true);
    ins.run("code", 2, "dynamic_tool", "completed", null, execute(query.replace("device_list", "device_open")).text);
    assert.equal((await deviceCheckLocal("code", { dbPath })).verified, false);
    db.close();
    assert.equal((await deviceCheckLocal("t-ok", { dbPath })).verified, true);
    assert.equal((await deviceCheckLocal("t-filtered", { dbPath })).verified, false);
    assert.equal((await deviceCheckLocal("t-none", { dbPath })).verified, false);
    assert.equal((await deviceCheckLocal("t-reopen", { dbPath })).verified, false);
  }
});

test("threadEvidence 兼容新版 command_execution（commandInput/commandOutput），不吞空命令与留壳证据", async () => {
  const { threadEvidence } = await import("./patrol-evidence.mjs");
  const read = async (_tool, args) => {
    if (args.afterPosition === -1) {
      return {
        thread: { title: "#1527", status: "completed", providerInstanceId: "codex", model: "gpt-6.3-astra", itemCount: 2, pullRequests: [] },
        recentRuns: [],
        items: [{ position: 0, type: "user_message", text: "修复体验" }],
      };
    }
    return {
      thread: { itemCount: 2 },
      hasMore: false,
      earlierPosition: null,
      items: [
        {
          position: 1,
          updatedAt: "2026-12-28T02:59:01Z",
          type: "command_execution",
          commandInput: "powershell -Command '" + "a".repeat(350) + "; node empty-worktree.mjs'",
          commandOutput: "已删除 26/26 个顶层条目\n目录壳保留：D:\\work\\t3-worktrees\\demo\n.worktree-placeholder",
        },
      ],
    };
  };
  const ev = await threadEvidence("t-1527@e1", { items: 10, chars: 500, read });
  assert.equal(ev.activity.length, 1);
  assert.match(ev.activity[0].text, /^\$ powershell -Command/);
  assert.match(ev.activity[0].text, /目录壳保留/);
  assert.match(ev.activity[0].text, /\.worktree-placeholder/);
});
