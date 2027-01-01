# 巡检执行协议

`<P>=<技能目录>/scripts`，`<t3-dispatch>` 同级，产物放在本轮私有目录 `$DIR`。整轮在 `schedule.everyMinutes` 内收口，超时记「研判未完成」/「补货未完成」留待下轮。

## 0. 前提
每轮新会话；状态 `~/.config/bstack/state/t3-patrol.json`，上轮发言读「【巡检】」，延迟工具用 `tool_search`。配置只读（默认 [config.defaults.json](config.defaults.json)，覆写 `~/.config/bstack/t3-patrol.json`，schedule 见 [setup.md](setup.md)）。

## 1. 开局
巡检线程直接使用 Pi（`pi`），用自身 Shell 和 T3 MCP 会话执行所有巡检脚本，逐步核对退出码与回执。不得委派辅助线程代跑。

从 `t3_thread_list.currentThreadId` 取本线程 ID，缺失时核对当前线程与配置的 `schedule.boundThreadId`，无法确认则只读取证。将确认的 ID 设为 `SELF`。跨 Shell 调用时重新设置同一 `SELF` 和 `DIR`。

`: "${SELF:?}" && DIR=$(mktemp -d) && printf '%s\n' "$DIR" && node <P>/patrol-round.mjs start --self "$SELF" --dir "$DIR" > "$DIR/pack.json"`。记录标准输出中的目录路径，成功后读取 `$DIR/pack.json`（退出码 2 表示 Shell 缺 MCP 会话，按下文兼容处理；派活启用时同步将各仓已关闭仍为 `todo`/`in_progress` 的 Fast Ship 问题置 `done`，`dry-run` 只查）。若 `watch.pending` 非空，主线程直接用自身原生 `watch_pull_request`（传入 `environmentId`、`threadId`、`url`）逐条代挂并记入回报。以返回的 `dir` 为 `$DIR`，后续 review/run/finish 必传 `--dir "$DIR"`；`modelSelection` 仅用于实现、交接与恢复；warnings→「例行复核」（含「设备对照」走 [设备对照](snapshot.md#设备对照)），errors→「阻塞」，不可达或出错先核影响范围和可恢复性，留下复查条件，继续可用环境。

### 开局续查

派活启用时，每轮用 `dispatch.refill[].resume` 作续查清单，结合 `dispatch.free` 和当前可达环境核实断点。紧急故障、待决策项和到期 PR 门禁优先。开局最多用本轮时长的 10% 按[补货规则](../../t3-dispatch/references/refill.md#续查待核项)推进一批，优先处理恢复后可查或能填补空位的项。完成一项即写回，到时转常规研判。第 5 步从断点继续。

### Shell 缺少 MCP 会话

仅用当前线程的原生 T3 工具 `t3_environment_links`、`t3_thread_list`、`t3_thread_read` 按 [快照](snapshot.md) 和 [研判](judge.md) 只读取证，遵守[权限边界](../SKILL.md#权限边界)并按环境报告异常与漏查项。没有脚本快照、容量和状态校验时不直接执行写操作或派活，列出未执行步骤及缺少的 MCP 会话。不要读取或转存其他线程的凭据。

## 2. 主代理研判

研判和补货均由主代理直接完成，不委派、不留后台任务。按 [研判](judge.md) 逐批读 `judge[].file`，优先使用预取证据，逐条覆盖并写入对应 `out`。仅提交完整批次给 review，临近时限记录未完成批次，预留审批、执行和记账时间。无批次也继续后续流程。

## 3. 审批

`node <P>/patrol-round.mjs review --dir "$DIR" <已产出 out…>`，核对 `$DIR/decisions.json` 与待发全文。可直接修改并留理由。补查发现的漏项按同一格式和权限纳入审批。时限内优先补齐缺失决策，超时列出断点。

- 核目标归属和授权。仅维护线程按[维护授权](judge.md#仅维护线程)查迟到审查时间、基线归因和交回证据。越权动作移除，确需用户决定的写 `needsUser`。
- 合看快照和本轮新增、更新的交接，按[目标端前序](handoff.md#目标端前序)逐端核依赖，未就绪写 `launch.waitFor`。无序多端由出队按空位决定。纳管线缺交接提示词请来源补齐。
- 结案前读完整收尾，按[结案门槛](handoff.md#结案门槛)核来源问题、工作树留壳和设备锁。缺证先补读，`issueReview` 或远端缺证按[跨环境核单](handoff.md#跨环境核单)回写依据。确有未做项才发指令，同一目标合成一条。

## 4. 执行

`pr-closeout` 的缺监听由主代理在审批后处理。仅对 `prEvidence` 已核实、仍需等待事件的本线 PR，回读 `list_thread_pull_requests` 确认仍直接关联、open 且未监听，按 `needsWatchUrls` 中对应 URL 调用原生 `watch_pull_request`，回读监听状态并记入回报。

`node <P>/patrol-round.mjs run --dir "$DIR"`（工具超时给 300 秒）。settle 仅走 run。设备核验被拦先用原回执重判，证齐本轮改 settle。其他失败查[恢复](recovery.md)。

中断后按原目录核 `results` 与目标活动。已送达补录回执，投递不明记失败留查。只对确认未执行且已补救的项置 `results[i]=null` 重跑一次，保留调用顺序和成功回执，不重做 review。每条调用有回执再派活。区分有 messageId 或 runId 的投递、running 的启动和有产物证据的完成。

## 5. 补货、派活与 6. 记账汇报
派活启用时，主代理按 [补货](../../t3-dispatch/SKILL.md#2-补货) 逐仓处理 `dispatch.refill[].brief`，开局满载的仓也核新 Bug，清单失败先补查。预留容量复核、出队和记账时间，余时不足即停，报告已入库结果、跳过原因、失败和续查断点。补货未完成仍按现有题库走下列流程。

有同档调序时，按[出队](../../t3-dispatch/SKILL.md#3-出队)将清单写入本轮 `$DIR/order.json`，出队时带上 `--order "$DIR/order.json"`。

`dispatch.enabled` 假或固定模型额度未恢复→暂缓建线记原因，直跑 finish（无 `--dispatch`）。否则分步执行，每步核对回执后再继续。

1. 刷新容量。运行 `node <P>/patrol-snapshot.mjs --capacity-only --self "${SELF:?}" > "${DIR:?}/capacity.json"`。
2. **出队前读回容量文件**。仅当命令成功、JSON 有效、`unreachable`、`environmentsFile.missing/unlisted/errors` 和 `config.errors` 均为空，且 `environments` 非空、逐一覆盖全部配置环境、每项无 `error` 且有有效 `capacity`，才执行第 3 步。否则报告缺口并直接执行第 4 步。退出码 0 本身不能证明环境齐全。
3. 运行 `node <t3-dispatch>/scripts/dispatch-queue.mjs --capacity "$DIR/capacity.json" --patrol > "$DIR/dispatch.json"`，有调序清单时追加上述 `--order` 参数。出队异常先核回执，不盲重发。
4. 运行 `node <P>/patrol-round.mjs finish --dir "$DIR" > "$DIR/report.md"`。仅当本轮已执行出队且结果为有效 JSON 时追加 `--dispatch "$DIR/dispatch.json"`。

按 [出队结果](../../t3-dispatch/SKILL.md#出队结果) 转述 idle.reason（分列交接等待与新题未派）与 deviceGaps。以 `$DIR/report.md` 回复：「需要你决定」写缺输入/选项/默认/依据；「阻塞」写证据/补救/下责任方/可观察恢复条件（仅需用户操作移「需要你决定」）；照实留未测/豁免/审查者缺席/仅启动。核对回执：交接/派出有 link/回读/错误，余池有原因，finish 生成本轮 generatedAt 并推进 snapshotAt。
