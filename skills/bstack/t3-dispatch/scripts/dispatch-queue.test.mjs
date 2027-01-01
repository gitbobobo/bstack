import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { consumed, freshnessOf, idleOf, launchHandoff, launchOf, queuePlan, refillCheck } from "./dispatch-queue.mjs";

import { putHandoff, resolveHandoff } from "../../t3-patrol/scripts/patrol-state.mjs";

const MUS = "host/o/mus";
const TMA = "host/o/tma";
const NOW = Date.parse("2026-11-02T00:00:00Z");
const config = { limits: { perRun: 5, perDay: 0 }, stock: { maxAgeHours: 72 }, repos: [{ repo: MUS }, { repo: TMA }] };
const environments = { pc: { environmentId: "e-pc" }, mini: { environmentId: "e-mini" } };
// MUS 与 TMA 同在 heavy 池时共享空位。
const env = (id, free, poolByRepo = { [MUS]: "heavy", [TMA]: "general" }) => ({
  environmentId: id, alias: id.slice(2),
  projects: [{ id: `${id}-mus`, canonicalKey: MUS }, { id: `${id}-tma`, canonicalKey: TMA }],
  capacity: { freeByRepo: { [MUS]: free[0], [TMA]: free[1] }, poolByRepo },
});
const entry = (id, extra = {}) => ({ id, ref: `INT-${id}`, title: `题 ${id}`, state: "ready", deferredBy: "capacity", scope: "s", reason: "r", nextCheck: "n",
  checkedAt: new Date(NOW - 3600000).toISOString(), issueUpdatedAt: "2026-11-01T00:00:00Z", source: { head: "h", paths: ["p"] }, devices: ["pc"], evidenceRefs: ["e"], ...extra });
const plan = (over) => queuePlan({ capacity: { environments: [env("e-pc", [1, 1])] }, config, environments, pool: { repos: {} }, ledger: [], now: NOW, ...over });

const relay = (id, title, extra = {}) => ({
  canonicalKey: MUS, sourceEnvironmentId: "src", sourceThreadId: id, sourceLink: "source-" + id,
  waitingSince: new Date(NOW + id * 1000).toISOString(), task: title, handoffRef: "merged", blocker: "排队",
  targetEnvironmentId: "e-pc", launch: { title, projectId: "e-pc-mus", message: title }, ...extra,
});

test("首版与修订从不同来源同时交接：同目标有两空位也只派一条，独立端仍可接", () => {
  const base = relay("1", "INT-12 首版");
  const edit = relay("2", "INT-12 新反馈");
  const pc = env("e-pc", [3, 0]);
  const candidates = [edit, { targetEnvironmentId: "e-mini", launch: { ...edit.launch, projectId: "e-mini-mus" } }];
  const handoffs = [{ ...edit, candidates }, base, relay("3", "INT-13 其他需求")];
  const result = (free) => plan({ capacity: { environments: [pc, env("e-mini", [free, 0])] }, handoffs });
  const p = result(0);
  assert.deepEqual(p.handoffPlan.filter(x => x.slot).map(x => x.handoff.sourceThreadId), ["1", "3"]);
  assert.match(p.handoffPlan[1].blocked, /同需求同目标已有前序/);
  const alternative = result(1).handoffPlan[1];
  assert.equal(alternative.slot.environmentId, "e-mini");
  assert.match(alternative.handoff.launch.message, /后续建线前须复核.*source-1/);
});

test("修订先排队时 waitFor 让首版先行；接手销账后仍须匹配最近目标和证据", () => {
  const base = relay("2", "INT-12 首版");
  const edit = relay("1", "不同标题", { issueRef: "int-12" });
  edit.launch.waitFor = "首版合入";
  const p = plan({ handoffs: [base, edit] });
  assert.match(p.handoffPlan[0].blocked, /首版合入/);
  assert.ok(p.handoffPlan[1].slot);
  delete edit.launch.waitFor;
  const state = {};
  putHandoff(state, { ...base, launchedThreadLink: "t3-thread://v2/e-pc/base" });
  const next = () => plan({ handoffs: [...state.pendingHandoffs, edit], managedThreads: state.managedThreads }).handoffPlan[0];
  assert.match(next().blocked, /已有前序/);
  resolveHandoff(state, { ...base, outcome: "accepted", evidenceRef: "已开始工作" });
  assert.match(next().blocked, /待核前序交付.*base/);
  edit.launch.after = { threadId: "old", evidenceRef: "merged #1" };
  assert.ok(next().blocked);
  edit.launch.after = { threadId: "base", evidenceRef: "" };
  assert.throws(() => putHandoff(state, edit), /evidenceRef/);
  edit.launch.after.evidenceRef = "merged #2";
  assert.ok(next().slot);
});

test("巡检出队固定用 DeepSeek medium，独立出队保留派活配置", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "dispatch-model-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const model = { instanceId: "claudeAgent", model: "test-model" };
  writeFileSync(join(dir, "t3-dispatch.json"), JSON.stringify({ mode: "auto", model, repos: [{ repo: MUS, source: "fast-ship" }] }));
  const capacity = join(dir, "capacity.json");
  const generatedAt = new Date().toISOString();
  writeFileSync(capacity, JSON.stringify({ generatedAt, config: { schedule: { everyMinutes: 60 } }, environments: [] }));
  writeFileSync(join(dir, "snapshot.json"), JSON.stringify({ generatedAt }));
  writeFileSync(join(dir, "refill-check.json"), JSON.stringify({ generatedAt, checkpoints: [] }));
  const run = (...args) => {
    const script = fileURLToPath(new URL("./dispatch-queue.mjs", import.meta.url));
    const result = spawnSync(process.execPath, [script, "--capacity", capacity, "--dry-run", ...args], {
      env: { ...process.env, BSTACK_CONFIG_DIR: dir }, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout).modelSelection;
  };
  assert.deepEqual(run("--patrol", "--dir", dir), { instanceId: "claudeAgent", model: "deepseek-v4.1-flash", options: { effort: "medium" } });
  assert.equal(run("--user").model, model.model);
});

test("按题库顺序出队，各仓库轮流，空位与 perRun 封顶", () => {
  const p = plan({ capacity: { environments: [env("e-pc", [2, 1])] },
    pool: { repos: { [MUS]: [entry("1"), entry("2"), entry("3")], [TMA]: [entry("9")] } } });
  assert.deepEqual(p.picks.map((x) => x.entry.id), ["1", "9", "2"]);
  assert.equal(p.picks[1].projectId, "e-pc-tma");
  const capped = plan({ config: { ...config, limits: { perRun: 1, perDay: 0 } }, pool: { repos: { [MUS]: [entry("1")], [TMA]: [entry("9")] } } });
  assert.equal(capped.picks.length, 1);
});

test("余位区分无启用仓库、不适配、预算，预算外不查来源", () => {
  const capacity = { environments: [env("e-pc", [2, 2])] };
  const cfg = { ...config, repos: [{ repo: MUS }, { repo: TMA, devices: ["mini"] }], limits: { perRun: 1, perDay: 0 } };
  const pool = { repos: { [MUS]: [entry("1"), entry("2")] } };
  const checked = [];
  const reasons = (p) => Object.fromEntries(idleOf(p).map((s) => [s.pool, s.reason]));
  assert.deepEqual(reasons(plan({ capacity, config: cfg, pool, check: (e) => (checked.push(e.id), { ok: true }) })),
    { heavy: "派活预算用尽，仍有待复核题目", general: "无启用的派活仓库" });
  assert.deepEqual(checked, ["1"]);
  assert.equal(reasons(plan({ capacity, config: cfg, pool: { repos: { [MUS]: [entry("3", { devices: ["mini"] })] } } })).heavy, "当前 ready 库存无适配题目");
  assert.equal(reasons(plan({ capacity, config: cfg, pool, handoffs: [{ canonicalKey: MUS, targetEnvironmentId: "e-pc" }] })).heavy, "派活预算用尽，仍有待复核题目");
});

test("待交接建线默认补编排入口，保留已有首行命令和接力原文", async () => {
  const android = "## 后续段（必交）：Android 迁移到能力位入口\n\n迁移 Kotlin 调用并补 FFI 回归。\n\n> 交接自 <t3-thread://v2/mbp/swift>";
  const swift = "在 MBP 实施 Swift 确认框。\n\n> 交接自 <t3-thread://v2/pc/desktop>\n> 后续：合并后交接给 Windows 设备";
  const verify = "只补端到端证据截图，不改代码。";
  const other = "/skill:pr-finish\r\n" + swift.replaceAll("\n", "\r\n");
  const reminder = "请先加载并按 `t3-orchestrator` 技能执行；小任务直接做。";
  const withReminder = "/skill:pr-finish\r\n\r\n" + reminder + "\r\n\r\n" + swift.replaceAll("\n", "\r\n");
  const model = { instanceId: "claudeAgent", model: "example" };
  for (const [message, verificationOnly, expected] of [
    [android, undefined, `/t3-orchestrator\n\n${android}`],
    [swift, undefined, `/t3-orchestrator\n\n${swift}`],
    [`/t3-orchestrator\n${swift}`, undefined, `/t3-orchestrator\n${swift}`],
    [`/skill:t3-orchestrator\n${swift}`, undefined, `/skill:t3-orchestrator\n${swift}`],
    [verify, true, null],
    [other, undefined, withReminder],
    [withReminder, undefined, withReminder],
  ]) {
    const launch = { projectId: "e-mini-mus", title: "交接", message, ...(verificationOnly ? { verificationOnly } : {}) };
    const result = await launchHandoff({ canonicalKey: MUS, sourceEnvironmentId: "e-pc", sourceThreadId: "old", targetEnvironmentId: "e-mini", launch }, model, config, async (tool, input) => {
      assert.equal(tool, "t3_thread_launch");
      if (verificationOnly) {
        assert.ok(input.message.startsWith(verify));
        assert.match(input.message, /不开 PR.*t3_thread_send.*environmentId=e-pc，threadId=old/);
      } else assert.equal(input.message, expected);
      assert.equal(input.clientRequestId, "t3-patrol-handoff-old");
      assert.equal(input.projectId, launch.projectId);
      assert.equal(input.modelSelection, model);
      assert.equal(Object.hasOwn(input, "verificationOnly"), false);
      return { threadId: "new", link: "<new>" };
    });
    assert.deepEqual(result, { threadId: "new", link: "<new>" });
    assert.equal(launch.message, message, "不改写队列原文");
  }
});

test("同池每轮只空一席：按上次成功派活轮换，归档、认领失败和其他仓派活不重置顺序", () => {
  const capacity = { environments: [env("e-pc", [1, 1], { [MUS]: "heavy", [TMA]: "heavy" })] };
  const pool = { repos: { [MUS]: [entry("1"), entry("2")], [TMA]: [entry("3"), entry("4")] } };
  const ledger = [];
  const record = (repo, id, event) => ledger.push({ repo, id, event, at: new Date(NOW - 10000 + ledger.length).toISOString() });
  const pick = () => plan({ capacity, pool, ledger }).picks.map((p) => p.entry.id);
  assert.deepEqual(pick(), ["1"]);
  record(MUS, "1", "launched");
  record(MUS, "1", "retired");
  pool.repos[MUS].shift();
  record(TMA, "3", "claimed");
  record(TMA, "3", "released");
  record("host/o/other", "5", "launched");
  assert.deepEqual(pick(), ["3"]);
  record(TMA, "3", "launched");
  assert.deepEqual(pick(), ["2"]);
  record(MUS, "2", "launched");
  pool.repos[MUS].push(entry("6"));
  assert.deepEqual(pick(), ["4"]);
});

test("同池仓库共享空位；过期、在派与设备不适配的题目跳过", () => {
  const shared = { [MUS]: "heavy", [TMA]: "heavy" };
  const p = plan({ capacity: { environments: [env("e-pc", [1, 1], shared)] }, pool: { repos: { [MUS]: [entry("1")], [TMA]: [entry("9")] } } });
  assert.equal(p.picks.length, 1);
  const q = plan({
    ledger: [
      { at: new Date(NOW).toISOString(), event: "launched", repo: MUS, id: "2" },
      { at: new Date(NOW).toISOString(), event: "claimed", repo: MUS, id: "5" },
    ],
    pool: { repos: { [MUS]: [entry("1", { checkedAt: "2026-10-01T00:00:00Z" }), entry("2"), entry("3", { devices: ["mini"] }), entry("5"), entry("4")] } },
  });
  assert.deepEqual(q.picks.map((x) => x.entry.id), ["4"]);
});

test("待交接优先占同池空位；剩余名额可派新题", () => {
  const h = (id, extra = {}) => ({ sourceThreadId: id, sourceLink: `<${id}>`, targetEnvironmentId: "e-pc", canonicalKey: MUS, waitingSince: "2026-11-01T00:00:00Z", ...extra });
  const p = plan({ handoffs: [h("a", { launch: { projectId: "e-pc-mus", title: "t", message: "m" } })], pool: { repos: { [MUS]: [entry("1")], [TMA]: [entry("9")] } } });
  assert.ok(p.handoffPlan[0].slot);
  assert.deepEqual(p.picks.map((x) => x.entry.id), ["9"], "heavy 被交接占用，general 照派");
  const waiting = plan({ handoffs: [h("b")], capacity: { environments: [env("e-pc", [2, 0])] }, pool: { repos: { [MUS]: [entry("1")] } } });
  assert.match(waiting.handoffPlan[0].blocked, /launch/);
  assert.equal(waiting.picks.length, 1);
  assert.equal(waiting.handoffPlan[0].target, "pc/heavy");
  const mixed = plan({ capacity: { environments: [env("e-pc", [3, 0])] },
    handoffs: [h("waiting", { blocker: "等设备验证" }), h("ready", { launch: p.handoffPlan[0].handoff.launch })],
    pool: { repos: { [MUS]: [entry("1"), entry("2"), entry("3")] } } });
  assert.equal(mixed.handoffPlan[0].blocked, "等设备验证");
  assert.deepEqual(mixed.picks.map((x) => x.entry.id), ["1", "2"]);
  const done = plan({ handoffs: [h("c", { launchedThreadLink: "x" })], pool: { repos: { [MUS]: [entry("1")] } } });
  assert.equal(done.picks.length, 1, "已建线的交接不再占池");
  const auth = plan({ handoffs: [h("d", { needsUser: "生产部署授权", launch: { projectId: "e-pc-mus", title: "t", message: "m" } })], pool: { repos: { [MUS]: [entry("1")] } } });
  assert.ok(!auth.handoffPlan[0].slot, "等用户授权的交接即使有 launch 也不建线");
  assert.match(auth.handoffPlan[0].blocked, /授权/);
  assert.equal(auth.picks.length, 1, "等用户授权的交接不占池");
  const wrongProj = plan({ handoffs: [h("e", { launch: { projectId: "wrong-proj", title: "t", message: "m" } })], pool: { repos: { [MUS]: [entry("1")] } } });
  assert.ok(!wrongProj.handoffPlan[0].slot, "launch.projectId 与目标仓库项目不一致不得建线");
  assert.match(wrongProj.handoffPlan[0].blocked, /projectId/);
});

test("出队前复核：不通过的题目不占空位，按 drop 与 recheck 分开", () => {
  const verdict = { "1": { drop: "问题已 closed" }, "2": { recheck: "有更新" } };
  const p = plan({ pool: { repos: { [MUS]: [entry("1"), entry("2"), entry("3")] } }, check: (e) => verdict[e.id] ?? { ok: true } });
  assert.deepEqual(p.picks.map((x) => x.entry.id), ["3"]);
  assert.deepEqual([p.dropped[0].id, p.recheck[0].id], ["1", "2"]);
});

test("freshnessOf：关闭、出 PR、离开准入、暂缓移出；正文更新转重核", () => {
  const e = entry("1");
  const ok = { state: "open", status: "todo", prs: 0, labels: [], updatedAt: e.issueUpdatedAt };
  const cfg = { statuses: ["unset", "todo"] };
  assert.deepEqual(freshnessOf(e, ok, cfg), { ok: true });
  assert.ok(freshnessOf(e, { ...ok, state: "closed" }, cfg).drop);
  assert.ok(freshnessOf(e, { ...ok, prs: 1 }, cfg).drop);
  assert.ok(freshnessOf(e, { ...ok, status: "done" }, cfg).drop);
  assert.ok(freshnessOf(e, { ...ok, labels: ["bstack:defer"] }, cfg).drop);
  assert.ok(freshnessOf(e, { ...ok, updatedAt: "2026-11-01T05:00:00Z" }, cfg).recheck);
  assert.ok(freshnessOf({ ...e, issueUpdatedAt: null }, ok, cfg).recheck);
});

test("派出计划带合并问题与线程标题；已建线、重复或被认领的题目移出题库", () => {
  const l = launchOf({ repo: MUS, entry: entry("1", { mergeIds: ["7"], threadTitle: "INT-1 主题" }), environmentId: "e-pc", projectId: "p" });
  assert.deepEqual([l.ids, l.title], [["1", "7"], "INT-1 主题"]);
  assert.ok(consumed({ threadId: "t", pending: "x" }) && consumed({ duplicate: {} }) && consumed({ error: "主问题认领失败：x" }));
  assert.ok(!consumed({ error: "建线程失败：x" }));
});

test("无序多目标交接：动态挑选空闲候选（余位多者优先），自动附其余候选到后续提示，全满时阻塞", () => {
  const cand = (id, label) => ({ targetEnvironmentId: id, label, launch: { projectId: `${id}-mus`, title: `交接-${label}`, message: "交接正文" } });
  const multi = {
    sourceThreadId: "src-1", sourceLink: "<src-1>", canonicalKey: MUS, waitingSince: "2026-11-01T00:00:00Z",
    candidates: [cand("e-mini", "Mac mini"), cand("e-pc", "PC"), cand("e-mbp", "MBP")],
  };
  const cap = { environments: [env("e-mini", [0, 0]), env("e-pc", [2, 0]), env("e-mbp", [1, 0])] };
  const p = plan({ capacity: cap, handoffs: [multi], pool: { repos: { [MUS]: [entry("1")] } } });
  assert.equal(p.handoffPlan.length, 1);
  assert.equal(p.handoffPlan[0].target, "pc/heavy");
  assert.equal(p.handoffPlan[0].handoff.targetEnvironmentId, "e-pc");
  assert.match(p.handoffPlan[0].handoff.launch.message, /> 后续：合并后按同一提示词换新 PR 号交接给 Mac mini、MBP（顺序不限，空闲设备优先）$/);
  assert.equal(p.picks.length, 1, "同一交接一次只占 1 个名额，同池余位继续派新题");
  assert.equal(p.slots.find((s) => s.environmentId === "e-mbp").used, 0, "未选中的候选设备不占名额");
  const verification = multi.candidates.map(c => ({ ...c, launch: { ...c.launch, verificationOnly: true } }));
  const verifyPlan = plan({ capacity: cap, handoffs: [{ ...multi, candidates: verification }] });
  assert.match(verifyPlan.handoffPlan[0].handoff.launch.message, /> 后续：回传验收结果后交接给 Mac mini、MBP/);
  // 两台候选均满载时阻塞并列明原因，不占池。
  const full = plan({ capacity: { environments: [env("e-mini", [0, 0]), env("e-pc", [0, 0]), env("e-mbp", [0, 0])] }, handoffs: [multi] });
  assert.ok(!full.handoffPlan[0].slot);
  assert.match(full.handoffPlan[0].blocked, /候选均不可建线/);
  assert.match(full.handoffPlan[0].blocked, /mini\/heavy 没有空位/);
  assert.match(full.handoffPlan[0].blocked, /pc\/heavy 没有空位/);
  // 剩 2 台挑 1 台后，后续提示只含未选中的 1 台且不加“顺序不限”。
  const two = { ...multi, candidates: [cand("e-mini", "Mac mini"), cand("e-pc", "PC")] };
  const p2 = plan({ capacity: { environments: [env("e-mini", [0, 0]), env("e-pc", [1, 0])] }, handoffs: [two] });
  assert.equal(p2.handoffPlan[0].handoff.targetEnvironmentId, "e-pc");
  assert.match(p2.handoffPlan[0].handoff.launch.message, /> 后续：合并后按同一提示词换新 PR 号交接给 Mac mini$/);
});

test("本轮优先项跨仓排序，重复、过期、未准入和来源失效项不能抢位", () => {
  const capacity = { environments: [env("e-pc", [2, 2], { [MUS]: "heavy", [TMA]: "heavy" })] };
  const pool = { repos: { [MUS]: [entry("a")], [TMA]: [entry("b"), entry("c"), entry("d"), entry("old", { checkedAt: "2020-01-01" }), entry("pending", { state: "pending" })] } };
  const order = ["missing", "pending", "old", "d", "c", "c"].map(id => ({ repo: TMA, id, reason: "解除依赖" }));
  const check = e => e.id === "d" ? { drop: "已解决" } : { ok: true };
  const result = plan({ capacity, pool, order, check });
  assert.deepEqual(result.picks.map(p => p.entry.id), ["c", "a"]);
  assert.equal(result.picks[0].priorityReason, "解除依赖");
  assert.deepEqual(result.dropped.map(e => e.id), ["d"]);
  assert.deepEqual(plan({ capacity, pool, order, handoffs: [relay("1", "先交接")], check }).picks.map(p => p.entry.id), ["c"]);
  assert.throws(() => plan({ order: [{}] }), /优先项/);
});

test("跨仓先派所有适配 Bug，用户标记仅在同类内优先，手动调序也受限", () => {
  const capacity = { environments: [env("e-pc", [4, 4], { [MUS]: "heavy", [TMA]: "heavy" })] };
  const pool = { repos: {
    [MUS]: [entry("feature", { priority: true, title: "错误提示文案", bug: false }), entry("normal")],
    [TMA]: [entry("legacy", { title: "启动崩溃" }), entry("bug", { bug: true, priority: true }), entry("other", { bug: true }), entry("unfit", { bug: true, devices: ["mini"] })],
  } };
  const order = [{ repo: MUS, id: "feature", reason: "用户优先" }];
  assert.deepEqual(plan({ capacity, pool, order }).picks.map(p => p.entry.id), ["bug", "legacy", "other", "feature"]);
});

test("跨档多设备任务给单设备任务留位，调序兼容大写仓库名", () => {
  const capacity = { environments: [env("e-pc", [1, 0]), env("e-mini", [1, 0])] };
  const pool = { repos: { [MUS]: [entry("pc", { bug: true }), entry("both", { bug: true, priority: true, devices: ["pc", "mini"] })] } };
  const order = [{ repo: MUS.toUpperCase(), id: "both", reason: "阻塞" }];
  const { picks } = plan({ capacity, pool, order });
  assert.deepEqual(picks.map(p => [p.entry.id, p.alias]), [["both", "mini"], ["pc", "pc"]]);
  assert.equal(picks[0].priorityReason, "阻塞");
});

test("多平台 Bug 保护独占 Bug 的最后一席，不受另一端标优功能积压干扰", () => {
  const pool = { repos: { [MUS]: [
    entry("both", { bug: true, priority: true, devices: ["pc", "mini"] }),
    entry("pc", { bug: true }),
    ...["a", "b"].map(id => entry(id, { devices: ["mini"], bug: false, priority: true })),
  ] } };
  const picks = free => plan({ capacity: { environments: [env("e-pc", [free, 0]), env("e-mini", [1, 0])] }, pool }).picks.map(p => [p.entry.id, p.alias]);
  assert.deepEqual(picks(1), [["both", "mini"], ["pc", "pc"]]);
  assert.deepEqual(picks(2), [["both", "pc"], ["pc", "pc"], ["a", "mini"]]);
});

test("续查按交接和派活后的余位核验，受仓库设备、派活额度和实际截止时间约束", () => {
  const capacity = { generatedAt: new Date(NOW).toISOString(), config: { schedule: { everyMinutes: 60 } },
    environments: [env("e-pc", [2, 1]), env("e-mini", [0, 1])] };
  const pending = entry("old", { state: "pending", deferredBy: "evidence" });
  const round = { generatedAt: capacity.generatedAt, checkpoints: [{ repo: MUS, ...pending }] };
  const check = (extra = {}, now = NOW) => {
    const input = { capacity, config, environments, pool: { repos: { [MUS]: [pending, entry("ready")] } }, ...extra };
    return refillCheck({ round, ...input, plan: plan(input), now });
  };
  assert.equal(check().status, "retry");
  assert.equal(check({ handoffs: [relay("1", "交接")] }).status, "complete");
  assert.equal(check({ config: { ...config, limits: { perRun: 1, perDay: 0 } } }).status, "complete");
  assert.equal(check({ config: { ...config, repos: [{ repo: MUS, devices: ["mini"] }] } }).status, "complete");
  assert.equal(check({}, NOW + 55 * 60000 - 1).status, "retry");
  assert.equal(check({}, NOW + 55 * 60000).status, "cutoff");
  assert.throws(() => check({ capacity: { ...capacity, generatedAt: "2020-01-01" } }), /早于开局/);
});

test("巡检漏查拒绝出队和记账，补齐本轮证据后可重试，未占用其他池", t => {
  const dir = mkdtempSync(join(tmpdir(), "patrol-refill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "state"));
  const write = (file, data) => writeFileSync(join(dir, file), JSON.stringify(data));
  const pending = entry("2590", { state: "pending", deferredBy: "evidence" });
  const full = { ...pending, id: "2591", ref: "INT-2591", devices: ["mini"] };
  const generatedAt = new Date(Date.now() - 240000).toISOString();
  const capacity = { generatedAt, config: { schedule: { everyMinutes: 60 } },
    environments: [env("e-pc", [1, 1]), env("e-mini", [0, 1])] };
  write("capacity.json", capacity);
  write("snapshot.json", capacity);
  write("environments.json", { environments });
  write("t3-dispatch.json", { mode: "auto", repos: [{ repo: MUS, source: "fast-ship" }] });
  write("refill-check.json", { generatedAt, checkpoints: [pending, full].map(e => ({ ...e, repo: MUS })) });
  const run = (file, ...args) => spawnSync(process.execPath, [fileURLToPath(new URL(file, import.meta.url)), ...args],
    { env: { ...process.env, BSTACK_CONFIG_DIR: dir }, encoding: "utf8" });
  const queue = patch => {
    write("state/t3-dispatch-candidates.json", { version: 1, repos: { [MUS]: [{ ...pending, ...patch }, full] } });
    const result = run("./dispatch-queue.mjs", "--capacity", join(dir, "capacity.json"), "--patrol", "--dir", dir, "--dry-run");
    writeFileSync(join(dir, "dispatch.json"), result.stdout);
    return result;
  };
  const finish = () => run("../../t3-patrol/scripts/patrol-round.mjs", "finish", "--dir", dir, "--dispatch", join(dir, "dispatch.json"));
  const noBaseline = run("./dispatch-queue.mjs", "--capacity", join(dir, "capacity.json"), "--patrol", "--dir", join(dir, "state"), "--dry-run");
  assert.notEqual(noBaseline.status, 0);
  assert.match(noBaseline.stderr, /refill-check/);
  const first = queue({});
  assert.equal(first.status, 3, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).refillCheck.remaining.map(x => x.ref), ["INT-2590"]);
  assert.match(finish().stderr, /续查未通过/);
  const skip = arg => run("../../t3-patrol/scripts/patrol-round.mjs", "finish", "--dir", dir, "--skip-dispatch", arg);
  assert.equal(skip("额度：x").status, 1);
  assert.equal(skip("capacity").status, 1);
  assert.equal(existsSync(join(dir, "state/t3-patrol.json")), false);
  const checkedAt = new Date().toISOString();
  assert.equal(queue({ checkedAt }).status, 3);
  assert.equal(queue({ checkedAt, evidenceRefs: [" e "] }).status, 3);
  assert.equal(queue({ evidenceRefs: ["新证据"] }).status, 3);
  const retry = queue({ checkedAt, evidenceRefs: ["本轮查重回执"] });
  assert.equal(retry.status, 0, retry.stderr);
  const done = finish();
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stdout, /已续查 INT-2590.*本轮查重回执/);
  assert.ok(existsSync(join(dir, "state/t3-patrol.json")));
});

test("开局待核改为就绪、复核失败或无依据移除，都不能占用续查回执", () => {
  const generatedAt = new Date(NOW - 60000).toISOString();
  const capacity = { generatedAt, config: { schedule: { everyMinutes: 60 } }, environments: [env("e-pc", [2, 1])] };
  const old = { ...entry("old"), state: "pending", repo: MUS };
  const round = { generatedAt, checkpoints: [old] };
  const check = (entries, result = { ok: true }, removals = []) => {
    const input = { capacity, config, environments, pool: { repos: { [MUS]: entries } }, check: () => result };
    return refillCheck({ ...input, round, plan: plan(input), now: NOW, removals });
  };
  const ready = [entry("old")];
  assert.equal(check(ready).status, "complete");
  assert.equal(check(ready, { drop: "已关闭" }).status, "complete");
  assert.equal(check(ready, { error: "来源复核失败" }).status, "retry");
  assert.equal(check(ready, { recheck: "更新" }).remaining[0].reason, "更新");
  assert.equal(check([entry("old", { checkedAt: "2020-01-01" })]).status, "retry");
  assert.equal(check([]).status, "retry");
  assert.equal(check([], {}, [{ ...old, checkedAt: generatedAt, evidenceRefs: ["来源已关闭"] }]).status, "complete");
});

test("收窄到满载设备，核实依据后放行就绪项，不能只靠移除空闲设备跳过续查", () => {
  const generatedAt = new Date(NOW).toISOString();
  const capacity = { generatedAt, config: { schedule: { everyMinutes: 60 } },
    environments: [env("e-pc", [1, 0]), env("e-mini", [0, 0])] };
  const old = entry("old", { repo: MUS, state: "pending", devices: ["pc", "mini"] });
  const round = { generatedAt, checkpoints: [old] };
  const check = extra => {
    const current = entry("old", { devices: ["mini"], checkedAt: generatedAt, ...extra });
    const input = { capacity, config, environments, pool: { repos: { [MUS]: [current] } } };
    return refillCheck({ ...input, round, plan: plan(input), now: NOW });
  };
  assert.equal(check({}).status, "retry");
  assert.equal(check({ state: "pending" }).status, "retry");
  const verified = check({ evidenceRefs: ["仓库分工核实只支持 mini"] });
  assert.equal(verified.status, "complete");
  assert.equal(verified.reviewed[0].state, "ready");
});

test("待核项扩展到空闲设备后按最新设备范围检查", () => {
  const generatedAt = new Date(NOW).toISOString();
  const capacity = { generatedAt, config: { schedule: { everyMinutes: 60 } },
    environments: [env("e-pc", [1, 0]), env("e-mini", [0, 0])] };
  const old = entry("old", { repo: MUS, state: "pending", devices: ["mini"] });
  const round = { generatedAt, checkpoints: [old] };
  const pool = { repos: { [MUS]: [{ ...old, devices: ["mini", "pc"] }] } };
  const result = refillCheck({ capacity, config, environments, pool, round, plan: plan({ capacity, pool }), now: NOW });
  assert.equal(result.status, "retry");
  assert.deepEqual(result.remaining[0].devices, ["pc"]);
});
