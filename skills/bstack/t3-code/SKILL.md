---
name: t3-code
description: 本机 T3 Code 运行状态的内部知识：状态数据库布局、本机会话查询、delegate_task 编排与 ACP 通道要点。复盘本机会话、排查编排问题时使用；跨环境线程用 T3 MCP 工具读（见「子线程取证」）；监听 PR 审查或等子任务前先读「监听与唤醒」；收尾反复追赶目标分支或收到让路消息时读「收尾窗口」；收尾回收孤儿工作树跑 scripts/t3-worktree-gc.mjs。
---

# t3-code 本机知识

T3 Code 的本地状态在 `~/.t3/` 下。会话、命令、消息等运行数据落 SQLite，复盘/排查时直接查库，比翻日志高效。

## 状态数据库

- 当前库：`~/.t3/userdata/statev2.sqlite`；`state.sqlite` 是旧库。
- v2 投影表（`orchestration_v2_projection_*`）2025-10-03 起为权威数据；v1 的 `projection_*` 表已停写，只在看更早历史时查。
- 关键表：
  - `orchestration_v2_projection_threads`：线程。列含 `thread_id`、`project_id`、`title`、`default_provider`、`runtime_mode`、`created_at`、`updated_at`、`archived_at`。
  - `orchestration_v2_projection_turn_items`：线程内事件流，分析主力表。列含 `thread_id`、`run_id`、`ordinal`、`type`、`status`、`updated_at`、`payload_json`。
  - `orchestration_v2_projection_subagents` / `runs` / `run_attempts` / `provider_sessions`：委派与运行明细。
  - `scheduled_tasks`、`projection_thread_pull_requests`：定时任务、线程关联的 PR。
- `turn_items.type` 常见值：`assistant_message`、`command_execution`、`reasoning`、`dynamic_tool`（MCP 调用）、`user_message`、`file_change`、`file_search`、`subagent`、`error`。
- `payload_json` 按 type 不同：`command_execution` 含 `input`/`output`/`exitCode`/`startedAt`/`completedAt`；`assistant_message`/`reasoning` 含正文文本。
- 留存限制：约 87% 的 `command_execution` 只在 `output` 里存「Exited with code N」一行，`exitCode` 字段经常缺省，完整 stdout/stderr 不落库——判成败主要靠 output 文本里的退出码。
- 委派任务的子代理是独立线程（命名形如 `thread:delegated-task:*`），查子代理活动按 `thread_id` 过滤即可。
- **索引铁律**：`statev2.sqlite` 常达数十 GB。查 `orchestration_v2_projection_turn_items` **必须用精确等值** `WHERE thread_id = '<完整id>'`（命中 `(thread_id, type, status)` 或 `(thread_id, ordinal)` 索引，耗时 <10ms），严禁 `thread_id LIKE '%...%'`（触发全表扫，单条查询 5–7 分钟）。
- Windows 上没有 sqlite3 CLI，用 Python 自带的 sqlite3 模块查库；查询稍长就写临时 .py 文件再跑，cmd 里内联 `python -c` 的引号容易翻车（exec 是 cmd，`&&` 连接而不是 `;`）。

## 常用查询

```bash
DB=~/.t3/userdata/statev2.sqlite

# 最近活跃线程
sqlite3 $DB "SELECT thread_id, title, updated_at FROM orchestration_v2_projection_threads
  WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT 20;"

# 某线程的命令执行（含退出码）
sqlite3 $DB "SELECT json_extract(payload_json,'$.input'), json_extract(payload_json,'$.exitCode')
  FROM orchestration_v2_projection_turn_items
  WHERE thread_id='<id>' AND type='command_execution' ORDER BY ordinal;"

# 失败的命令（全库）
sqlite3 $DB "SELECT thread_id, json_extract(payload_json,'$.input')
  FROM orchestration_v2_projection_turn_items
  WHERE type='command_execution' AND payload_json LIKE '%Exited with code%'
    AND payload_json NOT LIKE '%Exited with code 0%';"

# 事件类型分布
sqlite3 $DB "SELECT type, COUNT(*) FROM orchestration_v2_projection_turn_items GROUP BY 1 ORDER BY 2 DESC;"
```

## 编排工具面（机制事实）

派活的策略与操作流程（选模型、写任务模板、换路、验收）是 `$t3-orchestrator` 技能的职责；这里只记工具层面的机制事实。

- `orchestrator_capabilities` 返回活的 provider/模型目录（含自定义模型）；harness 自带的模型清单不是全集。
- `delegate_task` 参数面：`task`、`target:{providerInstanceId, model}`、`mode`、`clientRequestId`。返回 `taskId`（配 `task_status`/`task_cancel` 管理）和 `childThreadId`（子代理存储线程，可 `t3_thread_read`）。实际派活的规则——`target` 模型选型、`runtimeMode`/`interactionMode` 处理——在 `$t3-orchestrator` 的「派活」段，调用前先读它。
- 线程与工作区绑定只能在 `t3_thread_launch` 的 `workspaceStrategy` 里设（`worktree`/`existing_worktree`/`root`）；让 agent 自己跑 `git worktree add` 不改变绑定。
- ACP 通道兜底：T3 MCP 工具缺席且环境有 `T3_ACP_MCP_NODE` 时，走终端
  `ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" ${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call <tool> '<json>'`。
- `schedule_task` 的 `schedule` 传结构化对象（`{"type":"interval","everyMs":N}` / `{"type":"fixed_time","timeOfDay":"HH:MM","weekdays":[...]}`），不是 JSON 字符串。

## 监听与唤醒

T3 在事件到达时唤醒本线程。等外部结果时登记监听，然后结束本轮——结束本轮是把控制权交还 T3，事件会把你带回原流程，任务并未结束。

- PR 审查、CI、冲突：`watch_pull_request`（用法见 T3 注入的 PR 说明）；子任务：`delegate_task` async 的完成事件。
- 部分 harness（如 pi）延迟加载 MCP 工具：`watch_pull_request` 不在工具列表时先用 `tool_search` 搜一次，搜不到再走上节的 ACP 兜底。
- `watch_pull_request` 不会在「自己 GitHub 账号发表的评论」上唤醒线程（已实测确认：watch 注册成功、结论到达后依然无唤醒）。云端审查者现在各用自己的身份发言，它们的结论会正常唤醒；只有「借用户 token 发言」的账号才会漏唤醒，那类场景挂 `schedule_task`（`{"type":"interval","everyMs":1800000}`，回到当前线程）兜底：到点按 `$pr-review-loop`「审查意见按身份归属」重读全部评论，本轮审查者到齐或按无响应规则放弃等待后删除它。

## 子线程取证（t3_thread_read）

- 默认视图只回消息项；工具调用与文件写入要用 `view:"activity"`。找子代理回报或某次写入，从尾部 position 往回翻，不要从 0 分页。
- 跨环境复盘先跑 `node <技能目录>/scripts/t3-activity-scan.mjs --hours 24 > scan.json`。脚本经 T3 MCP 端点扫描本机和已连接环境，默认用本机 `t3_thread_list.currentThreadId` 排除当前线程。显式传 `--self` 时，取 `t3_thread_read` 返回的 `thread.threadId`。
- 活跃按最近一次 run 或创建时间判断，`updatedAt` 只用来预筛候选。结果的 `skillReads` 包含技能正文路径和 harness 的技能调用事件，`mentions` 从完整对话消息里统计已知的 `$技能名`，`users` 保留用户消息摘要。技能名取自仓库的技能目录或安装目录中的同级技能。对关心的线程用 `t3_thread_read` 补读细节。
- `file_change` 项的 `originalFile` 带编辑前全量快照：未跟踪文件被改毁时，取该文件最后一个 file_change 的 `originalFile` 重建——这是此类事故的最后恢复途径。

## 收尾窗口

收尾陷入反复整合与验证、收到让路消息，或本机启动重任务/合并前，读 [收尾窗口](references/finish-window.md)：确认触发、FIFO 独占租约、让路范围与释放。状态由 `scripts/finish-window.mjs` 管理。

## 工作树回收（t3-worktree-gc）

T3 线程绑定的工作树（`~/.t3/worktrees/<项目分组>/<名>`）在线程结束后不会自动清理。同一绑定工作树可能经 junction/符号链接以多个路径等价可达（数据目录迁移后常见）：看到工作树路径「变了」先确认是不是同一目录（Windows `dir /al`/`fsutil reparsepoint query`，POSIX `readlink`/`stat`），不要当成目录迁移。日常收尾只定向回收本任务记录的临时树，不顺带全盘 GC；磁盘告急或用户要求维护时才扫描其他树。用 `scripts/t3-worktree-gc.mjs` 只回收「其他已终结线程」的工作树——自己所在的树留给后续会话，绑定中的树永远不碰（删掉绑定目录会让该线程终端永久失效）。

```bash
node <技能目录>/scripts/t3-worktree-gc.mjs               # dry-run：逐目录打印结论
node <技能目录>/scripts/t3-worktree-gc.mjs --apply       # 真正执行回收
node <技能目录>/scripts/t3-worktree-gc.mjs --root <dir>  # 单独指定扫描根
node <技能目录>/scripts/t3-worktree-gc.mjs --purge-build [--apply]  # 附带清理保留树的构建产物
node <技能目录>/scripts/t3-worktree-gc.mjs --purge-build --measure-size  # 显式统计候选产物大小
node <技能目录>/scripts/t3-worktree-gc.mjs --diagnose    # 对已阻断的树也收集 git 原因
node <技能目录>/scripts/t3-worktree-gc.mjs --no-external # 不检查扫描根之外的临时工作树
node <技能目录>/scripts/t3-worktree-gc.mjs --disposable --path <工作树绝对路径> --apply
node <技能目录>/scripts/t3-worktree-gc.mjs --disposable --path <工作树绝对路径> --delivered-head <完整SHA> --apply
node <技能目录>/scripts/t3-worktree-gc.mjs --apply --sync-delete  # 强制同步并行删除，不走回收站后台清扫
```

### 日常收尾：定向快清理

`--path` 可重复，只检查指定目录，不枚举其他工作树或外部树。`--disposable` 明确将 ignored 内容视为可丢弃的临时数据：直接跳过逐文件展开、凭据/证书/本地数据库识别和内容读取，不统计大小；非 ignored 未跟踪目录按目录报告，不逐文件展开。只允许 `T3CODE_HOME/worktrees`（缺省 `~/.t3/worktrees`）内的链接工作树，真实路径也必须在根内；独立 clone、根外树继续使用保守模式。

已经核实交付的目标可附 `--delivered-head <完整SHA>`：这是调用者对该提交已推送或已合并的明确声明，不是脚本自动推断。必须与 `--disposable` 和单个 `--path` 配用；扫描和删除前 HEAD 都必须吻合，免 fetch 和 patch 等价验证。没有交付证据就省略该参数，仍验证远端；快清理模式每仓库只 fetch 一次，删除前重新检查本地状态和交付条件。

快清理仍保留 self、线程绑定、活跃 run、数据库、占用、脏源码、索引隐藏标记和子模块检查；普通树和占位树均核对后代绑定，包括 ignored 内的活跃嵌套工作树，删除前刷新状态。ignored 中的证书、配置、嵌套仓库等会一并丢弃，只用于已约定为临时数据的树。已确认目标和交付状态后直接 `--apply`，不必先全量预演再运行一次。当前绑定线程尚未终结时只记录待回收路径，按 `$git-prefs` 清空当前树保留目录壳；不为等待 GC 完成挂监听或延迟 PR 收尾。

### 有界交付验证（所有模式）

默认首次交付验证启动后，整次运行共享 10 秒截止窗口，每棵树最多 5 秒；`--verify-budget-ms <正整数>` 可调整整次窗口，单树上限仍为 5 秒。fetch、祖先检查、cherry、diff/log/patch-id 都受剩余时间约束，扫描和 apply 复查不重置窗口。它不是整个 GC 的墙钟上限：文件扫描、占用检查和物理删除另计。

祖先关系用一次 `for-each-ref --contains=HEAD` 检查全部 origin 引用；深度 patch 比较只查明确上游和远端默认分支（未设 origin/HEAD 时尝试 main/master），最多两个候选，不遍历所有 topic 分支。任一验证命令超时/失败立即停止该树的后续比较，或预算耗尽即 skip；只表示“未能证明已交付”，不据此删除。fetch 失败在本轮按仓库缓存，其他树不重复请求。已因脏源码、珍贵文件或索引问题阻断的树，默认也不再联网验证；`--diagnose` 才补查，仍受预算限制。困难的已交付目标可核实后定向提供精确 HEAD，而不是反复全盘预演。

下文是默认保守 GC（未加 `--disposable`）与磁盘维护模式。

**外部临时工作树**：线程为基线截图、对照、复现在扫描根之外 `git worktree add` 的树，用完忘删就没人收（曾有基线树带着 46 GiB 的 `core/target` 留在 `~/work/artifacts`）。默认从扫描根里各工作树、以及 T3 项目主检出所属的仓库出发，列它们注册的链接工作树，取根外、非主检出的那些，报告行标「外部 <绝对路径>」。只有 detached HEAD 的进入下面的回收判定（基线/对照树的典型形态，没有分支可丢）；带分支的外部树可能是手开的长期工作树，只报告。显式 `--root` 是定向扫描，不找外部树。

扫描根与逐树结论实时写 stdout，阶段开始/结束、命令耗时及超时失败写 stderr；需要完整日志时用 `> gc.log 2>&1`，不要管道截断退出码。默认遇到 self、线程/占用或数据库阻断就跳过 git 重检查；排查全部原因时用 `--diagnose`（会增加遍历和联网成本）。

`--purge-build`：工作树因 git 原因保留（脏树、未推送、珍贵文件、unbound 半删残留）、但没有未终结线程、活跃 run 或不可归因的进程占用时，只删其中可重建的构建产物：cargo `target`（带 `.rustc_info.json`/`CACHEDIR.TAG`/`.fingerprint`）、`.build`、`node_modules`、`.gradle`、Xcode 派生数据（`DerivedData`，或含 `ModuleCache.noindex`/`Build/Intermediates.noindex` 的目录，在 ignored 目录内最多向下找两层）。只认 ignored 目录，不碰跟踪文件、未提交文件和其他 ignored 内容。多个工作树并行、磁盘吃紧时，用它代替删树来回收空间。默认只列目标，不运行 `du`；需要空间估算才加 `--measure-size`（逐目标遍历可能很慢，失败显示「未知」，不影响清理资格）。每棵树进入产物删除阶段时重拍一次进程占用快照，避免逐产物重复全机扫描；每个目标删除前刷新绑定并结合该占用快照检查，再核验 ignored 规则、跟踪与非 ignored 文件、产物标记和路径边界；目标及树内祖先是符号链接/junction 时保留。复查收窄并发窗口，不是原子锁；不要同时手动改写正在清理的目录。

全部满足才删，任一不满足则 skip 并注明原因：

- 调用者 cwd 不在该工作树内（self 永不删）；
- 是 git 链接工作树（独立 clone skip）。非 git/gitfile 失效的残留里，整树只含占位/系统垃圾文件（T3 合并 PR 后留的 `.keep`/`.worktree-placeholder`、`.DS_Store` 等）的占位目录同样过绑定/占用检查后删除；含其他内容标 not-a-worktree 只报告。`--apply` 收尾只尝试 rmdir 本轮已删目标的分组父目录，并刷新绑定/占用检查，不枚举清扫其他空目录；
- 绑定的线程全部已终结（settled / archived / deleted 任一；委派子线程的 settledOverride 永不写入，改看 subagents 表 child_thread_id/provider_thread_id 关联行——全部终态即算终结，无关联行仍算未终结；零绑定标 unbound 可删），且未终结线程没有 queued/preparing/starting/running/waiting 状态的 run——已终结线程上的 running 行是投影滞留（见「已观察到的坑」），降级为备注放行；
- `git status --porcelain=v1 -z -unormal --no-renames` 为空（`-unormal` 覆盖 `status.showUntrackedFiles=no` 配置；所有读工作树状态的调用带 `--no-optional-locks -c core.fsmonitor=false -c core.untrackedCache=false`，防 fsmonitor 钩子/未跟踪缓存误报把本地编辑藏掉）；保守模式在同一趟 `status` 中附加 `--ignored=matching` 获取折叠后的 ignored 条目，命中 `BENIGN_DIR_SEGMENTS` 良性目录段（`node_modules`/`.build`/`target`/`build`/`dist`/`.tmp`/`Pods`/`Carthage`/`SourcePackages` 等）直接跳过不展开，仅对非良性 ignored 目录做纯 JS 遍历检出凭据与嵌套仓库——珍贵模式 = 凭据类文件类型（`.env`、密钥/证书/keystore、`*.properties`、kubeconfig、`.kube`/`.docker`/`.azure` 等云凭据目录、`.config/gh`/`gcloud`（项目本地 `GH_CONFIG_DIR` 等 CLI 凭据区）、`*.tfstate*`/`local.settings.json`、`hosts.yml`、`.git-crypt`、凭据命名、本地数据库等，全集见脚本里 `PRECIOUS_PATTERNS`/`PRECIOUS_SUBSTRINGS`），命中列出文件，其余 ignored 条目收敛到顶层名进报告、超 8 个截断。`*.properties` 命中再过内容级豁免：整文件键都在工具链白名单（`sdk.dir`/`ndk.dir`/`cmake.dir`/`flutter.*`）的是 IDE 生成的 SDK 指针而非凭据（`local.properties` 常态），放行进报告；其他键、不可解析行、读取失败维持阻断；
- 没有不可枚举/嵌套 git 仓库（非良性 ignored 目录内的 `.git`、bare 仓库 `HEAD`+`objects`/`refs`/`config` 特征或不可读目录；良性目录段内的 `.build/checkouts` 等依赖检出豁免）、没有 git 子模块（索引里没有 mode 160000 的 gitlink）、没有 assume-unchanged/skip-worktree 标记文件（优先纯 JS 解析二进制 `.git/index` v2/v3，遇到 v4/SHA-256/split/sparse index 自动回退 `ls-files -s -v -z`）——这些路径的内部状态对所有检查不可见，一律不删；
- HEAD 改动已在远端：HEAD 精确命中 `refs/remotes/origin/*`（纯 FS 速判，免 `for-each-ref`），或是某 `refs/remotes/origin/*` 的祖先（`for-each-ref --contains=HEAD`），或对上述有限候选 `git cherry` 逐提交 patch 等价（rebase/单提交 squash 合并），或整支 `diff(base..HEAD)` 的 patch-id 命中 `base..ref` 上某提交（多提交 squash 合并，上游比对封顶 400 个提交），或对 base 无净改动。patch 等价放行的是改动内容——提交对象仍丢弃，squash 工作流正是如此；内容对不上的孤立提交仍阻断。判定前按仓库并发跑一次 `fetch origin --prune --no-tags --no-recurse-submodules` 刷新本地跟踪引用（同仓库多树共享同一次 fetch，2 秒内复查不重复联网）——远端删过分支后残留的 tracking ref 不代表已推送；远端不可达即 skip。注意 dry-run 也会执行这一步：fetch 需要联网、会更新本地 `refs/remotes/origin/*`（已禁交互凭据提示，缺凭据直接判不可达不卡终端）。patch 等价的分支在 `--apply` 后用 `branch -D` 强删（git 视角是未合并分支，但内容已在远端）；
- 没有进程以它为 cwd（Linux 优先直读 `/proc`，macOS 优先自检版 `libproc`，失败/其他 POSIX 回退 `lsof -n -P -w -d cwd -Fn`；检查不可用仍是阻断——看不到占用无从归因。例外：绑定线程全部终结时，占用者只可能是已终结线程的残留进程——孤儿代理/模拟器/守护进程——降级为备注放行，删掉干净且已推送的目录只让残留进程 cwd 失效；未绑定目录的占用无法归因——可能是闲逛进去的活线程——维持阻断。Windows 不查，靠删除失败兜底）。

`--apply` 在真正删除前重拍线程绑定/活跃 run（经 `PRAGMA data_version` 变更检测与按索引查 `subagents`）/批级进程占用快照（绑定线程全终结的目录免重扫）并并发重查 git 侧条件，收窄扫描与执行之间的并发窗口。报告末尾汇总行附「在用工作树」计数（有未终结绑定线程或进行中 run 的目录数）。

数据库 `userdata/statev2.sqlite` 复用只读连接（node:sqlite 优先，退回 sqlite3 CLI）；缺席或打不开时此根下全部 skip，不做删除。默认 `--apply` 将待删工作树原子 `rename` 到 `<T3CODE_HOME>/.worktree-gc-trash/` 后由分离后台进程分片并行 unlink（跨挂载点自动回退同步并行删除；Windows 上文件被占用时原子失败不留半删残留），随后按仓库合并一次 `git worktree prune` 并批量 `git branch -d` / `-D` 删本地分支；`--purge-build --apply` 与 `--sync-delete` 强制同步并行删除，且 `--purge-build --apply` 会同步清空遗留回收站确保磁盘空间立即释放。任一步失败标 failed 继续下一个，退出码置非 0；绝不结束进程、不换更强硬的命令重试。

测试：`node <技能目录>/scripts/t3-worktree-gc.test.mjs`——在临时目录造夹具（git 仓库 + 假 origin + 最小 statev2.sqlite），覆盖保守模式、快清理和删除前变更阻断；`t3-worktree-gc.verify.test.mjs` 另覆盖多分支超时回放、候选范围、跨树/复查预算与失败保留。不碰真实 `~/.t3`。耗时对比用 `scripts/t3-worktree-gc.bench.mjs --baseline <旧脚本绝对路径>`：同量工作树与 ignored 文件，默认各 3 轮，分别记录扫描、apply 和旧预演+apply / 新直接 apply 的中位数；本地 bare origin 不代表真实联网耗时，夹具和日志保留供复核；本次结果见 [工作树快清理基准](references/worktree-gc-benchmark.md)。

外部依赖：T3 目前不能解除线程与工作树的绑定、也没有「退回 root」的接口（`t3_worktree_handoff` 只能转入新工作树）；绑定中的工作树只能等线程终结后由 gc 回收，解绑能力依赖 T3 产品改动。

## 已观察到的坑

- 少数 ACP 代理收了 MCP 注入但不暴露工具——先用上面的 `acp-mcp-call` 兜底验证一次再下结论。
- delegated 子代理偶发静默丢失，主代理要做好降级自审。
- `subagents`/`runs` 投影停在 `running` 有两种真因：子线程实际已完工（投影滞留）；或子代理卡在授权等待——子线程尾部是 `approval_request`/`waiting` 事件，`approval-required` 模式的后台子代理没人批授权就永久挂起，`task_status` 却一直 running。别只信状态轮询，用 `t3_thread_read` 读 `childThreadId` 尾部判断真实进度；授权挂起时批准放行或 `task_cancel` 后按继承模式重派。
- `mcp__t3-code__*` 偶发报 "Failed to connect to MCP server 't3-code'"，重试即恢复；不行再走 ACP 兜底。
- `mcp_list_tools` 每次会话都重查完整目录，token 开销不小。
- `command_execution` 输出留存不全（见上节），分析失败命令时 stderr 多半拿不到，只能看退出码。

