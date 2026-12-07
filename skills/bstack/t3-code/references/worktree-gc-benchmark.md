# 工作树快清理基准

## 第三轮：全链路并发、纯 FS 元数据与原子移入回收站

2026-12-07，macOS (darwin) / Node v26.7.0。基线：`eb831d4` 中的 `scripts/t3-worktree-gc.mjs`（第二轮终版）。

### 核心瓶颈与优化

第二轮解决了多分支 `cherry` 超时放大，但默认扫描与批量回收仍受六类高频开销拖累：

1. **同步子进程风暴**：发现候选、外部工作树枚举（`worktree list`）、`rev-parse`/`symbolic-ref`/`remote get-url`/`config` 在 82 目录真实工作树下合计触发 250+ 次顺序 `git` 启动（约 4.1 秒）→ 改为纯 FS 读取 `.git`/`commondir`/`HEAD`/`packed-refs`/`worktrees/*/gitdir`、`config` 及二进制 `index`（v2/v3，异常格式回退 `ls-files -s -v`），并将 `worktree prune` 与 `branch -d/-D` 按仓库批量合并。
2. **良性 ignored 目录全展开**：保守模式 `ls-files -o -i` 会把 `node_modules`/`.build`/`target` 中数万至数十万文件全部展开后再按 `BENIGN_DIR_SEGMENTS` 丢弃 → 合并为单次 `git --no-optional-locks status --porcelain=v1 -z -unormal --no-renames --ignored=matching`，良性目录段直接跳过不进入，仅纯 JS 遍历非良性 ignored 目录检出凭据与嵌套仓库。
3. **26GB SQLite 全表扫描与重复 realpath**：旧版每删一目录都重开 DB 并全表扫描 `subagents`（~477ms）与 5x `json_extract`（~332ms），还对 200+ 进程 cwd × N 目录做 N×M 次 `realpathSync`（~1.45s）→ 复用只读连接 + `PRAGMA data_version` 变更检测（未变更 ~0.02ms）、按 `child_thread_id`/`provider_thread_id` 索引按需查 `subagents`（~2.8ms）、父目录 `readdir` 缓存 + 预解析占用表 + 二分后代查找。
4. **POSIX `lsof` 重复阻塞**：macOS 上单次 `lsof -d cwd -Fn` 耗时 150–450ms，批量 `--apply` 逐目录重拍导致 N 次全机扫描 → Linux 优先直读 `/proc`（~3ms），macOS 优先自检版 `libproc`（~21ms，自检不通过或缺失退回 `lsof -n -P -w`），与 DB/目录发现异步重叠；`--apply` 复查按批共享占用快照，直接绑定线程全部终结的目录复查跳过重扫。
5. **跨树/跨仓串行**：改为两阶段异步并发——阶段 1A 并发本地检查，首棵干净树就绪即后台预启动该仓 `fetch --prune --no-tags --no-recurse-submodules`（跨仓并发、同仓共享 Promise、2 秒内复查不重复联网），纯 FS 匹配 `refs/remotes/origin/*` 精确 tip 免 `for-each-ref`。
6. **大目录同步 `rmSync`**：默认 `--apply` 将工作树原子 `rename` 到 `<T3CODE_HOME>/.worktree-gc-trash/`（~0.1ms），由分离后台进程按全局并发信号量分片并行 unlink（跨挂载点自动回退同步并行删除）；`--purge-build --apply` 与 `--sync-delete` 强制同步并行删除，且 `--purge-build --apply` 同步清空遗留回收站确保磁盘空间立即可见。

### 1. 标准小夹具复测（`t3-worktree-gc.bench.mjs`，3 树 × 4,000 文件 = 12,000 文件，3 轮中位数）

| 模式 | dry-run | apply | 工作流 | 相对基线工作流 |
|---|---:|---:|---:|---:|
| baseline（`eb831d4`） | 570ms | 1,938ms | 2,508ms | 1.0x |
| fast（`--disposable --apply`） | 128ms | 176ms | 176ms | **14.2x** |
| delivered（3 次独立进程） | 283ms | 398ms | 398ms | **6.3x**（单树 133ms，含 ~40ms Node 启动） |

### 2. 大规模依赖目录与占位清理（15 树 × 15,000 ignored 文件 = 225,000 文件 + 50 占位目录，本地 bare origin）

| 模式 | dry-run | apply | 相对旧 apply | 相对旧工作流（33,932ms） |
|---|---:|---:|---:|---:|
| 旧版保守 GC（`eb831d4`） | 9,340ms | 24,591ms | 1.0x | 1.0x |
| 新版保守 GC（默认原子移入回收站 + 后台清扫） | 434ms | 348ms | **70.8x** | **97.6x** |
| 新版 `--disposable`（冷盘直接 apply） | — | 482ms | **51.0x** | **70.4x** |
| 新版保守 GC `--sync-delete`（全部文件同步 unlink 完成） | 434ms | 5,527ms | **4.4x** | **6.1x** |

- 纯 dry-run 扫描提速 **21.5x**（9,340ms → 434ms）。
- 原子回收站模式在进程返回时目录已不存在、`git worktree prune` 与本地分支均已清理完成，实际文件块由分离后台进程并行回收；需要立即释放磁盘空间（如 `resource-check --reclaim`）时走 `--purge-build --apply` 或 `--sync-delete` 同步并行删除路径。

### 3. 本机真实 `~/.t3/worktrees` 预演（82 目录、26GB `statev2.sqlite`、2 仓库 live GitHub fetch，只预演不删除）

| 版本 | 墙钟总耗时 | 其中 GitHub fetch | 扣除 fetch 的本地耗时 | 结论一致性 |
|---|---:|---:|---:|---|
| 基线（`eb831d4`） | 13.92s | 4.51s（串行 2 仓） | ~9.41s | 82 目录（可删 66 / skip 16） |
| 第三轮优化后 | 3.56s | 2.44s（并发 2 仓） | ~1.12s（**8.4x**） | 82 目录逐项判定完全一致 |

### 第三轮回归验证

`t3-worktree-gc.test.mjs` 27 项 + `t3-worktree-gc.verify.test.mjs` 7 项（共 34 项全绿，耗时从 64.6s 降至 ~14.4s），`resource-check.test.mjs` 5 项全绿，完整仓库 `node scripts/check.mjs` 与 `git diff --check` 通过。

## 真实慢路径与第二轮修复

本机历史 `wtgc.log` 中，两个旧工作树共执行 36 次 `git cherry`，全部在约 15 秒超时，仅 cherry 累计 540.402 秒；超时后仍遍历各远端分支生成 diff、patch-id 和 log。日志记录的命令耗时共 772.437 秒。这是首轮小型夹具没有覆盖的真实慢路径，不能用下文的小夹具提速比例宣称它已解决。

第二轮调整：所有模式的交付验证共享截止窗口，默认整次 10 秒、每树最多 5 秒，fetch 与提交图/patch 命令共用剩余时间，apply 复查不重置。超时/失败立即保留该树，不继续比较；祖先检查合为一次 Git 遍历，patch 深度比较只查上游/默认分支，最多两个候选。已因脏源码、珍贵文件、索引问题阻断的树默认不再联网验证。

### 同输入超时回放

新增 `t3-worktree-gc.verify.test.mjs`：真实 Git/SQLite 夹具中造出大量 origin 分支，只在 child_process 边界将 cherry 注入历史同类 ETIMEDOUT，省去真实的每次 15 秒等待。

- 修复前运行 `node --test --test-name-pattern='超时即止' .../t3-worktree-gc.verify.test.mjs`：断言失败，实际调用 20 次 cherry，而不是预期的 1 次。
- 修复后：只调用 1 次 cherry，随后 skip，不继续 diff/log；另测预算跨树、跨 apply 复查共享，及 fetch、祖先检查、diff、log、patch-id 各阶段超时后保留目录。
- 这是重试放大的可重复回归，不将注入的瞬时超时解释为真实墙钟提速比例。

### 本机真实目录复测（只预演，不删除）

Windows / Node v24.15.0，第二轮源码执行：

| 命令范围 | 墙钟时间 | 结果 |
|---|---:|---|
| 默认全盘 `--purge-build` | 12.411 秒 | 检查 22 个目录，已删 0，cherry 调用 0 |
| 对历史两个慢树 `--disposable --path ... --path ...` | 5.619 秒 | 两树均保留，已删 0，cherry 调用 0 |

定向复测中 archived origin 的 fetch 约 4.959 秒超时，立即保留第一树，第二树复用失败记录、不重试；没有再进入逐分支 cherry。超时后核查该调用时间窗口内的 git/SSH/HTTP 子进程，无残留。预演不改工作区文件，但 fetch 可能更新远端跟踪引用。

当前目录/网络/线程快照与历史日志不同，因此不把历史 772 秒和这次墙钟时间作为严格同输入倍率；本次证明的是实际预演已能结束、失败不会再逐分支放大。预算也不代表整个 GC 的墙钟上限：目录扫描、占用检查和物理删除不计入该窗口。

### 第二轮回归验证

推送前最终源码：GC 主套件 26 项（25 通过、1 项 POSIX 限定在 Windows 跳过），预算/超时套件 6 项、资源回收调用方 5 项，相关测试合计 36 通过、1 跳过。整合最新 origin/main 后，完整仓库 `node scripts/check.mjs` 通过：20 个技能、18 个测试文件全绿，退出码 0；语法检查及 `git diff --check` 通过。

推送前独立审查补出了普通树后代绑定与定向收尾范围两处边界问题：新增两项测试先复现删除活跃嵌套树/无关空目录，再修复为所有整树操作都保护后代绑定、分组清理只处理本轮已删目标的父目录并刷新保护检查。两模型审查收敛；另单独修复既有 patrol-state 测试使用 URL.pathname 导致的 Windows 路径错误。

主套件要求整个大型夹具都清完的 apply 用例显式使用 60 秒总窗口；默认窗口耗尽后必须保留的行为由独立预算测试验证，而非要求默认预算内清完整个目录森林。

## 首轮：小型依赖目录基准

2026-11-12，Windows / Node v24.15.0。基线：`d7a4003051d3b4eb49219ee8831da7ac293b2d8f` 中的 `scripts/t3-worktree-gc.mjs`（Git blob `cf48652638abb1e041abbbaba431b4470eb2c3e5`）。

## 方法

运行 `scripts/t3-worktree-gc.bench.mjs --baseline <旧脚本绝对路径>`，使用真实 Git 和 SQLite，不 mock 命令。每个样本独立建 3 棵已终结线程的链接工作树，每树 50 个源码文件和 4,000 个 ignored 依赖文件，共 12,000 个 ignored 文件。origin 为本地 bare 仓库。每种模式 3 轮，轮换执行顺序，夹具创建不计时，删除真实执行并断言全部目标已删。

- baseline：旧保守 GC，全量 dry-run 后 apply。
- fast：`--disposable`，相同全量目标直接 apply；仍验证远端。
- delivered：对每棵树分别 `--disposable --path <树> --delivered-head <SHA> --apply`；免联网验证，包含三次进程启动的成本，删除量不变。

为比较扫描成本，fast/delivered 也测 dry-run，但新工作流不包含这一步。所有 apply 均在一次 dry-run 后测量，因此属于温缓存对比，不是冷盘延迟。未测试真实网络、大型仓库、数百万文件、杀毒软件差异或后台删除队列；不将此结果外推为真实机器 GC 的绝对耗时。

## 结果

单位秒，各列独立取中位数，不能将前两列相加当作最后一列。

| 模式 | dry-run | apply（含实际删除） | 日常工作流 |
|---|---:|---:|---:|
| baseline | 0.898 | 2.324 | 3.103 |
| fast | 0.751 | 1.905 | 1.905 |
| delivered | 0.526 | 1.380 | 1.380 |

最终源码复测：相对旧工作流，fast 耗时减少约 **39%**，delivered 减少约 **56%**。只比较 apply，分别减少约 **18% / 41%**；工作流其余收益来自取消重复预演。所有模式清理同量目录，尚未计入日常定向回收避免扫描其他工作树的收益。三树共享仓库时，日志中的 fetch 次数从旧工作流的 5 次减到 fast 的 1 次、delivered 的 0 次。

原始样本（毫秒，四舍五入）：

| 轮次 | 模式 | dry-run | apply | 工作流 |
|---|---|---:|---:|---:|
| 1 | baseline | 911 | 2117 | 3029 |
| 1 | fast | 710 | 1905 | 1905 |
| 1 | delivered | 489 | 1380 | 1380 |
| 2 | baseline | 779 | 2324 | 3103 |
| 2 | fast | 751 | 1915 | 1915 |
| 2 | delivered | 526 | 1310 | 1310 |
| 3 | baseline | 898 | 2434 | 3332 |
| 3 | fast | 806 | 1781 | 1781 |
| 3 | delivered | 628 | 1837 | 1837 |

基准工具输出 JSON、保留隔离夹具和每次调用日志，便于复核。它不读取或清理真实 T3 工作树。

## 首轮回归验证

首轮源码的 `t3-worktree-gc.test.mjs`：23 通过、1 项 POSIX 限定用例在 Windows 跳过，退出码 0。覆盖 ignored 凭据可丢弃、非 ignored 源码/在用线程阻断、路径与 junction 边界、占位目标的后代绑定、删除前 HEAD 变化，以及原保守 GC 和构建产物清理。调用方 `resource-check.test.mjs` 另有 5 项通过；语法检查和 `git diff --check` 通过。
