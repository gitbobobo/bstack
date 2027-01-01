import { existsSync, readdirSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import assert from "node:assert/strict";
import { runCalls, watchAll } from "./patrol-batch.mjs";
import { maintenancePrGate } from "./patrol-snapshot.mjs";
import { recordRoundProgress, requireReceipts, deviceRequestBlock, deviceCheckMessage, judgeBatches, judgeInput, mergeDecisions, packOf, reportOf, reviewLine, settleGuard } from "./patrol-round.mjs";

test("维护收尾分开待审、纯 review、基线待核；计数字段是数字", () => {
  const review = { name: "代码审查", state: "success" };
  const failed = { head: "abc1234567", checks: [review, { name: "pr-check", state: "failure" }], failChecks: ["pr-check"], pendingChecks: 0 };
  assert.deepEqual(maintenancePrGate([failed], 1), { baselineReview: true });
  for (const patch of [{ pendingChecks: 1 }, { checks: failed.checks.slice(1) }, { headReview: { state: "CHANGES_REQUESTED" } }]) {
    assert.deepEqual(maintenancePrGate([{ ...failed, ...patch }], 1), {});
  }
  assert.deepEqual(maintenancePrGate([failed], 2), {});
  assert.deepEqual(maintenancePrGate([{ reviewsOnHead: 1, pendingChecks: 0 }], 1), { openPrIdle: true });
  assert.deepEqual(maintenancePrGate([{ checks: [review], pendingChecks: 1 }], 1), {});
});

test("交回后同 HEAD 迟到的失败审查只能原线复核，不当基线或直接合并", async () => {
  const { validateMaintenance, reviewMessage, finishMessage } = await import("./patrol-round.mjs");
  const ended = "2026-12-12T17:24:06.598Z";
  const review = { name: "视觉审查", state: "failure", at: "2026-12-13T01:30:24+08:00" };
  const h = { head: "5973f1d388", headAt: "2026-12-13T01:12:33+08:00", checks: [review, { name: "代码审查", state: "success" }], failChecks: [review.name], mergeable: "Conflicting" };
  const gate = maintenancePrGate([h], 1, ended);
  assert.deepEqual(gate, { lateReview: true });
  assert.deepEqual(maintenancePrGate([h], 1, review.at), {});
  assert.deepEqual(maintenancePrGate([{ ...h, headAt: review.at }], 1, ended), {});
  const s = snap();
  s.environments[0].maintenance = [{ id: "local", ...gate }];
  const target = { environmentId: "e1", threadId: "local" };
  const send = (message, reviewEvidence) => validateMaintenance(s, [{ ...target, action: "send", reviewEvidence, calls: [{ tool: "t3_thread_send", args: { ...target, mode: "auto", message } }] }], new Set());
  send(reviewMessage, "本线原任务要求跟进到收敛，交回后视觉审查失败");
  assert.throws(() => send(reviewMessage), /maintenance/);
  assert.throws(() => send(finishMessage, "交回"), /maintenance/);
});

test("执行中断不能用计划冒充回执推进水位，明确失败可记账", () => {
  const d = { calls: [{}, {}], results: [{ ok: true }] };
  assert.throws(() => requireReceipts([d]), /缺执行回执/);
  d.results.push({ ok: false, error: "offline" });
  d.calls[0].args = { threadId: "target" };
  assert.throws(() => requireReceipts([d]), /缺执行回执/);
  d.results[0].verified = "running";
  requireReceipts([d]);
  assert.throws(() => requireReceipts([{ handoff: {} }]), /缺执行回执/);
  requireReceipts([{ handoffResolve: {}, handoffDeferred: true }]);
});

test("设备单项核验：已有证据、待补读或已经发过就阻断，重新开设备才重查", () => {
  const ev = { activity: [], deviceCheck: { verified: false } };
  assert.equal(deviceRequestBlock(ev), null);
  assert.ok(deviceRequestBlock({ deviceCheck: { verified: true, evidenceRef: "pos 1350" } }));
  assert.ok(deviceRequestBlock({ deviceCheck: { needsReadback: true, reason: "截断" } }));
  ev.activity.push({ pos: 0, type: "user_message", text: "【巡检】收结前核查设备锁：复用本线最后一次无参 device_list" });
  assert.equal(deviceRequestBlock(ev), null);
  ev.activity.push({ pos: 1, type: "user_message", text: deviceCheckMessage });
  assert.ok(deviceRequestBlock(ev));
  ev.activity.push({ pos: 2, type: "dynamic_tool", title: "execute", deviceOpened: true });
  assert.equal(deviceRequestBlock(ev), null);
  ev.activity.pop();
  ev.activity.push({ pos: 2, type: "dynamic_tool", title: "t3-code.device_open" });
  assert.equal(deviceRequestBlock(ev), null);
  ev.activity[2].title = "mcp__t3-code__device_open";
  assert.equal(deviceRequestBlock(ev), null);
});

const modelSelection = { instanceId: "codex-cpa", model: "deepseek-v4.1-flash", options: { reasoningEffort: "high" } };
const cand = (id, triage, extra = {}) => ({ id, link: `<${id}>`, title: `T${id}`, triage, triageReasons: [], ...extra });
const snap = (extra = {}) => ({
  generatedAt: "2026-11-02T00:00:00Z", lastRound: null, triage: { full: false, since: "x" },
  config: { warnings: [], errors: [], thresholds: { silenceMinutes: 60 } },
  environmentsFile: { warnings: [], errors: [], unlisted: [], missing: [] },
  pendingHandoffs: [],
  environments: [{
    environmentId: "e1", alias: "pc",
    candidates: [cand("1", "hot"), cand("2", "quiet"), cand("3", "quiet"), cand("4", "hot"), cand("5", "hot")],
    needsRenameThreads: [{ id: "3", reasons: ["raw"] }],
    failedThreads: [{ id: "9", link: "<9>", status: "failed", source: "filtered", runs: [{ error: "boom" }] }],
    checks: { hot: 3, quiet: 2, failedThreads: 1, needsWatchThreads: 0, needsRenameThreads: 1, convergenceAuditThreads: 0, patrolExcluded: 0 },
    capacity: { pools: [{ name: "heavy", used: 1, max: 3 }, { name: "general", used: 2, max: 2 }] },
  }],
  ...extra,
});

test("本轮及上轮额度失败不改变决策包或研判输入的固定模型", () => {
  const s = snap({ lastRound: { quotaFailure: true } });
  s.environments[0].failedThreads[0].runs[0].error = "model_usage_exhausted";
  const batches = judgeBatches(s);
  const pack = packOf(s, { dir: "/d", batches });
  assert.deepEqual(pack.modelSelection, modelSelection);
  assert.ok(!Object.hasOwn(pack, "subagentModelSelection"));
  assert.equal(pack.tier, undefined);
  const input = judgeInput(s, batches[0], { out: "/o.json" });
  assert.deepEqual(input.modelSelection, modelSelection);
  assert.ok(Array.isArray(input.context.environments));
  assert.ok(Array.isArray(input.context.openThreads));
});

test("研判分批：有事、静默线程的命名、过滤外失败、孤立待交接都进批次，按环境与批量切分", () => {
  const s = snap({ pendingHandoffs: [
    { sourceEnvironmentId: "e1", sourceThreadId: "1", sourceLink: "<1>", task: "x" },
    { sourceEnvironmentId: "e1", sourceThreadId: "gone", sourceLink: "<gone>", task: "孤立交接" },
  ] });
  const batches = judgeBatches(s, { size: 4 });
  const items = batches.flatMap((b) => b.items);
  assert.deepEqual(items.map((i) => `${i.kind}:${i.id}`), ["hot:1", "rename:3", "hot:4", "hot:5", "failed:9", "handoff:gone"]);
  assert.deepEqual(batches.map((b) => b.items.length), [4, 2]);
  assert.equal(items[0].pendingHandoff.sourceThreadId, "1");
  assert.deepEqual(items[1].reasons, ["raw"]);
  const input = judgeInput(s, batches[0], { out: "/o.json" });
  assert.match(input.commands.evidence, /patrol-evidence\.mjs --thread <threadId>@e1/);
  assert.equal(input.thresholds.silenceMinutes, 60);
});

test("决策包只给计数、批次与派活状态，不含候选详情", () => {
  const s = snap();
  s.environmentsFile.unlisted = ["e9"];
  const pack = packOf(s, { dir: "/d", batches: judgeBatches(s), watch: [{ result: {} }, { skipped: "x" }, { url: "u", error: "e" }], dispatch: { enabled: false, reason: "mode 为 off" } });
  assert.equal(pack.environments[0].capacity, "heavy 1/3，general 2/2");
  assert.equal(pack.environments[0].hot, 3);
  assert.deepEqual(pack.watch, { added: 1, skipped: 1, failed: ["u：e"] });
  assert.equal(pack.judge[0].file, join("/d", "judge-1.json"));
  assert.ok(!Object.hasOwn(pack, "maxConcurrent"));
  assert.ok(pack.warnings.some((w) => /设备对照/.test(w)));
  assert.ok(!JSON.stringify(pack).includes("triageReasons"));
});

test("合并研判结果：同线程后者覆盖，缺 threadId 或未知动作报错", () => {
  const d = (threadId, action = "none", summary = "") => ({ environmentId: "e1", threadId, kind: "k", action, summary });
  assert.deepEqual(mergeDecisions([[d("1"), d("2")], [d("1", "send", "后者")]]).map((x) => x.summary), ["后者", ""]);
  assert.throws(() => mergeDecisions([[{ action: "none" }]]), /threadId/);
  assert.throws(() => mergeDecisions([[d("1", "fly")]]), /action/);
});

test("报告骨架：按环境列研判与回读、静默合一行、派活结果、需要你决定与阻塞", () => {
  const decisions = [
    { environmentId: "e1", threadId: "1", link: "<1>", title: "T1", kind: "finish", action: "send", summary: "已收敛，推收尾", results: [{ ok: true, verified: "running" }] },
    { environmentId: "e1", threadId: "4", link: "<4>", title: "T4", kind: "decision", action: "report", summary: "等产品取舍", needsUser: "选 A 或 B" },
    { environmentId: "e1", threadId: "5", link: "<5>", title: "T5", kind: "stall", action: "send", summary: "推进", results: [{ ok: false, error: "quota" }] },
  ];
  const md = reportOf(snap(), decisions, { dispatch: { launched: [{ ref: "INT-1", device: "pc", link: "<n>" }], idle: [{ device: "pc", pool: "heavy", free: 1, reason: "无启用的派活仓库" }] } });
  assert.match(md, /空位 pc\/heavy 余 1：无启用的派活仓库/);
  assert.match(md, /- <1> T1：已收敛，推收尾｜running/);
  assert.match(md, /静默 2 个：T2、T3/);
  assert.match(md, /INT-1 → pc：<n>/);
  assert.match(md, /空位 pc\/heavy 余 1/);
  assert.match(md, /### 需要你决定\n- <4>：选 A 或 B/);
  assert.match(md, /### 阻塞\n- <5>：quota/);
  assert.match(md, /派活模型：deepseek-v4\.1-flash（high）/);
  // 被分诊压住的待交接 needsUser 从最新台账呈报（不从已过期的开局快照补报），且不与 decisions 重复。
  const mdWithHandoffAsk = reportOf(snap({
    pendingHandoffs: [
      { sourceEnvironmentId: "e1", sourceThreadId: "4", sourceLink: "<4>", needsUser: "重复项" },
      { sourceEnvironmentId: "e1", sourceThreadId: "9", sourceLink: "<9>", needsUser: "旧快照已清除的授权" },
    ],
  }), decisions, {
    pendingHandoffs: [
      { sourceEnvironmentId: "e1", sourceThreadId: "4", sourceLink: "<4>", needsUser: "重复项" },
      { sourceEnvironmentId: "e1", sourceThreadId: "8", sourceLink: "<8>", needsUser: "需确认发布窗口" },
    ],
  });
  assert.match(mdWithHandoffAsk, /- <8>：需确认发布窗口/);
  assert.ok(!mdWithHandoffAsk.includes("重复项"));
  assert.ok(!mdWithHandoffAsk.includes("旧快照已清除的授权"));
});

test("#417：待发消息展示收结措辞；提示词已交付但下一段未接手时拦截 settle", () => {
  const handoff = { sourceEnvironmentId: "mbp", sourceThreadId: "417", task: "段 2：watchOS FFmpeg" };
  const d = { environmentId: "mbp", threadId: "417", handoff };
  const settle = { tool: "t3_thread_organize", args: { ...d, action: "settle" } };
  const message = `【巡检】${"核对回收。".repeat(20)}\n回报结果并收结。`;
  assert.ok(reviewLine({ ...d, calls: [{ tool: "t3_thread_send", args: { message } }] }).includes(message));
  assert.match(settleGuard(d, settle, []), /入账/);
  delete d.handoff;
  assert.match(settleGuard(d, settle, [handoff]), /缺结案依据/);
  d.closeout = { outcome: "no-followup", evidenceRef: "PR 已合并，目录只剩壳", deviceRef: "来源设备 open=[]" };
  assert.match(settleGuard(d, settle, [handoff]), /仍有待交接/);
  d.closeout = { outcome: "accepted", evidenceRef: "段 2 目标线程的 FFmpeg 验证活动 #15", deviceRef: "来源设备 open=[]" };
  assert.match(settleGuard(d, settle, [handoff]), /仍有待交接/);
  d.handoffResolve = { ...handoff, outcome: "accepted", evidenceRef: d.closeout.evidenceRef };
  assert.equal(settleGuard(d, settle, [handoff]), null);
  assert.match(settleGuard(d, { ...settle, args: { ...settle.args, threadId: "other" } }, [handoff]), /对应 settle 目标/);
  delete d.closeout.deviceRef;
  assert.match(settleGuard(d, settle, [handoff]), /设备锁证据/);
});

test("旧版批处理入口不能绕过结案校验", async () => {
  const [result] = await runCalls([{ tool: "t3_thread_organize", args: { threadId: "417", action: "settle" } }]);
  assert.equal(result.ok, false);
  assert.match(result.error, /结案校验/);
});

test("维护按快照与台账约束工具、目标和交接，研判自报权限无效", async () => {
  const { validateMaintenance, recoveryMessage, deviceCheckMessage, cleanupMessage, issueCloseoutMessage, finishMessage } = await import("./patrol-round.mjs");
  const s = snap();
  const env = s.environments[0];
  env.maintenance = [
    { id: "user", needsRename: true, fault: "failed" },
    { id: "merged-user", mergedIdle: true, latestRunId: "run-7" },
    { id: "open-pr-user", openPrIdle: true, latestRunId: "run-9" },
    { id: "handoff-user", pendingHandoff: { sourceEnvironmentId: "e1", sourceThreadId: "handoff-user" }, latestRunId: "run-8" },
  ];
  env.patrolExcluded = [{ id: "user" }, { id: "merged-user" }, { id: "open-pr-user" }, { id: "handoff-user" }, { id: "healthy" }];
  const args = { environmentId: "e1", threadId: "user" };
  const d = { ...args, action: "send", recoveryEvidence: "最新 run 失败且用户未要求暂停" };
  const check = (patch) => validateMaintenance(s, [{ ...d, ...patch }], new Set(["e1/managed"]));
  const send = { tool: "t3_thread_send", args: { ...args, message: recoveryMessage } };
  const mergedArgs = { environmentId: "e1", threadId: "merged-user" };
  const mergedSettle = { tool: "t3_thread_organize", args: { ...mergedArgs, action: "settle" } };
  const mergedDeviceSend = { tool: "t3_thread_send", args: { ...mergedArgs, mode: "auto", message: deviceCheckMessage } };
  const mergedCleanupSend = { tool: "t3_thread_send", args: { ...mergedArgs, mode: "auto", message: cleanupMessage } };
  const mergedIssueCloseoutSend = { tool: "t3_thread_send", args: { ...mergedArgs, mode: "auto", message: issueCloseoutMessage } };
  const openPrArgs = { environmentId: "e1", threadId: "open-pr-user" };
  const openPrFinishSend = { tool: "t3_thread_send", args: { ...openPrArgs, mode: "auto", message: finishMessage } };
  const handoffArgs = { environmentId: "e1", threadId: "handoff-user" };
  const handoffSettle = { tool: "t3_thread_organize", args: { ...handoffArgs, action: "settle" } };
  check({ calls: [send] });
  check({ action: "none", calls: [{ tool: "t3_thread_update", args: { ...args, action: "rename", title: "排查 同步" } }] });
  check({ threadId: "merged-user", action: "send", recoveryEvidence: "", calls: [mergedDeviceSend] });
  check({ threadId: "merged-user", action: "send", recoveryEvidence: "", calls: [mergedCleanupSend] });
  assert.throws(() => check({ threadId: "merged-user", calls: [mergedCleanupSend, mergedDeviceSend] }), /合成一条消息/);
  check({ threadId: "merged-user", action: "send", recoveryEvidence: "", calls: [mergedIssueCloseoutSend] });
  check({ threadId: "open-pr-user", action: "send", recoveryEvidence: "", calls: [openPrFinishSend] });
  env.maintenance.push({ id: "baseline", baselineReview: true });
  const baseline = { threadId: "baseline", calls: [{ ...openPrFinishSend, args: { ...openPrFinishSend.args, threadId: "baseline" } }] };
  assert.throws(() => check(baseline), /maintenance/);
  check({ ...baseline, baselineEvidence: "HEAD 审查通过，失败只在目标已删的文件" });
  check({
    threadId: "merged-user", action: "handoff", recoveryEvidence: "",
    handoff: { sourceEnvironmentId: "e1", sourceThreadId: "merged-user", targetEnvironmentId: "e2", task: "下一站 Mac mini" },
  });
  check({
    threadId: "merged-user", action: "settle", recoveryEvidence: "",
    closeout: { outcome: "no-followup", evidenceRef: "PR #846 已合并并回收且无后续段", deviceRef: "device_list open=[]" },
    calls: [mergedSettle],
  });
  check({
    threadId: "handoff-user", action: "settle", recoveryEvidence: "",
    handoffResolve: { sourceEnvironmentId: "e1", sourceThreadId: "handoff-user", outcome: "accepted", evidenceRef: "目标线程已接手" },
    closeout: { outcome: "accepted", evidenceRef: "目标线程已接手", deviceRef: "device_list open=[]" },
    calls: [handoffSettle],
  });
  for (const patch of [
    { calls: [{ ...send, args: { ...args, message: "合并 PR" } }] },
    { calls: [{ ...send, args: { ...args, message: deviceCheckMessage } }] },
    { calls: [{ ...send, args: { ...args, message: cleanupMessage } }] },
    { calls: [{ ...send, args: { ...args, message: issueCloseoutMessage } }] },
    { calls: [{ ...send, args: { ...args, message: finishMessage } }] },
    { recoveryEvidence: "", calls: [send] }, { action: "settle" }, { handoff: {} }, { handoffResolve: {} },
    { threadId: "open-pr-user", action: "send", calls: [{ tool: "t3_thread_send", args: { ...openPrArgs, message: "直接合并" } }] },
    { threadId: "open-pr-user", action: "settle", closeout: { outcome: "no-followup", evidenceRef: "x", deviceRef: "y" }, calls: [{ tool: "t3_thread_organize", args: { ...openPrArgs, action: "settle" } }] },
    { threadId: "merged-user", action: "settle", closeout: { outcome: "release-deferred", evidenceRef: "x", deviceRef: "y" }, calls: [mergedSettle] },
    { threadId: "merged-user", action: "settle", closeout: { outcome: "no-followup", evidenceRef: "x" }, calls: [mergedSettle] },
    { threadId: "merged-user", action: "send", calls: [{ tool: "t3_thread_send", args: { ...mergedArgs, message: "顺便开交接" } }] },
    { threadId: "merged-user", action: "handoff", handoff: { sourceEnvironmentId: "e1", sourceThreadId: "user" } },
    { threadId: "healthy", calls: [send] }, { threadId: "managed", calls: [send] },
    { calls: [{ tool: "watch_pull_request", args }] }, { calls: [{ ...send, args: { ...args, environmentId: "other" } }] },
  ]) assert.throws(() => check(patch), /maintenance/);
});

test("维护恢复与已合并结案在写入前复核状态未变化", async () => {
  const { refreshRecovery, recoveryMessage, deviceCheckMessage, cleanupMessage, issueCloseoutMessage, finishMessage } = await import("./patrol-round.mjs");
  const s = snap();
  const at = Date.now() - 7200000;
  const item = { id: "u", status: "running", fault: "stalled-queued", faultRunId: "active", lastActivityAt: at, queuedRunId: "receipt" };
  const mergedItem = { id: "m", status: "completed", mergedIdle: true, latestRunId: "run-7" };
  s.environments[0].maintenance = [item, mergedItem];
  const d = { environmentId: "e1", threadId: "u", calls: [{ tool: "t3_thread_interrupt" }] };
  const thread = { status: "running", activeRunId: "active", latestRunId: "active" };
  const items = [{ type: "command_execution", updatedAt: new Date(at).toISOString() }, { type: "reasoning", updatedAt: new Date().toISOString() }, { type: "user_message", updatedAt: new Date().toISOString() }];
  let queue = [{ queuedRunId: "receipt" }];
  const read = async (name, a) => {
    if (name === "t3_queue") return { items: queue };
    if (a.threadId === "m") return { thread: mergedThread, items: [] };
    return { thread, items };
  };
  let mergedThread = { status: "completed", latestRunId: "run-7" };
  await refreshRecovery(s, d, read);
  await refreshRecovery(s, { environmentId: "e1", threadId: "u", calls: [{ tool: "t3_thread_send", args: { message: recoveryMessage } }] }, read);
  thread.activeRunId = "new";
  await assert.rejects(refreshRecovery(s, d, read), /证据已变化/);
  thread.activeRunId = "active";
  queue = [];
  await assert.rejects(refreshRecovery(s, d, read), /证据已变化/);
  const silent = { ...item, fault: "silent", queuedRunId: null };
  s.environments[0].maintenance = [silent, mergedItem];
  await refreshRecovery(s, d, read);
  s.environments[0].maintenance = [item, mergedItem];
  queue = [{ queuedRunId: "receipt" }];
  items[0].updatedAt = new Date().toISOString();
  await assert.rejects(refreshRecovery(s, d, read), /证据已变化/);
  // mergedIdle/openPrIdle：空闲且 latestRunId 未变时放行，线程重跑或换 run 时拦截。
  const md = { environmentId: "e1", threadId: "m", calls: [{ tool: "t3_thread_organize", args: { action: "settle" } }] };
  const mdSend = { environmentId: "e1", threadId: "m", calls: [{ tool: "t3_thread_send", args: { message: deviceCheckMessage } }] };
  const mdCleanup = { environmentId: "e1", threadId: "m", calls: [{ tool: "t3_thread_send", args: { message: cleanupMessage } }] };
  const mdIssueCloseout = { environmentId: "e1", threadId: "m", calls: [{ tool: "t3_thread_send", args: { message: issueCloseoutMessage } }] };
  const mdFinish = { environmentId: "e1", threadId: "m", calls: [{ tool: "t3_thread_send", args: { message: finishMessage } }] };
  await refreshRecovery(s, md, read);
  await refreshRecovery(s, mdSend, read);
  await refreshRecovery(s, mdCleanup, read);
  await refreshRecovery(s, mdIssueCloseout, read);
  await refreshRecovery(s, mdFinish, read);
  mergedThread = { status: "running", latestRunId: "run-7" };
  await assert.rejects(refreshRecovery(s, md, read), /已有新活动/);
  await assert.rejects(refreshRecovery(s, mdCleanup, read), /已有新活动/);
  await assert.rejects(refreshRecovery(s, mdIssueCloseout, read), /已有新活动/);
  await assert.rejects(refreshRecovery(s, mdFinish, read), /已有新活动/);
  mergedThread = { status: "completed", latestRunId: "run-8" };
  await assert.rejects(refreshRecovery(s, mdSend, read), /已有新活动/);
});

test("巡检看板同步：auto 写回、dry-run 只查、报告仅在有同步或错误时输出", async () => {
  const { syncClosedIssues, reportOf } = await import("./patrol-round.mjs");
  const calls = [];
  const runIssue = (cmd, opts) => {
    calls.push({ cmd, opts });
    return { synced: [{ id: "id-1", ref: "INT-2197", from: "todo", to: "done" }], errors: [] };
  };
  const cfg = (mode) => () => ({ config: { mode, repos: [{ repo: "host/o/r", source: "fast-ship" }] }, errors: [] });
  const autoRes = await syncClosedIssues({ loadConfigFn: cfg("auto"), runIssue, pauseCheck: () => false });
  assert.deepEqual(calls, [{ cmd: "sync-closed", opts: { repo: "host/o/r" } }]);
  assert.equal(autoRes.dryRun, false);
  assert.equal(autoRes.synced.length, 1);
  const dryRes = await syncClosedIssues({ loadConfigFn: cfg("dry-run"), runIssue, pauseCheck: () => false });
  assert.deepEqual(calls.at(-1), { cmd: "sync-closed", opts: { repo: "host/o/r", "dry-run": "1" } });
  assert.equal(dryRes.dryRun, true);
  const paused = await syncClosedIssues({ loadConfigFn: cfg("auto"), runIssue, pauseCheck: () => true });
  assert.equal(paused.skipped, "PAUSE 存在");
  assert.match(reportOf(snap(), [], { issueSync: autoRes }), /### 看板同步[\s\S]*INT-2197（todo→done）/);
  assert.doesNotMatch(reportOf(snap(), [], { issueSync: { dryRun: false, synced: [], errors: [] } }), /### 看板同步/);
});

test("watchAll 遇到子代理缺少 watch_pull_request 时降级为 pending 交主线程补挂且不重复撞错", async () => {
  const s = {
    environments: [{
      environmentId: "e1",
      needsWatchThreads: [{ id: "t1", urls: ["https://fj/o/r/pulls/1", "https://fj/o/r/pulls/2"] }],
    }],
  };
  let watchCalls = 0;
  const callTool = async (name) => {
    if (name === "list_thread_pull_requests") return { pullRequests: [{ url: "https://fj/o/r/pulls/1", state: "open" }, { url: "https://fj/o/r/pulls/2", state: "open" }] };
    if (name === "watch_pull_request") {
      watchCalls++;
      throw new Error("watch_pull_request: Tool 'watch_pull_request' not found");
    }
    throw new Error(`unexpected ${name}`);
  };
  const watched = await watchAll(s, { callTool, managed: new Set(["e1/t1"]) });
  assert.equal(watchCalls, 1, "识别工具不可用后不再重复调用剩余 URL");
  assert.equal(watched.length, 2);
  assert.ok(watched.every((w) => w.needsMainThread));
  const pack = packOf(snap(), { dir: "/d", batches: [], watch: watched });
  assert.deepEqual(pack.watch.failed, []);
  assert.deepEqual(pack.watch.pending, [
    { environmentId: "e1", threadId: "t1", url: "https://fj/o/r/pulls/1" },
    { environmentId: "e1", threadId: "t1", url: "https://fj/o/r/pulls/2" },
  ]);
});

test("start 缺少 MCP 会话时直接退出 2 且不残留空轮次目录；收尾指令要求实查设备锁", async () => {
  const { cleanupMessage, issueCloseoutMessage, finishMessage } = await import("./patrol-round.mjs");
  for (const msg of [cleanupMessage, issueCloseoutMessage, finishMessage]) {
    assert.match(msg, /实际调用无参 device_list/);
    assert.doesNotMatch(msg, /复用本线最后一次/);
  }
  const base = "/tmp/t3-patrol";
  const before = existsSync(base) ? new Set(readdirSync(base)) : new Set();
  const env = { ...process.env };
  for (const k of ["T3_ACP_MCP_ENDPOINT", "T3_ACP_MCP_AUTHORIZATION", "T3_MCP_URL", "T3_MCP_BEARER_TOKEN", "BSTACK_OPENCODE_BRIDGE"]) delete env[k];
  const script = join(dirname(fileURLToPath(import.meta.url)), "patrol-round.mjs");
  const r = spawnSync(process.execPath, [script, "start"], { env, encoding: "utf8" });
  assert.equal(r.status, 2);
  const after = existsSync(base) ? readdirSync(base).filter((n) => !before.has(n)) : [];
  assert.deepEqual(after, [], "缺会话退出 2 不应创建空轮次目录");
});

test("漏批立即续查，离线保留干预，恢复后按新证据更新", () => {
  const state = { threads: { "offline/a": { followUp: "验证补丁" }, "env/gone": {} } };
  const snap = { environments: [{ environmentId: "offline", error: "断线" }, { environmentId: "env", candidates: [{ id: "x", triage: "hot" }] }] };
  const now = Date.parse("2026-12-01T00:00:00Z");
  recordRoundProgress(state, snap, [], now);
  assert.equal(state.threads["offline/a"].followUp, "验证补丁");
  assert.equal(state.threads["env/gone"], undefined);
  assert.equal(Date.parse(state.threads["env/x"].recheckAt), now);
  assert.match(reportOf(snap, []), /研判未完成/);
  const d = { environmentId: "env", threadId: "x", action: "send", kind: "协调", summary: "已定位缺失依赖", followUp: "核验构建产物", results: [{ ok: true, verified: "已启动" }] };
  recordRoundProgress(state, snap, [d], now);
  recordRoundProgress(state, snap, [{ ...d, action: "rename", followUp: undefined }], now);
  const h = state.threads["env/x"];
  assert.equal(h.followUp, d.followUp);
  assert.deepEqual(h.receipts, ["已启动"]);
  assert.equal(Date.parse(h.recheckAt), now + 3600000);
  recordRoundProgress(state, snap, [{ ...d, action: "settle", followUp: undefined }], now);
  assert.equal(state.threads["env/x"].recheckAt, undefined);
});

test("复查按开局算，失败立即到期，改名可结束旧约定，漏掉维护批次继续复查", () => {
  const generatedAt = "2026-12-01T10:00:00Z";
  const now = Date.parse(generatedAt) + 360000;
  const snap = { generatedAt, environments: [{ environmentId: "e", maintenance: [{ id: "m" }], candidates: [{ id: "x", triage: "hot" }] }] };
  const state = { threads: { "e/m": { waitFor: "等待合并", recheckAt: "2026-12-01T13:00:00Z" } } };
  const d = { environmentId: "e", threadId: "x", action: "send" };
  recordRoundProgress(state, snap, [d], now);
  assert.equal(state.threads["e/x"].recheckAt, "2026-12-01T11:00:00.000Z");
  assert.equal(state.threads["e/m"].waitFor, "等待合并");
  assert.equal(Date.parse(state.threads["e/m"].recheckAt), now);
  assert.match(reportOf(snap, [d]), /下轮复查：m/);
  recordRoundProgress(state, snap, [{ ...d, results: [{ ok: false, error: "离线" }] }], now);
  assert.equal(Date.parse(state.threads["e/x"].recheckAt), now);
  assert.deepEqual(state.threads["e/x"].receipts, ["离线"]);
  recordRoundProgress(state, { ...snap, generatedAt: new Date(now).toISOString() }, [{ ...d, action: "rename" }], now + 1);
  assert.equal(state.threads["e/x"].recheckAt, undefined);
});

test("手建线程启动时不挂监听，核实本线 PR 后才可推进，解绑后恢复维护限制", async () => {
  const { validateMaintenance } = await import("./patrol-round.mjs");
  const target = { environmentId: "e1", threadId: "user-pr" };
  const url = "https://fj/o/r/pulls/1";
  const env = { environmentId: "e1", candidates: [{ id: target.threadId, scope: "pr-closeout" }], needsWatchThreads: [{ id: target.threadId, urls: [url] }] };
  const s = { environments: [env] };
  const send = (prEvidence) => validateMaintenance(s, [{ ...target, prEvidence, action: "send", calls: [{ tool: "t3_thread_send", args: { ...target, mode: "auto", message: "【巡检】请解决冲突并复审" } }] }], new Set());
  assert.deepEqual(await watchAll(s, { managed: new Set(), callTool: () => assert.fail("核实前禁止代挂") }), []);
  const rename = () => validateMaintenance(s, [{ ...target, action: "rename", calls: [{ tool: "t3_thread_update", args: { ...target, action: "rename", title: "#1 修复" } }] }], new Set());
  assert.throws(rename, /maintenance/);
  env.needsRenameThreads = [{ id: target.threadId }];
  rename();
  assert.throws(() => send(), /maintenance/);
  send(url);
  env.candidates = [];
  assert.throws(() => send(url), /maintenance/);
});

test("未确认 PR 归属时，维护恢复仍要复核故障 run", async () => {
  const { refreshRecovery, recoveryMessage, validateMaintenance } = await import("./patrol-round.mjs");
  const target = { environmentId: "e1", threadId: "u" };
  const candidate = { id: "u", scope: "pr-closeout", status: "failed", fault: "failed", faultRunId: "r1" };
  const s = { config: { thresholds: {} }, environments: [{ environmentId: "e1", candidates: [candidate] }] };
  const input = judgeInput(s, { environmentId: "e1", items: [{ ...candidate, kind: "hot" }] });
  assert.equal(input.maintenanceRecoveryMessage, recoveryMessage);
  const d = { ...target, action: "send", recoveryEvidence: "r1 运行失败，未暂停", calls: [{ tool: "t3_thread_send", args: { ...target, mode: "auto", message: recoveryMessage } }] };
  validateMaintenance(s, [d], new Set());
  const read = (latestRunId) => async () => ({ thread: { status: "failed", latestRunId } });
  await refreshRecovery(s, d, read("r1"));
  await assert.rejects(refreshRecovery(s, d, read("r2")), /证据已变化/);
});

test("本地基线不依赖来源，retry 后只有新失败回执可跳过", async t => {
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { startRefill, readRound, requireRefillReceipt } = await import("./patrol-refill.mjs");
  const dir = mkdtempSync(join(tmpdir(), "refill-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data));
  const snap = { generatedAt: "2026-11-01T00:00:00Z" };
  const pending = { state: "pending", id: "a" };
  startRefill(dir, snap, { enabled: true }, () => ({ state: { repos: { a: [pending], b: [pending] } } }));
  const round = readRound(dir, snap);
  assert.deepEqual(round.checkpoints.map(c => c.repo), ["a", "b"]);
  assert.throws(() => readRound(dir, { generatedAt: "2026-10-31" }));
  const at = Date.parse(snap.generatedAt) + 1000;
  write("refill-retry.json", { ...snap, at });
  const skip = kind => requireRefillReceipt(dir, round, null, kind, at + 5000);
  const failure = { kind: "quota", error: "额度耗尽", evidenceRef: "run-1", at: snap.generatedAt };
  write("dispatch-failure.json", failure);
  assert.throws(() => skip("failure"));
  const fresh = new Date(at + 500).toISOString();
  write("dispatch-failure.json", { ...failure, at: fresh });
  assert.match(skip("failure"), /run-1/);
  write("capacity.json", { generatedAt: fresh, unreachable: ["pc"] });
  assert.match(skip("capacity"), /pc/);
});
