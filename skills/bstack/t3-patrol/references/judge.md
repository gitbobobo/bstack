# 巡检研判

只读子代理：读输入 JSON，逐条定主动作与调用，直接写 JSON 数组到 `<out>`（禁写操作与生成脚本）。

## 预算与边界
- 默认不跑命令；缺早先消息/排队全文每条最多 1 次 `commands.evidence`（设备锁 `--devices`），仍缺记「证据不足」取 `none`。
- 仅用输入、context 与 `commands.evidence`；禁读源码/文档/statev2.sqlite/脚本，禁跑 patrol-snapshot/git/fj/gh。summary/blocker/waitFor 各 ≤150 字（结论+出处+恢复条件）。
- 授权依 [权限边界](../SKILL.md#权限边界)：maintenance 仅做命名、有证据故障恢复（消息原样用 `maintenanceRecoveryMessage`，必填 `recoveryEvidence`）、已收敛 PR 收尾（`openPrIdle`：核 `prHealth` 与完整最新回复确认本线 PR 已收敛且代理交回待合并，原样发 `maintenanceFinishMessage`）与已合并收尾（`mergedIdle`/`pendingHandoff`：读完整收尾，给出明确下一站与交接提示词的走 [交接](handoff.md) 入队，目标接手或确认无后续项时核来源 issue 完成态（`no-followup` 且带来源 issue 时）、工作树留壳与设备锁后 `settle`——缺来源 issue 完成确认原样发 `maintenanceIssueCloseoutMessage`，缺工作树留壳原样发 `maintenanceCleanupMessage`，仅缺设备锁原样发 `maintenanceDeviceCheckMessage`；未收尾、缺交接提示词或存疑取 `none`，不改代码/推 PR）；纳管交付越界（合他人 PR/删数据/动生产/直推主分支）写 `needsUser`。

## 1. 判据
- **PR（prHealth）**：HEAD pending 或 headAt 后无结论未超 `reviewWaitMinutes` = 审查在途；`(stale)` 或 `failChecks` 非空且停 = 未处理结论；HEAD 审查与检查全 success = 已收敛；`(health-unavailable)` 见 [核不到 PR 实况](snapshot.md#核不到-pr-实况)。
- **进展**：`lastActivityAt`/`evidence.activity` 最新非 user/reasoning 近期有实质进展 = `none`。
- **交接目标**：`handoffTarget.hasWorkActivity` 仅唤醒，须 tail 证本段命令/改动/验证才 `handoffResolve`+`closeout(outcome:"accepted")`。
- **设备锁（settle 必填）**：`deviceCheck.verified` 为真填 `closeout.deviceRef=deviceCheck.evidenceRef`；否则 `action:"send"` 按 [结案门槛](handoff.md#结案门槛) 令目标释放回报，waitFor「目标线程设备锁已释放」。

## 2. 选主动作
先按 [命名](naming.md) 核命名（rename 主动作 `none`）；maintenance 遇 `openPrIdle` 优先核 `prHealth` 与完整最新回复，确认本线 PR 已收敛且代理交回待合并（如撤销残留排队通知致 `cancelled` 也属已交回而非故障）→原样发 `maintenanceFinishMessage`（`action:"send"`）；否则走 A，再核 `mergedIdle`/`pendingHandoff`（`mergedIdle` 仅表示 PR 已合并且空闲，必须读完整收尾，若消息含 `…[截断` 先用 `commands.evidence` 补读全文）：已有 `pendingHandoff` 按 [交接](handoff.md) 复核目标接手→`handoffResolve`+核工作树留壳与设备锁 `settle(outcome:"accepted")`（缺留壳发 `maintenanceCleanupMessage`，仅缺设备锁发 `maintenanceDeviceCheckMessage`）；已合并且收尾给出明确下一站与交接提示词→走 [交接](handoff.md) 写 `handoff`（`action:"handoff"`）；已合并且完整收尾确认无后续项→任务带来源 issue 且未确认已置 `done` 发 `maintenanceIssueCloseoutMessage`，未留壳（含保留待 GC）发 `maintenanceCleanupMessage`，已留壳且 `deviceCheck.verified` 为真 `settle(outcome:"no-followup")`，否则发 `maintenanceDeviceCheckMessage`；其余取 `none` 并设 `recheckMinutes`，止此。纳管交付按 B→C 首命中。

### A. 故障恢复
failed/interrupted/非用户 cancelled/queued 超 `queuedMinutes`/running 久无活动 → [恢复](recovery.md)，`kind:"recovery"`。

### B. 收敛与进展
- `convergence`：审计未落地/blocker 复发/修法反转 → [收敛](convergence.md)
- `budget`：`convergenceAudit` 且 `convergenceResendHours` 内未发 → 核未关闭级别：仅非 blocker 停修、逐条回复走 `$pr-finish`，不要等我确认
- `bgkill`：`triageReasons` 含「后台进程随超时被杀」→ 在跑先 interrupt，附 `bgKills.sample`/次数，改 harness 后台重启并更正归因
- `stall`：反复同命令/失败签名无新输出 → interrupt 附证据，先查因再做可验证下步
- `none`：活跃 run 近期有实质活动 → 不打扰

### C. 等待、决策与收尾
- `release-defer`：必交仅剩部署/发布/分发/通知用户 → 令来源 issue 写「发布由用户择时进行」及未做操作、关单并置工作流 `done` 回读后回报，回读走结案门槛
- `waiver`：缺人工/截图/实体设备验收或问豁免 → 授权审查+自动化替代，写豁免/替代证据/未测项，核余项收尾（非 needsUser）
- `finish`（PR 已合并）：核原任务与收尾汇报；缺项（含带来源 issue 却未确认置 `done`）发「使用 `$pr-finish` 技能处理缺项并回报」；有必交写 `handoff`（`context.environments` 取 projectId，`context.openThreads` 查重，复杂交接见 [交接](handoff.md)）；无后续段、已确认来源 issue 完成态（如有）且已留壳走 closeout（缺项按 [结案门槛](handoff.md#结案门槛) 发对应核验，不取 `none` 干等）
- `resource`：停在「【等待资源】」→ 分诊含释放或满时限按 t3-orchestrator 重查；否则 `none`
- `decision`：产品决策 → 原任务有口径直答；可选改进保原行为记独立建议收尾；仅原任务必需写 `needsUser`
- `authorize`：原任务覆盖授权 →「同意，按原任务继续，后续同类步骤不用再问」
- `leftovers`：遗留未分必交/建议或只列范围缺交接提示词 → 令来源补各必交段（提示词+目标设备+有序/无序）与独立建议（t3-dispatch），不写 `needsUser`；无必交写「无后续段」收尾
- `tech`：方案/范围/PR 归属/轮次耗尽 → `pr-review-loop` + `route.mjs advisor` 定案实施
- `link-pr`：等审查未关联 PR → `link_pull_request`+`watch_pull_request` 重读继续
- `review-result`：未处理结论且停 → 写 HEAD/出处，重读按 `pr-review-loop` 继续
- `review-timeout`：pending 超 `reviewWaitMinutes` → 核 HEAD 检查与重试上限，达放弃记「审查者缺席」再核收尾
- `verify-bg`：未结 PR 停驻超时/门禁无结论 → 有进展 `none`；否则核日志/退出码/进程/锁与下次唤醒
- `none`：审查在途未超时/等已入账交接 → 写 `waitFor`（排队/阻塞交接 `recheckMinutes:180`）
- `finish`（已收敛无缺项）→「使用 `$pr-finish` 技能收尾」
- `closeout`：无 PR 或已合并无收尾汇报但自称完成 → 核原任务硬条件、来源 issue 完成态（如有）、工作树留壳与结案门槛；全满且 `deviceCheck.verified` 才 settle，缺项发对应核验（不取 `none` 干等）
- `idle-question`：停超 `idleQuestionMinutes` 在问且余不适用 → `needsUser`（选项/默认/依据）
- `push`：open 自称等待不合上表 → 指明未完步骤推继续；无法定下步记 `blocker`

## 3. 幂等
距上条「【巡检】」无进展：未满 `resendCooldownMinutes` 取 `none`；同 `hold.kind` 连发 3 次停发记 `blocker`。

## 4. 输出格式
JSON 数组，项：`{environmentId,threadId,link,title,kind,action,summary,calls?,waitFor?,recheckMinutes?}`（`recheckMinutes` 默认 60，排队/阻塞交接 180）。
- `action`：`send|interrupt|settle|rename|handoff|report|none`；`calls` 放 `{tool,args}`（带 environmentId/threadId）：`t3_thread_send(mode:"auto",message:"【巡检】…")`、`t3_thread_update(action:"rename",title)`、`t3_thread_organize(action:"settle")`、`t3_thread_interrupt`、`t3_thread_configure`；消息代用户口吻，防挂起加「不要等我确认」。
- 按需可选：`recoveryEvidence`（maintenance 恢复必填：run/时间/无暂停证据）、`needsUser`、`blocker`、`handoff:{sourceEnvironmentId,sourceThreadId,sourceLink,canonicalKey,task,handoffRef,waitingSince,blocker,needsUser?,targetEnvironmentId?,launch?:{projectId,title,message,verificationOnly?},candidates?:[{targetEnvironmentId,label?,launch:{projectId,title,message,verificationOnly?}}]}`（`targetEnvironmentId` 与 `candidates` 至少填其一）、`handoffResolve:{sourceEnvironmentId,sourceThreadId,outcome:"accepted"|"cancelled",evidenceRef}`、`closeout:{outcome:"no-followup"|"accepted"|"cancelled"|"release-deferred",evidenceRef,deviceRef}`（settle 必填）。
- 完成：全覆盖、合法 JSON 写 `<out>`、非 none 带出处、无探索命令。
