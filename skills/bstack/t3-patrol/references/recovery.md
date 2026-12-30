# 故障恢复

调用/run 失败、排队超时或 running 久无活动时读；先核最新 run 与实际活动。以下为常见恢复方法，纳管线可按证据另选方案。仅维护线严格按[维护授权](judge.md#仅维护线程)执行。

## 失败恢复
`failedThreads` 逐条处理（含 `source:"filtered"`）；用户取消/已定案保留/自行处理中不动记依据。工作区失败走下节，run 失败走「重试」。续跑：`【巡检】继续：<一句恢复要点>`（缺 task/tail 用 `继续你被中断的工作`）。

## running 久无活动
比尾部 activity/活跃 run/排队项与最后实质进展（新回执≠进展）；长编译/活跃子任务/等资源/用户暂停记依据与复查条件。卡死前再核仍同 run 无进展，原线原树恢复并留用户指令与有效回执；`maintenance` 仅核对恢复中断点（不代答 PR）。见新 run 实质活动报「已恢复」，仅启动报「已启动，恢复待验证」。

## 工作树准备失败
分 provision 与 run 失败（`t3_thread_send` 只续代理；重发/fetch/非空 worktreePath 仅线索）。支持重试则重跑，无则记缺口交目标按 `t3_worktree_handoff` 恢复；就绪前仅取证。完成标准：ready、路径分支可用且新 run 有实质活动。一次补救仍败按授权重建或报阻塞；重建先停旧 run/队列/子任务，再 `t3_thread_launch` 绑新树或 `existing_worktree` 接管可用无写者树（带原任务/来源/后续段），验收过交 [结案门槛](handoff.md#结案门槛) 审旧线。

## 参数兼容
`Unknown option`/`rejected options`/非法值 → 按 [参数兼容](../../t3-orchestrator/references/failures.md#参数兼容) 核目录同模型纠参回读；真阻塞才重试一次，报出错环境/支持项/验证结果。

## 重试
1. **归因**：工作树/拒参走上节；HTML 代 JSON 核路径凭据；413 查请求体；额度须有提供方报错。
2. **瞬时/限流**：无活跃 run、过 `Retry-After` 且有余时最多补救一次。已建线原线续跑；旧巡检派出线因额度败且未设固定模型，先 `t3_thread_configure` 设 `modelSelection` 回读后续跑（指定/用户自建留原模型）。
3. **未恢复**：列证据与恢复条件留待下轮；同额度池不可用则余下同模型建线暂缓。保留已建线/工作树/可用研判，恢复前核原线不重派。

## 队列恢复
`queued` 超 `queuedMinutes` → `patrol-evidence.mjs --queue --thread <id>@<env> ...`（系统 PR 通知带 `prNotice`）；有活跃 run 核进展，无则：
1. 逐项核拟取消项（`truncated` 再 `t3_queue action:read`）：仅系统 PR 通知且最新 HEAD/reviews/comments/checks 可覆盖才取消，记 queuedRunId/来源/PR/覆盖依据；用户指令/附件/难辨/独有信息保留。
2. 取消前刷新线程与队列（有活跃 run 回主流程）；仅取消核过仍 queued 的 ID，逐项记成败（禁全清）。
3. 回读余队：全清无活跃 run 发 `【巡检】队列中的陈旧 PR 通知已清理，请重读 <PR URL> 的最新状态，按账本继续`；留未知项报缺口与恢复条件（需用户辨认/授权才列选项），不越过追发。
4. 取消与恢复消息顺序入同条 `calls` 由 `patrol-round run` 执行回读；报取消/保留/失败/剩余数。
