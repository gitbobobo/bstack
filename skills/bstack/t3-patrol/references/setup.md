---
config: t3-patrol.json
version: 1
---

# t3-patrol 初始化

bstack-setup 调用，写 `environments.json`、`t3-patrol.json` 并配定时任务（默认见 [config.defaults.json](config.defaults.json)）。前提：常驻巡检线程（`schedule_task` 绑当前线程）、宿主常开、可达全环境、用 `t3_thread_configure` 核实巡检线程的 `instanceId` 为 `pi`，再验证该线程的 Shell 能访问 T3 MCP。

## 1. 认设备写 `environments.json`
`t3_environment_links` + [设备对照](snapshot.md#设备对照) 辨设备 → 拟别名（pc/mac-mini/linux/mbp）确认 → 合并写 `{version:1,environments:{<alias>:{environmentId,device,os}}}`（留旧项，os 取 windows/macos/linux；不可达问留，不存在确认删）。

## 2. 验快照通道
`DIR=$(mktemp -d) && printf '%s\n' "$DIR" && node <t3-patrol>/scripts/patrol-snapshot.mjs --self <threadId> > "$DIR/snapshot.json"`
exit 0 且 `environmentsFile` 无 unlisted/missing/errors（exit 2 参见巡检降级流程）。配完池重跑核 `capacity.device`/`config.warnings` 空/`freeByRepo`。

## 3. 询问偏好
按默认分组问（答「默认」跳）：
- **容量 `capacity`**：heavy/general 仅活跃线占。列 `t3_project_list` 写 `projects:[{repo,pool}]`（完整 `canonicalKey`，未配归 general）；问 `devices:[{device,pools:{heavy,general}}]` 与本机 `minFreeDiskGB`。
- **其余**：`thresholds`/`subagents.judgeBatch`（仅控制每批输入条数）/`triage`/`convergenceAudit`/`schedule.everyMinutes`（≥1）。
- **派活**：未配 `t3-dispatch.json` 走 [t3-dispatch 初始化](../../t3-dispatch/references/setup.md)，mode 先 `dry-run`（不派 `off`）。

## 4. 写配置并试跑
`node <t3-patrol>/scripts/patrol-config.mjs`（exit 0 无 warnings）→ 试跑[执行协议](round.md) 1–3（只列 review 不 run）+ `dispatch-queue.mjs --patrol --dir "$DIR" --dry-run` 过目，异议回第 3 步。

## 5. 定时任务
`list_scheduled_tasks` 按 `scheduledTaskId` 或 `t3-patrol` 查：绑当前线→`schedule_task(scheduledTaskId)` 仅改变化项（显式保留 `freshSession:true`）；绑他线→确认新建停旧（`enabled:false`）；无→新建 `{title:"T3 巡检",prompt:"使用 t3-patrol 技能巡检。",schedule:{type:"interval",everyMs:everyMinutes*60000},bindToCurrentThread:true,freshSession:true}`（提示词仅留此句）。回写 `scheduledTaskId`/`boundThreadId`/宿主 `environmentId` 到 schedule 并报 `nextRunAt`；回读 `enabled:true`、`freshSession:true`、绑当前线、间隔一致。
