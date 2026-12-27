# 巡检研判

主代理在研判阶段只读取证：读输入 JSON，逐条定主动作与调用，直接写 JSON 数组到 `<out>`（禁写操作与生成脚本）。

## 预算与边界
- 默认不跑命令；缺早先消息/排队全文每条最多 1 次 `commands.evidence`（设备锁 `--devices`），仍缺记「证据不足」取 `none`。
- 仅用输入、context 与 `commands.evidence`；禁读源码/文档/statev2.sqlite/脚本，禁跑 patrol-snapshot/git/fj/gh。summary/blocker/waitFor 各 ≤150 字（结论+出处+恢复条件）。
- 授权依 [权限边界](../SKILL.md#权限边界)：maintenance 仅按第 2 节维护，恢复原样用 `maintenanceRecoveryMessage` 并填 `recoveryEvidence`；纳管交付越界（合他人 PR/删数据/动生产/直推主分支）写 `needsUser`。

## 1. 判据
- **PR（prHealth）**：HEAD pending 或 headAt 后无结论未超 `reviewWaitMinutes` = 审查在途；`(stale)` 或 `failChecks` 非空且停 = 未处理结论；HEAD 审查与检查全 success = 已收敛；`(health-unavailable)` 见 [核不到 PR 实况](snapshot.md#核不到-pr-实况)。
- **进展**：仅活跃 run 近期有实质进展取 `none`；已停的看最后实质回复，跳过未启动就取消的排队通知。
- **交接目标**：`handoffTarget.hasWorkActivity` 仅唤醒，[纯验收](handoff.md#纯验收)须证原线程收到结果，实施段须 tail 证本段命令/改动/验证，才 `handoffResolve`+`closeout(outcome:"accepted")`。
- **结案**：待 settle、缺收尾证据或拟发核验指令，按 [结案门槛](handoff.md#结案门槛) 区分补读与补做；Fast Ship 询问关单或仅关闭被拒，按 PR 关联与工作流回读判定，不进 `idle-question`；缺证或同步失败按[跨环境核单](handoff.md#跨环境核单) 写 `issueReview`。

## 2. 选主动作
先按 [命名](naming.md) 核命名（可与主动作并列）。**迟到审查优先**：maintenance 的 `lateReview` 先核原任务要求跟进复审、本线同 HEAD 已交回、失败审查晚于交回且未处理、用户未叫停。证齐写 `reviewEvidence`（授权出处、HEAD、交回与失败时间），`send` 原样发 `maintenanceReviewMessage` 后止；冲突不妨碍复核。否则写明缺项与恢复条件。

**交回收尾**：maintenance 的 `openPrIdle`/`baselineReview` 与纳管停驻 open PR 先核本线归属、当前 HEAD 审查通过、无 blocker、完整回复已交回待合并。「跟进到收敛」「合并需授权」属交回；用户明确暂停或禁止合并则保留。
- 检查通过 → `send` 原样发 `maintenanceFinishMessage`。
- 仅基线失败 → `baselineEvidence` 写 HEAD、逐项失败出处和目标分支对照，证实与本次改动无关才发同一指令。收尾负责同步基线、重跑门禁；不能凭自称无关放行。

未命中交回时，maintenance 依次判：
先走 A，排除故障后再核 `mergedIdle`/`pendingHandoff`：读完整收尾（截断用 `commands.evidence` 补读）；有提示词与下一站或已在队走 [交接](handoff.md)，接手后按 `accepted`、明确无后续按 `no-followup` 走结案门槛。未收尾、缺交接提示词或存疑取 `none` 设 `recheckMinutes`，止此。

纳管交付按 B→C 首命中。

### A. 故障恢复
failed/interrupted/非用户 cancelled/queued 超 `queuedMinutes`/running 久无活动 → [恢复](recovery.md)，`kind:"recovery"`。

### B. 收敛与进展
- `convergence`：审计未落地/blocker 复发/修法反转 → [收敛](convergence.md)
- `budget`：`convergenceAudit` 且 `convergenceResendHours` 内未发 → 核未关闭级别：仅非 blocker 停修、逐条回复走 `$pr-finish`，不要等我确认
- `bgkill`：`triageReasons` 含「后台进程随超时被杀」→ 在跑先 interrupt，附 `bgKills.sample`/次数，改 harness 后台重启并更正归因
- `stall`：反复同命令/失败签名无新输出 → interrupt 附证据，先查因再做可验证下步
- `none`：活跃 run 近期有实质活动 → 不打扰

### C. 等待、决策与收尾
- `release-defer`：必交仅剩部署/发布/分发/通知用户 → 按[发布择时](../SKILL.md#权限边界)记录；令来源线补挂合并 PR、置 `done` 并回读，Fast Ship 保留开关状态
- `waiver`：缺人工/截图/实体设备验收或问豁免 → 授权审查+自动化替代，写豁免/替代证据/未测项，核余项收尾（非 needsUser）
- `finish`（PR 已合并）：核原任务与收尾汇报，有必交按 [交接](handoff.md) 写 `handoff`；其余走结案门槛，一条消息列齐 `$pr-finish` 剩余项。
- `resource`：停在「【等待资源】」→ 分诊含释放或满时限按 t3-orchestrator 重查；否则 `none`
- `decision`：产品决策 → 原任务有口径直答；可选改进保原行为记独立建议收尾；仅原任务必需写 `needsUser`
- `authorize`：原任务覆盖授权 →「同意，按原任务继续，后续同类步骤不用再问」
- `leftovers`：遗留未分必交/建议或只列范围缺交接提示词 → 令来源补各必交段（提示词+目标设备+有序/无序）与独立建议（t3-dispatch），不写 `needsUser`；无必交写「无后续段」收尾
- `tech`：方案/范围/PR 归属/轮次耗尽 → `pr-review-loop` + `route.mjs advisor` 定案实施
- `link-pr`：等审查未关联 PR → `link_pull_request`+`watch_pull_request` 重读继续
- `review-result`：未处理结论且停 → 写 HEAD/出处，重读按 `pr-review-loop` 继续
- `review-timeout`：pending 超 `reviewWaitMinutes` → 核 HEAD 检查与重试上限，达放弃记「审查者缺席」再核收尾
- `finish`（已收敛无缺项）→ 原样发 `maintenanceFinishMessage`
- `verify-bg`：未结 PR 停驻超时/门禁无结论 → 有进展 `none`；否则核日志/退出码/进程/锁与下次唤醒
- `none`：审查在途未超时/等已入账交接 → 写 `waitFor`（排队/阻塞交接 `recheckMinutes:180`）
- `closeout`：无 PR 或已合并无收尾汇报但自称完成 → 核原任务硬条件，走结案门槛。
- `idle-question`：停超 `idleQuestionMinutes` 在问且余不适用 → `needsUser`（选项/默认/依据）
- `push`：open 自称等待不合上表 → 指明未完步骤推继续；无法定下步记 `blocker`

## 3. 幂等
距上条「【巡检】」无进展：未满 `resendCooldownMinutes` 取 `none`；同 `hold.kind` 连发 3 次停发记 `blocker`。

## 4. 输出格式
JSON 数组，项：`{environmentId,threadId,link,title,kind,action,summary,calls?,waitFor?,recheckMinutes?}`（`recheckMinutes` 默认 60，排队/阻塞交接 180）。
- `action`：`send|interrupt|settle|rename|handoff|report|none`；`calls` 放 `{tool,args}`（带 environmentId/threadId）：`t3_thread_send(mode:"auto",message:"【巡检】…")`、`t3_thread_update(action:"rename",title)`、`t3_thread_organize(action:"settle")`、`t3_thread_interrupt`、`t3_thread_configure`；消息代用户口吻，防挂起加「不要等我确认」。
- 首版、反馈修订或验收交接按[目标端前序](handoff.md#目标端前序)核依赖。单目标和候选的 `launch` 均可带 `waitFor` 或 `after:{threadId,evidenceRef}`。
- 按需可选：`recoveryEvidence`（maintenance 恢复必填：run/时间/无暂停证据）、`needsUser`、`blocker`、`handoff:{sourceEnvironmentId,sourceThreadId,sourceLink,canonicalKey,issueRef?,task,handoffRef,waitingSince,blocker,needsUser?,targetEnvironmentId?,launch?:{projectId,title,message,verificationOnly?},candidates?:[{targetEnvironmentId,label?,launch:{projectId,title,message,verificationOnly?}}]}`（`targetEnvironmentId` 与 `candidates` 至少填其一）、`handoffResolve:{sourceEnvironmentId,sourceThreadId,outcome:"accepted"|"cancelled",evidenceRef}`、`closeout:{outcome:"no-followup"|"accepted"|"cancelled"|"release-deferred",evidenceRef,deviceRef}`（settle 必填）。
- 完成：全覆盖、合法 JSON 写 `<out>`、非 none 带出处、无探索命令。
