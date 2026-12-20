# 收尾之后：交接与 settle

PR 合并且 `$pr-finish` 完成、带 `pendingHandoff` 或 `kind:"handoff"` 时读。

## 待交接队列
实施段以目标线实际接手为准；纯验收按下方「纯验收」等回传。`pendingHandoffs` 按来源环境+线程去重；dispatch-queue 有位给带 launch 项建线回写 `launchedThreadLink`（占 1 位），needsUser 不建线不占池：
- **入账**：写 handoff（schema 见 [研判](judge.md#4-输出格式)；`waitingSince` 为收尾 ISO；就绪无 needsUser 写 `targetEnvironmentId`+`launch`，无序多目标写 `candidates`）；更新原样带 `launchedThreadLink`（原 `waitingSince` 保留）。**不因「同设备有更早排队项」或「共享设备可能占用」而省略 `launch`/`candidates`**——出队脚本先核[目标端前序](#目标端前序)，再按 `waitingSince` 与池容量排队，共享设备由新线程启动后按锁协调。
- **复核**：已建线→按本段类型核实接手或回传后走「结案门槛」（建线≠接手；准备失败走 [工作树准备失败](recovery.md#工作树准备失败) 留队）；未建线→授权到位去 needsUser 补 launch；空位只解除容量阻塞，涉及版本依赖按[目标端前序](#目标端前序)复核；单目标卡在满载池且来源仍有其他无序设备时，改写为 `candidates[]` 让空闲设备先接。
- **销账**：`handoffResolve` 指接手活动、验收回执或撤销原文。

## 目标端前序
用户验收首版后再提修改，来源端已合修订 PR，不代表目标端已有首版。**无序只在同一轮修改的就绪目标间成立**。

1. 入队和审批时合看同仓旧队列、本轮各批交接、在途线程与关联 PR。按需求和实际写入范围（含跨设备共享代码）逐端还原「首版 → 修订 → 验收」，用用户反馈、PR 基线与目标主分支核顺序。不同来源、标题或 PR 号也可能是同一条链。handoff 有来源问题填稳定的 `issueRef`（如 `INT-123`）；无单的关联轮次沿用同一首版 PR 标识。
2. 每个目标单独判：前序未交付或缺证，在对应 `launch.waitFor` 写前序链接与解除条件（含 candidates 内的 launch），留队不占位。只在提示词或 blocker 里写等待不会拦建线。即使修订先入队，也先放行首版；其余已就绪端可先接，转交时保留未就绪端的依赖和验收要求。
3. 每轮先核 `context.handoffPredecessors` 与 `launch.waitFor`，池满也核。前序 ID 等于来源 ID 时，用本线交付证据核上一棒，仍须写 `after`。查本段 PR 实际合并及目标主分支包含的改动（纯验收查回传）。接手销账、线程消失、检查绿均非合并证据。证齐移除 waitFor，写 `launch.after:{threadId,evidenceRef}`（最近目标线程 ID、PR/合并提交或回执）；已撤销或确属独立范围也须给依据。更新提示词从含前序的主分支只做剩余差异。已全部覆盖则按实际接手/验收证据销账，先核其余端去向。
4. 若已重复建线，先核两边差异，暂停对重叠段的自动推进和合并，保留未覆盖项；关闭 PR、删分支按原授权边界处理。

## 关联与分流
- 合并/收尾缺 PR 关联→核原任务与汇报 URL/仓/归属，加 `link_pull_request` 再核收尾（标题 PR 号仅线索；证据不足留线）。
- 对照 `$pr-finish` 与原任务/issue（审查唤醒不代交接）：必交入队；仅剩发布走 [权限边界](../SKILL.md#权限边界)；独立建议交 t3-dispatch；写明且无后续段即无交接；未区分/缺可直接派发的交接提示词→纳管线发 `action:"send"` 令来源补各剩余段提示词/依据/目标设备及有序或无序（否则「无后续段」），不写 `needsUser`，本轮不 settle。

## 纯验收
只需在目标设备验证已有版本时，标 `verificationOnly:true`。任务书保留版本、场景和取证要求，去掉可选的文档回填与提交要求。验收记录本身不是必交改动。

保留来源线，核实原线程收到结果后单独 `handoffResolve(accepted)` 销账，本轮不 settle。验证已结束但缺回执时只补回传。失败或受阻也回传，由原线程判断后续。下轮核原线程处理结果，仍有必交项时留线处理，无后续段时按 `no-followup` 结案。结案核原实现 PR，工作树按无改动回收；已有未合入提交仍按原安全门槛保留。

## 有提示词时
1. **目标环境**：有设备名直用；仅技术栈按环境与仓分工映射；列出多个无明确先后依赖的平台/设备时，全部映射到 `candidates[]` 由出队按空位动态挑（多端先后顺序绝不写 `needsUser`）。仅当完全无法映射到环境时才留来源或写 `needsUser`。
2. **查重**：按[目标端前序](#目标端前序)查需求号、功能与来源，目标 `t3_thread_search` 核接手范围；同一增量已有接手直接验收不重复入账。
3. **launch**：`projectId` 从目标 `t3_project_list`（翻完分页）匹配 `canonicalKey`；`title` 按 [命名](naming.md)；`message` 原样贴提示词（保首行斜杠命令）末加 `> 交接自 <来源 link>`。多段后续按依赖区分（先核跨轮依赖）：
   - **单目标或有序多段**：写 `targetEnvironmentId` + `launch`；有序多段只建首段，注明下一台设备（实施段合并后接力，纯验收回传后接力）。
   - **无序多段（任一候选设备先接均可，一次仍只接 1 棒）**：省略 `targetEnvironmentId`/`launch`，改写 `candidates:[{targetEnvironmentId,label,launch:{projectId,title,message,verificationOnly?}}]`（不手写 `> 后续：`）；出队自动挑余位最多的空闲候选建线，并把其余候选自动附到 `> 后续：` 传递。
   建线脚本补 `/t3-orchestrator`（`verificationOnly` 改补原线程回传指令），研判不补。遗留入 summary 标去向。

## 结案门槛
`t3_thread_organize(action:"settle")` 必填 `closeout:{outcome,evidenceRef,deviceRef}`（缺项留线）：
- `no-followup`：原任务与交付回执证无必交段；`accepted`：后续段实际接手活动（在队同写 `handoffResolve`）；`cancelled`/`release-deferred`：撤销或「发布择时」回报（在队 `handoffResolve` 用 cancelled 同证据）；`deviceRef`：按「一次补齐」核实，与交接互不替代。
- **绑定工作树**：有链接树须已按 `$git-prefs` 清空留壳并删本地分支（保留待 GC 不算）。
- **来源 issue**：`no-followup`/`release-deferred` 有来源时须回读合并 PR 已挂、工作流为 `done`。Fast Ship `open + done` 即达标，已有 `closed + done` 也保留原状；`accepted` 保持进行中。

### 跨环境核单
仅关闭被拒（如 40301）且上述两项已证齐，直接核其余门槛。目标环境缺 PR 或工作流回读、缺工具或同步失败：子代理写 `issueReview`（项目、来源 issue UUID 或编号、合并 PR、缺项及错误），同时判其余门槛。主巡检审批时：
1. 用巡检机 Fast Ship MCP 按原任务核项目、问题与 PR，`fastship_get_issue` 核 `pull_requests` 与 `workflow_status`。编号须先定位唯一 UUID。已齐直接用新证据重判。
2. 确认无必交段或已按「发布择时」记录后，按缺项补挂 PR、置 `done`，回读两项。记录编号、读回值及时间，齐则当轮重判 settle。仍无法关联或同步工作流，记具体缺项与恢复条件，保留线程；目标端独立的留壳、核锁照走。凭据留在各自环境。

### 一次补齐
合看原收尾全文与后续补充回执；核设备、核单等短回复不替代原交接。逐项分流：
1. **已有证据**：仅信本线无过滤 `device_list` 成功 `open:[]` 且之后无新开或在途操作。`deviceCheck.verified` → 复用 `evidenceRef` 作 `deviceRef`。全齐当轮 settle，在队同写 `handoffResolve`。
2. **待补读**：`needsReadback`、缺设备证据或回复称已核却未验证，先用 `commands.evidence --devices` 补读尾部（不传 `--after`）。以本次 `deviceCheck` 重判：已读到尾部但未见清单走下一步；仍截断、在途或已发要求实际调用的单项核验且无新开 → 留线记 `blocker`、原位置与恢复条件，不重发也不放行。
3. **待补做**：合并全部可执行缺项，`action:"send"` 只发一条。按首个缺项选覆盖余项的固定消息：来源问题 `maintenanceIssueCloseoutMessage` → 留壳 `maintenanceCleanupMessage` → 仅缺设备 `maintenanceDeviceCheckMessage`（无回执、非全量、仍占或之后新开时实查一次；旧指令允许复用不算实查）。纳管线另有必交事项时一并写入。`waitFor` 列全缺项；已建线的接手记录保留到结案再销账；撤销或队外接手及时销账以免重复建线。
