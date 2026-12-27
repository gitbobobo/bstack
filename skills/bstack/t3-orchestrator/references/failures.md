# 子代理失败处理

按 `delegate_task` 失败 `summary` 首段 provider 原文归类：
- **过载/限流/额度**（at capacity/server_is_overloaded/503/stream disconnected/Reconnecting... 5/5/runtime stream failed/Aborted/429/usage limit/quota/credits）→ 确认旧尝试退出后换路；claudeAgent 多模型不通加 `--exclude-provider claudeAgent`。
- **参数兼容**（Unknown/unsupported/rejected option/Invalid value ... option/invalid_request）→ 走下节，不计额度/模型故障。
- **配置/环境**（provider/model_unavailable/Invalid value ... model/is not enabled/auth/Provider session failed to open/does not exist；1min 无工具即败）→ 重落 caps 换入口。
- **权限被拒**（Permission denied for this tool/running in the background）→ cancel 后 `runtimeMode:"full-access"` 重派，不请用户授权。
- **没做好**（completed 不达标）→ 验收；**久无更新**（`working`≠活着）→ 查 provider 日志 mtime/编译进程/锁/排队，无进展 cancel 确认退出后换路。

## 参数兼容
单次拒参不证默认失效；**必留思考强度，不删档位**。
1. 记 `environmentId`/provider/完整 model ID/options/原文/时间；建后失败先走「续跑」确认无活跃写者。
2. 刷新**目标环境** caps（留原始选项描述符），核键名/取值。
3. 同实例/模型/档位重试：目录恢复沿用；仅目录明示等价映射才改键/值；否则记缺口换路。
4. 重试前 `route.mjs check --provider <id> --model <完整ID> --options '<含档位JSON>' --caps-file <刷新目录>`，换新 `clientRequestId`，回读启动才复用。不动 `route-data.mjs` 与用户配置，维护写建议。

## 续跑
`t3_thread_read` 查已改与卡点 + 核 `task_status`/日志/进程（确认旧写者及子进程退出、锁释放，只杀本任务进程）+ `git status`/`git diff`。
背景尾加：`上次由 <实例/模型> 因 <错误类型> 中断｜已完成：<步骤证据>｜已有改动：<文件状态>｜日志：<路径>｜后台：<PID/ID、归属、已退出>｜剩余验证：<检查与负责人>。先核已有改动再继续，不重来不回滚。`
