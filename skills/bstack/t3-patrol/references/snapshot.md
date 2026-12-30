# 快照与补读

快照字段不清、取证失败、PR实况缺失或重认设备时读。`patrol-snapshot.mjs`/`patrol-evidence.mjs`共用`t3-mcp.mjs`/`pr-live.mjs`（GitHub走gh，其余Forgejo/Gitea REST，凭据自动解析）。

## 字段与分诊约定
完整结构与规则见`patrol-snapshot.mjs`/`patrol-triage.mjs`/`patrol-capacity.mjs`：
- **计数与范围**：汇报仅引`checks`。`patrolExcluded`仅维护（命名/故障/已收敛open PR/已合并空闲或待交接进`maintenance`），照常占容量与查重；`candidates`已剔除排除项/子代理/无工作树模板/Fast Ship审查/探测/本线程（剔除数delegatedExcluded）。
- **PR 收尾候选**。无派活或交接台账时，直接关联的 open / merged PR（`created`、`agent`、`manual`）使线程进入当轮 `pr-closeout`，按[权限边界](../SKILL.md#权限边界)核实。仅有堆叠关联或已关闭未合并的 PR 不触发。
- **PR与清单**：`prHealth.reviewsOnHead`不含PENDING/请求审查，`latestAt>lastMsgAt`标`(stale)`；`failedThreads`含`source:"filtered"|"maintenance"`（不含探测/Fast Ship审查）；`needsWatchThreads`中台账线程由 start 代挂，PR 收尾候选按[执行协议](round.md#4-执行)审批后补挂；`needsRenameThreads`标raw/wide/stale-id。
- **容量**：仅执行中占heavy/general；`blocked`（低磁盘/等资源）非空`freeByRepo`全0；`unverifiedThreads`保守占位；`--capacity-only`仅出容量/projects/openThreads。
- **分诊**：持续原因（待核监听/PR 门禁未通过/停驻超时/消息沉默/久审/检查超时/HEAD无审查与检查/等待类待交接）在`hold.recheckAt`前压为静默「等待中」（`needsUser`交接仍呈报）；`triage.fullEveryHours`全量兜底。

## 补读
`patrol-evidence.mjs`取多线程（activity略reasoning）与PR：`--items`、`--after <pos>`、`--queue`、`--devices`（本机精确`thread_id`索引<10ms，远端尾活动）、`--from <JSON>`（快照/evidence/ledger/launch）、`--select hot|failed`。部分失败留error非零退出，按成功项继续并报缺口。

## 核不到 PR 实况
`(health-unavailable)`**不判「不打扰」**：进程内`git credential fill`取凭据（只报认证结果），查Forgejo `GET /api/v1/repos/{owner}/{repo}/pulls/{n}`、`/reviews`、`/issues/{n}/comments`、`/commits/{sha}/statuses`；仍败写`blocker`（PR URL/报错/恢复条件）。

## 设备对照
`environmentsFile`的unlisted/missing/errors任一非空时重认：
1. **本机**：`hostname`（macOS加`sysctl -n hw.model`）。
2. **远端**：按label与`worktreePath`（`C:\` Windows、`/Users/` macOS、`/home/` Linux）判系统，读近期顶层线程找代理自报信息。
3. 回复列`| 环境 | environmentId | 设备 | 依据 |`并在「例行复核」建议跑bstack-setup更新`environments.json`。拿不准入「需要你决定」，答复前暂缓目标为该环境的交接建线，其余照常。
