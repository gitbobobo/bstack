# 收尾之后：交接与 settle

PR 合并且 `$pr-finish` 完成、带 `pendingHandoff` 或 `kind:"handoff"` 时读。

## 待交接队列
完成=**目标线实际接手**。`pendingHandoffs` 按来源环境+线程去重；dispatch-queue 有位给带 launch 项建线回写 `launchedThreadLink`（占 1 位），needsUser 不建线不占池：
- **入账**：写 handoff（schema 见 [研判](judge.md#4-输出格式)；`waitingSince` 为收尾 ISO；就绪无 needsUser 写 `targetEnvironmentId`+`launch`，无序多目标写 `candidates`）；更新原样带 `launchedThreadLink`（原 `waitingSince` 保留）。**不因「同设备有更早排队项」或「共享设备可能占用」而省略 `launch`/`candidates`**——出队脚本按 `waitingSince` 与池容量自动排队，共享设备由新线程启动后按锁协调。
- **复核**：已建线→证目标本段命令/改动/验证后写 `handoffResolve` 走「结案门槛」（建线≠接手；准备失败走 [工作树准备失败](recovery.md#工作树准备失败) 留队）；未建线→授权到位去 needsUser 补 launch；目标池有空位唤醒时，对照 `context.openThreads` 核实旧 `blocker` 提及的前序线程是否仍在途——前序已不在 `openThreads`（已合/已结）即视为解除，立即补 `launch`/`candidates`，禁照抄旧 `blocker`；单目标卡在满载池且来源仍有其他无序设备时，改写为 `candidates[]` 让空闲设备先接。
- **销账**：`handoffResolve` 指接手活动或撤销原文。

## 关联与分流
- 合并/收尾缺 PR 关联→核原任务与汇报 URL/仓/归属，加 `link_pull_request` 再核收尾（标题 PR 号仅线索；证据不足留线）。
- 对照 `$pr-finish` 与原任务/issue（审查唤醒不代交接）：必交入队；仅剩发布走 [权限边界](../SKILL.md#权限边界)；独立建议交 t3-dispatch；写明且无后续段即无交接；未区分/缺可直接派发的交接提示词→纳管线发 `action:"send"` 令来源补各剩余段提示词/依据/目标设备及有序或无序（否则「无后续段」），不写 `needsUser`，本轮不 settle。

## 有提示词时
1. **目标环境**：有设备名直用；仅技术栈按环境与仓分工映射；列出多个无明确先后依赖的平台/设备时，全部映射到 `candidates[]` 由出队按空位动态挑（多端先后顺序绝不写 `needsUser`）。仅当完全无法映射到环境时才留来源或写 `needsUser`。
2. **查重**：目标 `t3_thread_search` 搜 PR 号与来源 id，已有接手直接验收不入账。
3. **launch**：`projectId` 从目标 `t3_project_list`（翻完分页）匹配 `canonicalKey`；`title` 按 [命名](naming.md)；`message` 原样贴提示词（保首行斜杠命令）末加 `> 交接自 <来源 link>`；仅核验标 `verificationOnly:true`。多段后续按依赖区分（未明写先后依赖的默认按无序处理）：
   - **单目标或有序多段**：写 `targetEnvironmentId` + `launch`；有序多段只建首段，末加 `> 后续：合并后按同一提示词换新 PR 号交接给 <下一台设备>`。
   - **无序多段（任一候选设备先接均可，一次仍只接 1 棒）**：省略 `targetEnvironmentId`/`launch`，改写 `candidates:[{targetEnvironmentId,label,launch:{projectId,title,message,verificationOnly?}}]`（不手写 `> 后续：`）；出队自动挑余位最多的空闲候选建线，并把其余候选自动附到 `> 后续：` 传递。
   建线脚本补 `/t3-orchestrator`（verificationOnly 原样发），研判不补。遗留入 summary 标去向。

## 结案门槛
`t3_thread_organize(action:"settle")` 必填 `closeout:{outcome,evidenceRef,deviceRef}`（缺项留线）：
- `no-followup`：原任务与交付回执证无必交段；`accepted`：后续段实际接手活动（在队同写 `handoffResolve`）；`cancelled`/`release-deferred`：撤销或「发布择时」回报（在队 `handoffResolve` 用 cancelled 同证据）；`deviceRef`：下节核实，与交接互不替代。
- **绑定工作树**：有绑定工作树须先按 `$git-prefs` 运行 `empty-worktree.mjs` 清空留壳并删本地分支（留目录壳即算已回收；「保留工作树待 GC」不算已回收）。未留壳时发 `action:"send"` 令来源线清空留壳并顺带核设备锁（维护线原样发 `maintenanceCleanupMessage`），不改 `none` 干等。
- **来源 issue 状态**：任务带来源 issue（如 Fast Ship `问题ID`）且按 `no-followup`/`release-deferred` 结案时，须从收尾汇报确认该 issue 已置已完成（工作流状态 `done`，且已挂合并 PR）；未确认时不 settle，发 `action:"send"` 令来源线补挂 PR、关单并将工作流状态置 `done` 回读后回报（维护线原样发 `maintenanceIssueCloseoutMessage`）。有后续 PR 的 `accepted` 保持进行中，不置 `done`。

### settle 前核设备锁
适用全待 settle 线（含无 PR/无树/已接手/旧线恢复）：
1. 看 `deviceCheck`（或 `patrol-evidence.mjs --thread <id>@<env> --devices`）：仅信目标自身 `device_list` 成功 `open:[]` 且回读无新/在途 `device_open`（巡检自身不算；禁 `statev2.sqlite` `LIKE`）。
2. 有占/不明→改 `action:"send"`，发「【巡检】」令目标无参 `device_list`→按 hostId/deviceId `device_close`（Simlock/EAS `shutdown:true`）→再 `device_list` 报 open 与失败项；waitFor「目标线程设备锁已释放」，按间隔设 recheckMinutes。
3. 回读无会话与待释租约才 settle；仍占/难验记设备/错误/恢复条件，走幂等升级。
