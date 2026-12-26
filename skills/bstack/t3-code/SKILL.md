---
name: t3-code
description: 本机 T3 Code 参考：查库复盘、跨环境「子线程取证」、PR/子任务「监听与唤醒」、整合循环「收尾窗口」、回收孤儿工作树跑 scripts/t3-worktree-gc.mjs。
---

运行态在 `~/.t3/userdata/statev2.sqlite`（`state.sqlite` 为旧库），脚本在 `<技能目录>/scripts/`。

## 状态数据库
- 2025-10-03 起 `orchestration_v2_projection_*` 为权威表（旧 `projection_*` 仅查更早历史）：
  - `*_threads`：`thread_id,project_id,title,default_provider,runtime_mode,created_at,updated_at,archived_at,deleted_at`（筛 `deleted_at IS NULL`）
  - `*_turn_items`（事件主力）：`thread_id,run_id,ordinal,type,status,updated_at,payload_json`
  - `*_subagents`（`child_thread_id,provider_thread_id`）/`runs`/`run_attempts`/`provider_sessions`；`scheduled_tasks`；`projection_thread_pull_requests`
- `turn_items.type`：`assistant_message/command_execution`（`input/output/exitCode/startedAt/completedAt`）`/reasoning/dynamic_tool`(MCP)`/user_message/file_change/file_search/subagent/error`。约 87% `command_execution` 仅在 `output` 存 `Exited with code N`（无完整 stdout/stderr），判失败筛 `payload_json LIKE '%Exited with code%' AND payload_json NOT LIKE '%Exited with code 0%'`。委派子代理线程前缀 `thread:delegated-task:*`。
- **索引铁律**：库常数十 GB，查 `turn_items` 必须精确等值 `WHERE thread_id='<完整id>'`（<10ms），禁 `LIKE '%...%'`（全表扫 5–7 分钟）。Win 无 `sqlite3` CLI 用 Python `sqlite3` 临时 `.py`。
```sql
SELECT json_extract(payload_json,'$.input'),json_extract(payload_json,'$.exitCode') FROM orchestration_v2_projection_turn_items WHERE thread_id='<id>' AND type='command_execution' ORDER BY ordinal;
```

## 编排工具面
选型与派活见 `$t3-orchestrator`「派活」。机制事实：
- `orchestrator_capabilities` 返回实时 provider 与部分模型，OpenCode 2 的 CPA 模型用 `search:"cpa/"` 补查；`delegate_task` 入参 `task,target:{providerInstanceId,model},mode,clientRequestId`，返回 `taskId`（`task_status/task_cancel`）与 `childThreadId`（`t3_thread_read`）。
- 线程-工作区绑定仅在 `t3_thread_launch` 的 `workspaceStrategy`（`worktree/existing_worktree/root`）设；`git worktree add` 不改绑定。
- ACP 兜底（缺 MCP 且有 `T3_ACP_MCP_NODE`）：`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call <tool> '<json>'`。
- `schedule_task.schedule` 传对象（`{"type":"interval","everyMs":N}` / `{"type":"fixed_time","timeOfDay":"HH:MM","weekdays":[...]}`），非字符串。

## 监听与唤醒
等外部结果登记监听即结束本轮，事件到达唤醒续跑：PR 用 `watch_pull_request`，子任务用 `delegate_task` async；延迟加载 MCP 时先 `tool_search`，否则 ACP 兜底。
`watch_pull_request` **不会**在「自己 GitHub 账号评论」上唤醒（云端审查者各自身份正常唤醒；仅借用户 token 发言者漏唤醒 → 挂 `schedule_task` `{"type":"interval","everyMs":1800000}` 兜底，到点按 `$pr-review-loop`「审查意见按身份归属」重读，到齐或放弃后删）。

## 子线程取证
- `t3_thread_read` 查工具调用传 `view:"activity"`，从尾部 `position` 往回翻（勿从 0 分页）。
- 跨环境复盘：`node scripts/t3-activity-scan.mjs --hours 24 > scan.json`（自动用 `currentThreadId` 排除自身；`--self` 取 `thread.threadId`）。活跃按最近 run/创建时间判；输出 `skillReads/mentions/users`，细节再调 `t3_thread_read`。
- 未跟踪文件改毁恢复：取最后 `file_change` 的 `originalFile`（编辑前全量快照）。

## 收尾窗口
反复整合、收到让路消息，或启动重任务/合并前读 [收尾窗口](references/finish-window.md)（状态由 `scripts/finish-window.mjs` 管理）。

## 定期维护
每日维护用 `node scripts/t3-maintenance.mjs --json`（默认预演），定时任务仅在明确授权执行时加 `--apply`。参数、报告、边界见[初始化](references/setup.md)。不要用磁盘应急回收替代日常维护。

## 工作树回收（t3-worktree-gc）
绑定工作树（`~/.t3/worktrees/<项目分组>/<名>`，`T3CODE_HOME` 可改）不自动清，T3 无解绑回 root 接口（`t3_worktree_handoff` 仅转新树）。删绑定中目录本身会令线程终端永久失效，故本脚本只删「其他已终结线程」的树（不碰 self 或绑定中树）；当前绑定线程收尾回收则按 `$git-prefs` 运行 `empty-worktree.mjs` 清空内容保留目录壳（不删目录本身，终端仍可用，目录壳待终结后由 GC 清理）。junction/符号链接先核实（Win `dir /al` / `fsutil reparsepoint query`，POSIX `readlink/stat`）。日常仅定向清本任务临时树，磁盘告急或维护才全盘扫。

命令：`node scripts/t3-worktree-gc.mjs`（默认 dry-run，加 `--apply` 执行；留日志 `> gc.log 2>&1`，勿管道吞退出码；全参数与测试见脚本及 [基准](references/worktree-gc-benchmark.md)）。
- **日常定向快清理**：`--disposable --path <绝对路径> --apply`（不先全量预演；`--path` 可重复）。当前绑定线程未终结仅记路径，按 `$git-prefs` 清空保留目录壳，不为等 GC 挂监听或延迟收尾。`--disposable` 限 `T3CODE_HOME/worktrees` 内链接树，跳过 ignored 展开/凭据/体积统计（仅用于临时树）；已知交付可加 `--delivered-head <完整SHA>`（配 `--disposable`+单 `--path`，扫/删前 HEAD 均须吻合，免 fetch/patch）。
- **全盘/外部与构建清理**：根外链接树仅 detached HEAD 纳入（`--root`/`--no-external` 关闭外部发现）；`--purge-build` 对因 git 保留且无活跃绑定/占用的树删 ignored 可重建构建目录（最多下探 2 层，加 `--apply` 同时清回收站）；`--measure-size` 才跑 `du`；`--diagnose` 补查被阻断树全因；`--sync-delete` 强制同步删（默认原子移入 `.worktree-gc-trash/` 后台 unlink）。
- **安全门禁（全满足才删，任一不满足 skip，永不杀进程）**：1) 非 self、git 链接树或仅含 `.keep/.worktree-placeholder/.DS_Store` 失效占位目录；2) 绑定线程全终结（`settled/archived/deleted`，子线程查 `subagents` 全终态，无行算未终结；`unbound` 可删）且无活跃 run，后代无活跃嵌套绑定；3) 工作区干净，保守模式无嵌套仓/子模块/assume-unchanged/skip-worktree/非良性 ignored 凭据；4) HEAD 已达远端（并发 fetch，dry-run 也联网且禁交互凭据；10s 共享验证窗/单树 5s `--verify-budget-ms`，patch 限 2 候选封顶 400 提交，超时即 skip）；5) 无进程以此树为 cwd（POSIX 不可用阻断；`statev2.sqlite` 打不开全 skip）。

## 已观察到的坑
- 少数 ACP 代理收 MCP 不暴露工具 → 先 `acp-mcp-call` 验证；`mcp__t3-code__*` 偶发断连 → 重试否则 ACP 兜底。
- delegated 子代理偶发静默丢失 → 主代理做好降级自审。
- `subagents/runs` 停 `running` 两因：完工投影滞留，或 `approval-required` 后台卡 `approval_request/waiting` → 读 `childThreadId` 尾部确认，授权挂起批放行或 `task_cancel` 按继承模式重派。
- `mcp_list_tools` 每次会话查全集，token 开销大。
