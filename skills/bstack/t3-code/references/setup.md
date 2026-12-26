---
config: t3-code.json
version: 1
---

# T3 本机维护

先问工作树根目录（默认 `<T3CODE_HOME 或 ~/.t3>/worktrees`）、终结宽限小时数（默认 72，最低 24），按设备主机名写绝对路径。配置示例

```json
{"version":1,"roots":{"desktop":"D:\\work\\t3-worktrees"},"graceHours":72}
```

用 Node 22.13+ 在本机运行 `node scripts/t3-maintenance.mjs --json` 验证，`--root <绝对路径>` 优先于配置，`--repo <仓库根绝对路径>` 可重复，省略时按 T3 项目和工作树归属发现现有仓库。文件位于 `BSTACK_CONFIG_DIR` 或 `~/.config/bstack`。默认预演，读取 origin 并按需补齐默认分支提交对象，不更新引用和 FETCH_HEAD。报告原子写入 `state/maintenance/latest.json`，含 counts 和 rows（repo、type、subject、action、reason）。核验失败保留并报告，错误退出非零。维护项目独立调度，避免在每小时巡检中重复执行。

明确授权才加 `--apply`，存在 `PAUSE` 时拒绝执行。仅考虑 t3/ 和 t3code/ 本地分支，要求有 T3 工作树归属、绑定均终结且已过宽限、无活跃运行或待确认 PR、远端同名分支已移除，提交已进入远端默认分支。复查后以原 SHA 条件删除本地引用。工作树须在指定根内、无占用和本地数据（含忽略文件），用 Git 非强制移除，分支下一轮再核验。只清理已终结且仅含标准标记文件的占位壳。无法探测进程占用的平台（含 Windows）保留目录。构建缓存只在磁盘紧张时另走资源检查。历史审查残留、久未活动、无归属或缺证据均不构成删除授权。
