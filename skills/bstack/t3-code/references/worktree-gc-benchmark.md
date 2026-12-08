# 工作树快清理基准

```bash
S=skills/bstack/t3-code/scripts
node $S/t3-worktree-gc.bench.mjs --baseline <旧脚本绝对路径>
node --test $S/t3-worktree-gc.{test,verify.test}.mjs  # 超时回放加 --test-name-pattern='超时即止'
```
标准夹具（3×4k ignored，本地 bare origin，3 轮中位数，不碰 `~/.t3`）为温缓存对比；验证预算不含扫描/占用/物理删除。

|轮次|环境/基线|核心优化|结果|
|---|---|---|---|
|三轮(2026-12-07)|macOS/Node 26.7 `eb831d4`|纯 FS 读元数据/批量 prune/单次 `status --ignored=matching`/SQLite 复用+索引/异步 POSIX 占用/并发 fetch/原子移入 `.worktree-gc-trash/` 后台 unlink|小夹具 2508ms→176/398ms (**14.2x/6.3x**)；大规模 33.9s→dry 0.43s/原子 0.35s/disposable 0.48s/sync 5.53s (**21.5x/97.6x/70.4x/6.1x**)；真实 82 树/26GB 13.92s→3.56s (本地 **8.4x**，66 删/16 skip 一致)；34 项全绿|
|二轮|Win/Node 24.15|有界验证（共享 10s/单树 5s，patch 限 2 候选，阻断不联网，保护后代绑定）|注入 ETIMEDOUT `cherry` 20→1 次；全盘 `--purge-build` 12.4s (0 cherry)；两慢树 `--disposable` 5.6s|
|首轮(2026-11-12)|Win/Node 24.15 `d7a40030`|初版快路径|小夹具 3.10s→fast 1.91s (**-39%**, fetch 1)/delivered 1.38s (**-56%**, fetch 0)|
