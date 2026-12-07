# 收尾之后：交接与 settle

命中「PR 已合并、`$pr-finish` 已跑完」、线程带 `pendingHandoff`，或输入条目是 `handoff` 时读这一篇。

## 待交接队列

交接完成的界限是**目标线程实际接手**。队列存在巡检状态文件的 `pendingHandoffs`，按来源环境＋线程去重；空位与建线由 dispatch-queue 负责：带 `launch` 的项在目标设备同池有空位时建线并回写 `launchedThreadLink`，每条就绪交接只占一个名额，剩余空位照常派新题。等前置或设备的项只记阻塞原因，留队等待；带 `needsUser` 的项不建线、不占池，只进报告「需要你决定」。研判只管入账、验收与销账。

- **入账**：决定交接后在研判结果写 `handoff`，字段：`sourceEnvironmentId`、`sourceThreadId`、`sourceLink`、`targetEnvironmentId`、`canonicalKey`（仓库身份）、`task`、`handoffRef`（可重读的收尾消息或提示词位置）、`waitingSince`（收尾时间，ISO）、`blocker`（当前阻塞或待验证项）、`needsUser`（只有等用户授权或辨认时写：所缺输入、选项与默认）、`launch`（只给现在就能执行的段写，按下文「有提示词时」组装；有 `needsUser` 时不写）。更新已有项时原样带上 `launchedThreadLink`，最初的 `waitingSince` 自动保留。
- **每轮复核**：已建线的项读目标线程：实际接手（回读到目标线程针对该段的命令、改动或验证活动）才写 `handoffResolve`，再按「结案门槛」处理来源；准备失败或排队未启动按 [工作树准备失败](recovery.md#工作树准备失败) 处理，保留队列。未建线的项核 `blocker`、`needsUser` 是否仍成立：授权已到就去掉 `needsUser` 并补 `launch`；仍缺授权的保持原样，不补 `launch`。
- **销账**：`handoffResolve: { sourceEnvironmentId, sourceThreadId, outcome: "accepted" | "cancelled", evidenceRef }`，`evidenceRef` 指实际接手活动或来源撤销后续段的原文位置。launch 成功只是已建线，接手前保留。

**完成标准**：每个队列项都有本轮结果：仍阻塞（写明阻塞）、已建待接手，或有证据销账。

## 交付关联核对

本轮读到 PR 合并或收尾汇报、线程却没有 PR 关联时，先从原任务与汇报核对 PR URL、仓库及归属，加 `link_pull_request` 调用恢复关联，再核验收、交接与 settle；证据不够则保留线程并列缺口。标题含 PR 号只作线索。

## 有无交接

对照 `$pr-finish` 的交接汇报与原任务首条消息或关联 issue。后到的审查唤醒摘要只说明 PR 状态，不能替代交接汇报。回收单独核对：来源已报告按约定清空并只留目录壳时，`worktreePath` 仍在不代表回收未完成。

- **按任务归属分流**：原需求明确必交的后续段入队，只剩发布类操作的按 [SKILL.md「发布择时」](../SKILL.md#权限边界) 收口，不入队；审查遗留、架构或体验等独立建议交 t3-dispatch 准入评估，不占交接队列。
- 写了「无后续段」，且任务书也没有后续段：没有交接。
- 列了条目但未区分必交与独立建议，或没写有无后续段：发消息请来源按原任务区分，必交段给完整交接提示词、来源依据及目标设备，否则写「无后续段」；来源本轮不 settle。

## 有提示词时

1. **定目标环境**：交接写了设备名就用；只写技术栈时查来源仓库文档的设备分工换算成设备；都没有就留在来源环境。设备不确定时本轮不交接、来源不 settle，需要用户辨认设备时写 `needsUser`。
2. **查重**：在目标环境用 `t3_thread_search` 搜 PR 号和来源线程 id，已有线程接过这段就不入账，直接验收它。
3. **写 `launch`**：
   - `projectId`：目标环境 `t3_project_list`（翻完分页）里 `repositoryIdentity.canonicalKey` 与来源仓库一致的项目；
   - `title`：按 [命名](naming.md)，用该项目以往标题的语言和写法；
   - `message`：原样贴交接提示词，开头的斜杠命令保留在第一行，末尾另起一行写 `> 交接自 <来源线程 link>`。多段接力只建第一段，末尾再加 `> 后续：合并后按同一提示词换新 PR 号交接给 <下一台设备>`。
   - `verificationOnly: true`：只采集或复核证据、无需实现改动的段才标记；更新待建线项时按同一交付范围保留标记。

**编排提醒由建线脚本负责**：默认补 `/t3-orchestrator`；已有该命令就保留，已有其他首行命令就在正文补提醒。标记 `verificationOnly: true` 时原样发送。研判只写交付范围和证据，不在 `message` 另补提醒。

收尾汇报里的遗留事项写进 `summary`，注明归属与去向（独立候选、用户撤销依据或必交段接手线程）。

## 结案门槛

对每个 `t3_thread_organize(action:"settle")`，在该决策写 `closeout: { outcome, evidenceRef, deviceRef }`。引用指向可回读的消息或活动位置；缺任一项，本轮只核验、交接或等待。

- `outcome: "no-followup"`：原任务与交付回执均证明已无必交后续段；`evidenceRef` 指向两处依据（无 PR 时用任务完成回执）。
- `outcome: "accepted"`：`evidenceRef` 指向对应后续段实际接手活动。提示词已写、已建线或 run 已启动不是接手。仍在队列时同时为该来源写同结论、同证据的 `handoffResolve`。
- `outcome: "cancelled"` 或 `"release-deferred"`：`evidenceRef` 指向明确撤销依据，或来源已按「发布择时」回报的证据；仍在队列时 `handoffResolve` 用 `cancelled`，引用同一份证据。
- `deviceRef` 指向下节核实的设备状态。设备释放消息与交接证据互不替代。

### settle 前核设备锁

每条待 settle 的线程都适用，包括无 PR、无工作树、交接已接手和恢复后要收结的旧线程。

1. 先看研判输入预取的 `deviceCheck`（或跑一次 `patrol-evidence.mjs --thread <id>@<env> --devices`）。只采信能对应到目标线程的状态：目标线程成功执行 `device_list` 且 `open: []`，回读后无新的或在途 `device_open`。巡检线程的 `device_list` 只列自己的会话；严禁对 `statev2.sqlite` 做 `LIKE '%...%'` 模糊扫描。
2. 有占用或拿不到当前状态时，把 `settle` 调用替换为发给目标线程的 `【巡检】` 消息，主动作原为 `settle` 时改成 `send`。请目标线程执行 `device_list`，按 `hostId`、`deviceId` 用 `device_close` 关闭自己持有的会话（Simlock 和 EAS Simulator 用 `shutdown: true` 归还租约或结束云会话），再执行 `device_list` 并回报 `open` 及释放失败项。`waitFor` 写「目标线程设备锁已释放」，按本轮巡检间隔设 `recheckMinutes`。
3. 回读目标线程的设备状态或工具结果，确认它已无设备会话和待释放租约，再执行 `settle`。释放消息已发送或 run 已启动时继续保留线程。复核仍有占用或无法验证时，记录设备、错误及恢复条件，按研判的幂等与升级规则处理。
