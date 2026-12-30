import { test } from "node:test";
import assert from "node:assert/strict";
import { bgKillsOf, commandInputOf, commandTextOf, fullRoundOf, triageOf } from "./patrol-triage.mjs";

const NOW = Date.parse("2026-11-08T12:00:00Z");
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const thresholds = { queuedMinutes: 30, silenceMinutes: 60, minDistinctCommands: 5, reviewWaitMinutes: 30, idleQuestionMinutes: 30 };
const since = ago(60);
const tri = (c, s = since) => triageOf(c, { since: s, thresholds, now: NOW });

test("全量轮：没有上一轮、上一轮太久、或距上次全量已满", () => {
  const cfg = { fullEveryHours: 6 };
  assert.equal(fullRoundOf(null, cfg, NOW).full, true);
  assert.equal(fullRoundOf({ snapshotAt: ago(240), lastFullAt: ago(240) }, cfg, NOW).full, true);
  assert.equal(fullRoundOf({ snapshotAt: ago(60), lastFullAt: ago(400) }, cfg, NOW).full, true);
  assert.equal(fullRoundOf({ snapshotAt: ago(60), lastFullAt: null }, cfg, NOW).full, true);
  assert.deepEqual(fullRoundOf({ snapshotAt: ago(60), lastFullAt: ago(120) }, cfg, NOW), { full: false, since: ago(60) });
});

test("全量时一律有事", () => {
  assert.equal(tri({ status: "running", distinctRecentCommands: 10, recentToolCalls: 30 }, null).triage, "hot");
});

test("在跑且信号正常为静默；空转或沉默为有事", () => {
  assert.equal(tri({ status: "running", recentToolCalls: 30, distinctRecentCommands: 12, minutesSinceLastMessage: 10 }).triage, "quiet");
  assert.deepEqual(tri({ status: "running", recentToolCalls: 30, distinctRecentCommands: 2, minutesSinceLastMessage: 10 }).triageReasons, ["疑似空转"]);
  assert.deepEqual(tri({ status: "running", recentToolCalls: 30, distinctRecentCommands: 12, minutesSinceLastMessage: 90 }).triageReasons, ["消息沉默"]);
});

test("停住的线程：上轮后无变化为静默，有新活动为有事", () => {
  assert.equal(tri({ status: "completed", lastMsgAt: ago(120), lastRunEndedAt: ago(120) }).triage, "quiet");
  assert.deepEqual(tri({ status: "completed", lastMsgAt: ago(20), lastRunEndedAt: ago(20) }).triageReasons, ["上轮后有新活动"]);
});

test("PR 新事件与持续超时：超时早于上一轮仍复核", () => {
  const base = { status: "completed", lastMsgAt: ago(20), lastRunEndedAt: ago(20) };
  const check = (c) => tri(c).triageReasons.filter((r) => r !== "上轮后有新活动");
  assert.deepEqual(check({ ...base, prHealth: [{ pr: "#1", latestAt: ago(10), headAt: ago(300), headReview: { state: "APPROVED" } }] }), ["#1 有新事件"]);
  // 审查中 45 分钟：截止时间（15 分钟前）落在两轮之间。
  assert.deepEqual(check({ ...base, prHealth: [{ pr: "#1", headAt: ago(300), checks: [{ name: "代码审查", state: "pending", at: ago(45) }] }] }), ["#1 代码审查 久未出结论"]);
  assert.deepEqual(check({ ...base, prHealth: [{ pr: "#1", headAt: ago(300), checks: [{ name: "代码审查", state: "pending", at: ago(200) }] }] }), ["#1 代码审查 久未出结论"]);
  assert.deepEqual(check({ ...base, prHealth: [{ pr: "#1", headAt: ago(45), checks: [] }] }), ["#1 有新事件", "#1 HEAD 无审查与检查"]);
  assert.deepEqual(check({ ...base, prHealth: [{ pr: "#1", headAt: ago(300), checks: [] }] }), ["#1 HEAD 无审查与检查"]);
});

test("#21 回归：代理已结束、旧 pending 无更新，连续两轮均有事", () => {
  const c = { status: "completed", lastMsgAt: ago(107), lastRunEndedAt: ago(107), prs: ["o/r#21:open"],
    prHealth: [{ pr: "#21", headAt: ago(900), checks: [{ name: "musiver/pr-check", state: "pending", at: ago(139) }] }] };
  for (const s of [ago(60), ago(10)]) {
    assert.deepEqual(tri(c, s).triageReasons, ["未结 PR 停驻超时", "#21 musiver/pr-check 久未出结论"]);
  }
  assert.equal(tri({ ...c, prHealth: [] }).triage, "hot"); // 仅关联信息也能触发。
  assert.deepEqual(tri({ ...c, prs: ["o/r#21:merged"], prHealth: [] }).triageReasons, ["PR 已合并未收结"]);
  assert.equal(tri({ ...c, prHealth: [], lastRunEndedAt: ago(5) }).triageReasons.includes("未结 PR 停驻超时"), false);
});

test("停驻阈值边界：未结 PR 到期才复核，成功检查不豁免未交付线程", () => {
  const c = { status: "completed", prs: ["o/r#1:open"], lastMsgAt: ago(59), lastRunEndedAt: ago(59) };
  assert.equal(tri(c, ago(10)).triage, "quiet");
  assert.deepEqual(tri({ ...c, lastMsgAt: ago(60), lastRunEndedAt: ago(60) }, ago(10)).triageReasons, ["未结 PR 停驻超时"]);
  assert.deepEqual(tri({ ...c, lastMsgAt: ago(120), lastRunEndedAt: ago(120),
    prHealth: [{ pr: "#1", checks: [{ name: "gate", state: "success", at: ago(120) }] }] }, ago(10)).triageReasons, ["未结 PR 停驻超时"]);
});

test("失败、待答请求、取证失败、久审、未消费结论都算有事", () => {
  assert.ok(tri({ status: "failed" }).triageReasons.includes("失败"));
  assert.ok(tri({ status: "completed", pendingRequestCount: 1 }).triageReasons.includes("待答请求"));
  assert.ok(tri({ status: "completed", incomplete: true }).triageReasons.includes("取证失败"));
  // 久审本身不叫醒；有别的变化时一并标出。
  assert.equal(tri({ status: "running", needsConvergenceAudit: true, recentToolCalls: 30, distinctRecentCommands: 12 }).triage, "quiet");
  assert.deepEqual(tri({ status: "completed", needsConvergenceAudit: true, lastMsgAt: ago(10) }).triageReasons, ["上轮后有新活动", "久审"]);
  assert.ok(tri({ status: "completed", prs: ["o/r#1:open(stale)"] }).triageReasons.includes("结论未消费"));
});

test("跨设备待交接：来源无新活动、来源设备未释放也每轮复核，销账后仍未 settle 照样有事", () => {
  const source = { status: "completed", lastMsgAt: ago(240), lastRunEndedAt: ago(240), prs: ["o/r#46:merged"], pendingHandoff: { targetEnvironmentId: "mini", blocker: "池 4/4" } };
  assert.deepEqual(tri(source).triageReasons, ["待交接未销账"]);
  // 目标 Mini 释放名额不会改变来源 MBP 的 deviceFreed，仍须被唤起。
  assert.equal(triageOf(source, { since: ago(20), thresholds, now: NOW, deviceFreed: false }).triage, "hot");
  assert.deepEqual(tri({ ...source, pendingHandoff: undefined }).triageReasons, ["PR 已合并未收结"]);
});

test("排队超时", () => {
  assert.deepEqual(tri({ status: "queued", lastRunEndedAt: ago(45) }).triageReasons, ["排队超时"]);
  assert.equal(tri({ status: "queued", lastRunEndedAt: ago(5) }).triage, "quiet");
});

test("等待资源：无变化时静默；设备空出名额或等待在两轮之间满时限才叫醒", () => {
  const base = { status: "completed", lastMsgAt: ago(200), lastRunEndedAt: ago(200), waitingResources: { at: ago(100) } };
  assert.deepEqual(tri(base).triageReasons, ["等待资源"]);
  assert.equal(tri(base).triage, "quiet");
  assert.deepEqual(triageOf(base, { since, thresholds, now: NOW, deviceFreed: true }).triageReasons, ["设备空出名额，资源可能已释放"]);
  const long = { ...base, waitingResources: { at: ago(200) } };
  assert.deepEqual(triageOf(long, { since, thresholds, now: NOW, resourceWakeHours: 3 }).triageReasons, ["等待资源已满 3 小时"]);
  assert.equal(triageOf({ ...base, waitingResources: { at: ago(400) } }, { since, thresholds, now: NOW, resourceWakeHours: 3 }).triage, "quiet");
});

test("后台进程随超时被杀：明确的 nohup 后台启动加超时输出才算", () => {
  const cmd = (text, at = ago(10)) => ({ type: "command_execution", text, updatedAt: at });
  const items = [
    cmd("$ cd /w && nohup pnpm pr-check > /tmp/a.log 2>&1 & echo \"pid $!\"\nCommand timed out", ago(30)),
    cmd("$ cd /w && pnpm test > /tmp/b.log 2>&1; echo exit=$?\nCommand timed out"),
    cmd("$ pnpm build &> /tmp/c.log\nCommand timed out after 30 seconds"),
    cmd("$ nohup sleep 9 > /tmp/d.log 2>&1 &\nExited with code 0"),
    { type: "dynamic_tool", text: "x & y\nCommand timed out" },
    cmd("$ cd /w && nohup pnpm pr-check > /tmp/e.log 2>&1 & echo started; sleep 240\nCommand timed out after 280000ms", ago(5)),
  ];
  const k = bgKillsOf(items);
  assert.equal(k.count, 2);
  assert.equal(k.lastAt, ago(5));
  assert.match(k.sample, /prcheck|pr-check/);
  assert.equal(bgKillsOf(items.slice(1, 5)), null);
});

test("cmd 顺序分隔、PowerShell 启动及字面量 & 不构成 POSIX 后台被杀证据", () => {
  const cmd = (line) => ({ type: "command_execution", text: `$ ${line}\nCommand timed out`, updatedAt: ago(10) });
  for (const line of [
    'cd /d C:\\work & node gate.mjs > gate.log 2>&1 & echo exit=%errorlevel%',
    'cmd /c "node gate.mjs & echo done"',
    'powershell -Command "Start-Process node -ArgumentList gate.mjs"',
    '& node gate.mjs',
    'echo "nohup node gate.mjs &"',
    "echo 'nohup node gate.mjs &'",
    'nohup node gate.mjs --label "a & b" > gate.log 2>&1',
    'nohup node gate.mjs \\&',
  ]) assert.equal(bgKillsOf([cmd(line)]), null, line);
  assert.equal(bgKillsOf([cmd('/usr/bin/nohup node gate.mjs > gate.log 2>&1 &')]).count, 1);
  // 兼容新版 t3_thread_read 的 commandInput / commandOutput 字段
  const structKill = bgKillsOf([
    { type: "command_execution", commandInput: "cd /w && nohup pnpm pr-check > /tmp/g.log 2>&1 &", commandOutput: "Command timed out after 300s", updatedAt: ago(3) },
  ]);
  assert.equal(structKill.count, 1);
  assert.match(structKill.sample, /pr-check/);
});

test("command_execution 抽取：支持新版 commandInput/commandOutput 并兼顾输入与输出预算", () => {
  const longCmd = "powershell -Command '" + "x".repeat(400) + "; node empty-worktree.mjs'";
  const out = "已删除 26/26 个顶层条目\n目录壳保留：D:\\t3\\worktrees\\demo\nDeleted branch t3code/fix\n.worktree-placeholder";
  const item = { type: "command_execution", commandInput: longCmd, commandOutput: out };
  assert.equal(commandInputOf(item), longCmd);
  const clipped = commandTextOf(item, 500);
  assert.match(clipped, /^\$ powershell -Command/);
  assert.match(clipped, /目录壳保留/);
  assert.match(clipped, /\.worktree-placeholder/);
  assert.equal(commandInputOf({ type: "command_execution", commandDescription: "Run cargo test" }), "Run cargo test");
});

test("后台进程随超时被杀：上一轮以来出现过就叫醒，在跑与停着都算", () => {
  const stopped = { status: "completed", lastMsgAt: ago(200), lastRunEndedAt: ago(200) };
  assert.deepEqual(tri({ ...stopped, bgKills: { count: 1, lastAt: ago(10) } }).triageReasons, ["后台进程随超时被杀"]);
  assert.equal(tri({ ...stopped, bgKills: { count: 3, lastAt: ago(120) } }).triage, "quiet");
  assert.deepEqual(tri({ status: "running", recentToolCalls: 30, distinctRecentCommands: 12, minutesSinceLastMessage: 10, bgKills: { count: 1, lastAt: ago(10) } }).triageReasons, ["后台进程随超时被杀"]);
});

test("线程状态表的复查时间只压住持续条件，新变化与全量照常叫醒", () => {
  const c = { status: "completed", lastMsgAt: ago(107), lastRunEndedAt: ago(107), prs: ["o/r#21:open"],
    prHealth: [{ pr: "#21", headAt: ago(900), checks: [{ name: "gate", state: "pending", at: ago(139) }] }] };
  const hold = { kind: "核验门禁", waitFor: "门禁结果", recheckAt: new Date(NOW + 30 * 60000).toISOString() };
  const held = triageOf(c, { since, thresholds, now: NOW, hold });
  assert.equal(held.triage, "quiet");
  assert.match(held.triageReasons[0], /^等待中：门禁结果/);
  assert.equal(triageOf(c, { since, thresholds, now: NOW, hold: { ...hold, recheckAt: ago(1) } }).triage, "hot", "到期重新复核");
  assert.deepEqual(triageOf({ ...c, lastMsgAt: ago(5) }, { since, thresholds, now: NOW, hold }).triageReasons, ["上轮后有新活动"]);
  assert.equal(triageOf(c, { since: null, thresholds, now: NOW, hold }).triage, "hot");
});

test("已合并未收结受复查时间压住；复查到期持续叫醒到重新研判", () => {
  const merged = { status: "completed", lastMsgAt: ago(600), lastRunEndedAt: ago(600), prs: ["o/r#239:merged(unwatched)"] };
  const hold = { kind: "closeout", waitFor: "来源回报可回收", recheckAt: new Date(NOW + 30 * 60000).toISOString() };
  assert.equal(triageOf(merged, { since, thresholds, now: NOW, hold }).triage, "quiet");
  const quiet = { status: "completed", lastMsgAt: ago(600), lastRunEndedAt: ago(600), prs: [] };
  const due = { ...hold, recheckAt: ago(5) };
  assert.deepEqual(triageOf(quiet, { since: ago(20), thresholds, now: NOW, hold: due }).triageReasons, ["复查到期：来源回报可回收"]);
  assert.equal(triageOf(quiet, { since: ago(2), thresholds, now: NOW, hold: due }).triage, "hot", "经过快照水位不等于已处理");
});

test("在跑线程优先按实质活动时间 lastActivityAt 判沉默，避免活跃干活被误报", () => {
  const activeCmd = { status: "running", recentToolCalls: 20, distinctRecentCommands: 10, minutesSinceLastMessage: 120, lastActivityAt: NOW - 5 * 60000 };
  assert.equal(tri(activeCmd).triage, "quiet");
  const trulySilent = { ...activeCmd, lastActivityAt: NOW - 61 * 60000 };
  assert.deepEqual(tri(trulySilent).triageReasons, ["消息沉默"]);
  const unknownTail = { status: "running", recentToolCalls: 20, distinctRecentCommands: 10, minutesSinceLastMessage: 90 };
  assert.deepEqual(tri(unknownTail).triageReasons, ["消息沉默"], "缺 lastActivityAt 时回退消息沉默");
});

test("待交接精细分诊：就绪待建线/等待中可压制，目标进展/异常/目标池空出立即叫醒", () => {
  const hold = { kind: "handoff", waitFor: "等空位或接手", recheckAt: new Date(NOW + 120 * 60000).toISOString() };
  const base = { status: "completed", lastMsgAt: ago(120), lastRunEndedAt: ago(120), prs: ["o/r#1:merged"] };
  // 已写 launch 或 candidates 等待 dispatch-queue 自动建线：有 hold 时静默
  const queued = { ...base, pendingHandoff: { targetEnvironmentId: "pc", launch: { projectId: "p", title: "t", message: "m" } } };
  assert.equal(triageOf(queued, { since, thresholds, now: NOW, hold }).triage, "quiet");
  const queuedMulti = { ...base, pendingHandoff: { candidates: [{ targetEnvironmentId: "pc", launch: { projectId: "p", title: "t", message: "m" } }] } };
  assert.equal(triageOf(queuedMulti, { since, thresholds, now: NOW, hold }).triage, "quiet");
  for (const entry of [queued, queuedMulti]) {
    assert.deepEqual(triageOf({ ...entry, needsPredecessor: true }, { since, thresholds, now: NOW, hold }).triageReasons, ["待核前序交付"]);
  }
  // 等用户决定：有 hold 时静默（由报告直接呈报 needsUser）
  const ask = { ...base, pendingHandoff: { targetEnvironmentId: "pc", needsUser: "生产授权" } };
  assert.equal(triageOf(ask, { since, thresholds, now: NOW, hold }).triage, "quiet");
  // 未写 launch 的阻塞交接：目标池未空出时压制，目标仓库池空出时立即叫醒
  const blocked = { ...base, pendingHandoff: { targetEnvironmentId: "pc", blocker: "池满" } };
  assert.equal(triageOf(blocked, { since, thresholds, now: NOW, hold }).triage, "quiet");
  assert.deepEqual(triageOf({ ...blocked, handoffTargetPoolReady: true }, { since, thresholds, now: NOW, hold }).triageReasons, ["交接目标池有空位"]);
  // 已建线：刚启动无实质工作时压制；出现工作活动、失败或排队超时立即叫醒
  const launched = { ...base, pendingHandoff: { targetEnvironmentId: "pc", launchedThreadLink: "t3-thread://v2/pc/t2" } };
  assert.equal(triageOf({ ...launched, handoffTarget: { status: "running", hasWorkActivity: false } }, { since, thresholds, now: NOW, hold }).triage, "quiet");
  assert.deepEqual(triageOf({ ...launched, handoffTarget: { status: "running", hasWorkActivity: true } }, { since, thresholds, now: NOW, hold }).triageReasons, ["交接目标已有进展"]);
  assert.deepEqual(triageOf({ ...launched, handoffTarget: { status: "failed", hasWorkActivity: false } }, { since, thresholds, now: NOW, hold }).triageReasons, ["交接目标异常"]);
  assert.deepEqual(triageOf({ ...launched, handoffTarget: { status: "queued", queuedSince: ago(45), hasWorkActivity: false } }, { since, thresholds, now: NOW, hold }).triageReasons, ["交接目标排队超时"]);
});

test("交回前已有的失败审查或冲突在增量轮仍需研判", () => {
  for (const h of [{ headReview: { state: "REQUEST_CHANGES" } }, { headReview: { state: "CHANGES_REQUESTED" } }, { checks: [{ state: "failure", at: ago(120) }] }, { mergeable: "Conflicting" }, { mergeable: "DIRTY" }]) {
    const result = tri({ status: "completed", lastRunEndedAt: since, prHealth: [{ ...h, latestAt: ago(120) }] });
    assert.ok(result.triageReasons.includes("PR 门禁未通过"));
  }
});

test("收尾候选缺监听进入研判，明确等待时压住持续原因", () => {
  const c = { scope: "pr-closeout", status: "completed", needsWatch: true, prHealth: [{ headReview: { state: "REQUEST_CHANGES" } }] };
  assert.ok(tri(c).triageReasons.includes("待核监听"));
  assert.equal(triageOf(c, { since, thresholds, now: NOW, hold: { recheckAt: ago(-5) } }).triage, "quiet");
});
