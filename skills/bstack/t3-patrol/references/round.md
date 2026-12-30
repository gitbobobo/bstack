# 巡检执行协议

`<P>=<技能目录>/scripts`，`<t3-dispatch>` 同级，产物 `/tmp/t3-patrol/`。整轮在 `schedule.everyMinutes` 内收口，超时记「研判未完成」/「补货未完成」留待下轮。

## 0. 前提
每轮新会话；状态 `~/.config/bstack/state/t3-patrol.json`，上轮发言读「【巡检】」，延迟工具用 `tool_search`。配置只读（默认 [config.defaults.json](config.defaults.json)，覆写 `~/.config/bstack/t3-patrol.json`，schedule 见 [setup.md](setup.md)）。

## 1. 开局
Claude Code 先用当前线程的 Shell 运行脚本，核对退出码和回执。会话缺失按「Shell 缺少 MCP 会话」走定时任务指定的辅助通道或只读降级，不读取/转存其他线程凭据，不向未指定线程借用授权。

`node <P>/patrol-round.mjs start > /tmp/t3-patrol-pack.json`（缺 currentThreadId 补 `--self <id>`；退出码 2 表示 Shell 缺 MCP 会话，按下文兼容处理；派活启用时同步将各仓已关闭仍为 `todo`/`in_progress` 的 Fast Ship 问题置 `done`，`dry-run` 只查）。若 `watch.pending` 非空（例如辅助子代理会话不提供 `watch_pull_request`），主线程直接用自身原生 `watch_pull_request`（传入 `environmentId`、`threadId`、`url`）逐条代挂并记入回报。以返回的 `dir` 为 `$DIR`，后续 review/run/finish 必传 `--dir "$DIR"`；`modelSelection` 仅用于实现、交接与恢复；warnings→「例行复核」（含「设备对照」走 [设备对照](snapshot.md#设备对照)），errors→「阻塞」，不可达或出错先核影响范围和可恢复性，留下复查条件，继续可用环境。

### Shell 缺少 MCP 会话

- **已指定本机 Shell 辅助代理**（定时任务或用户已明确指定目标代理及模型）：主线程仍独立负责全部研判、补货、审批（`review`）、四环境容量核实、`finish` 与汇报；仅将需要 T3 MCP 会话的单步脚本命令（`start --self <巡检线程 id>`、`patrol-evidence`、主线程审批后的 `run --dir`、`--capacity-only --self <巡检线程 id>`、核实四环境容量后的 `dispatch-queue --patrol [--order "$DIR/order.json"]`）按阶段委托该指定辅助用其自身会话执行一次，返回退出码与文件路径（禁止辅助改决策、自行重试、再派人或转交凭据）。该分阶段委托属于本次已授权巡检的执行通道，**不视为跨线程复用授权**；指定辅助收到巡检主线程的单步脚本委托后，确认命令限定在上述阶段且无凭据转交即可直接执行，勿以「跨线程复用授权」拒签。
- **未指定辅助或辅助不可用**：用当前线程的原生 T3 工具 `t3_environment_links`、`t3_thread_list`、`t3_thread_read` 按 [快照](snapshot.md) 和 [研判](judge.md) 只读取证，遵守[权限边界](../SKILL.md#权限边界)并按环境报告异常与漏查项。没有脚本快照、容量和状态校验时不直接执行写操作或派活，列出未执行步骤及缺少的 MCP 会话。不要读取或转存其他线程的凭据。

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

有同档调序时，按[出队](../../t3-dispatch/SKILL.md#3-出队)将清单写入本轮 `$DIR/order.json`，辅助通道执行出队时也带上 `--order "$DIR/order.json"`。

`dispatch.enabled` 假或固定模型额度未恢复→暂缓建线记原因，直跑 finish（无 `--dispatch`）。否则桥接模式逐条执行下方命令中的三步，分别使用 read（容量）、write（出队）、普通 Shell（finish）。容量失败或环境缺失不派活，出队失败照常 finish，仅在 dispatch.json 有效时传 --dispatch。普通模式按下列命令执行，auto 直接出队。
```bash
C="$DIR/capacity.json"; Q="$DIR/dispatch.json"
(
  set --
  if node <P>/patrol-snapshot.mjs --capacity-only >"$C"; then
    if test -f "$DIR/order.json"; then set -- --order "$DIR/order.json"; fi
    node <t3-dispatch>/scripts/dispatch-queue.mjs --capacity "$C" --patrol "$@" >"$Q" || echo "出队异常，核对回执" >&2
    set --
    if node -e 'JSON.parse(require("fs").readFileSync(process.argv[1]))' "$Q" 2>/dev/null; then set -- --dispatch "$Q"; fi
  fi
  node <P>/patrol-round.mjs finish --dir "$DIR" "$@" >"$DIR/report.md"
)
```
按 [出队结果](../../t3-dispatch/SKILL.md#出队结果) 转述 idle.reason（分列交接等待与新题未派）与 deviceGaps。以 `$DIR/report.md` 回复：「需要你决定」写缺输入/选项/默认/依据；「阻塞」写证据/补救/下责任方/可观察恢复条件（仅需用户操作移「需要你决定」）；照实留未测/豁免/审查者缺席/仅启动。核对回执：交接/派出有 link/回读/错误，余池有原因，finish 生成本轮 generatedAt 并推进 snapshotAt。
