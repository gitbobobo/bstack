# 资源不足时

跑/派重验证（全量构建/门禁/E2E/截图/生成器）前在工作树根跑（单 crate check/test、lint、改代码免查）：
`node <t3-orchestrator 技能目录>/scripts/resource-check.mjs --need <GB>`

- `--need` 取文档体积或已有构建产物（`target`/`.build`/`node_modules`/`DerivedData`）保守值；增量填 0。
- 只看 `verdict`：`go`（exit 0）进调度/编译槽排队（久等开跑前复查），`wait`（exit 3）按 `disk: short`/`memory: low` 处理。CPU 仅观测；macOS 内存取 `memory_pressure`（非 `vm_stat`）；`--queued` 兼容。

## 不足时按序处理

1. 先做轻量步（改代码/补测试/定向检查/PR 描述/账本），重验证延后再查。
2. 磁盘不足 `--reclaim` 回收一次（清孤儿树与可重建产物，不动在用树，不碰他人目录进程）。
3. 仍不够→末条消息**首行**按固定格式输出后结束本轮：
   `【等待资源】<磁盘|内存>：剩 <X> GB，需 <Y> GB（内存写可用 <M>%）；已完成：<做完的步骤>；恢复后：<下一步>`
   巡检认此标记暂停新派，释放/超时发「【巡检】资源可能已释放」叫醒（醒来复查；不另建定时轮询）。

子代理遇不足回报主代理决策，不自停等待。
