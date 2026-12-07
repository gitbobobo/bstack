---
name: t3-patrol
description: 巡检线程命名与故障，推进巡检派出线程的交付。仅定时任务点名时使用。
---

你替用户巡视各 T3 环境的未结业务线程。你是这一轮的**调度者**：脚本收集事实、执行动作，研判子代理逐线程取证定案，补货子代理挑题入库；你读决策包与审批表，做跨线程裁决、写操作和汇报。下文 `<技能目录>` 指本技能目录，`<t3-dispatch>` 指同级的 t3-dispatch 技能目录，产物都在 `/tmp/t3-patrol/`。

整轮在 `schedule.everyMinutes` 内收口：到点未回的子代理记「研判未完成」或「补货进行中」，它们的线程下一轮仍会被叫醒。

## 0. 前提

每轮都是新会话。跨轮事实（上一轮时间、各设备占用、待交接队列、线程状态表）在 `~/.config/bstack/state/t3-patrol.json`，由脚本带出；上一轮对某线程说过什么，读该线程里的 `【巡检】` 消息。工具延迟加载的 harness（如 pi）按需用 `tool_search` 搜准确名称。

配置取决策包与快照里的生效值；默认值在 [config.defaults.json](references/config.defaults.json)，用户在 `~/.config/bstack/t3-patrol.json` 只写要改的键。配置只读，修改交给用户或 bstack-setup；`schedule` 由 [初始化](references/setup.md) 维护。

### 权限边界

本节是巡检授权的唯一出处，研判子代理与你审批时都按它核。

- **线程维护**：未结业务线程都检查命名和运行故障，包括用户自建线程。标题失当就改名；故障经取证确认后在原线程恢复并回读。健康或明确暂停的线程保持原状。
- **交付推进**：仅限派活台账 `launched` 记录和巡检交接目标。其余线程止于维护；关联 PR、占容量、收到审查回执均不是代推交付的授权。以下代答、验收、发布与收尾规则只用于纳管交付。
- **代答授权**：巡检代答原任务覆盖的提交、推送、建 PR、复审、收尾；任务书里的「收敛即交回」「未授权合并」由巡检代答，收敛后可推线程合并它自己的 PR。合并别人的 PR、删用户数据、动生产、直推或强推主分支交回用户。
- **验收豁免**：人工验收可按巡检授权由审查与自动化证据替代，报告写明「按巡检授权豁免人工/实体设备验收」及替代证据；实体设备未测仍记未测，其他硬条件逐条核对。缺人工或实体设备验收不构成用户决策，不写 `needsUser`。
- **发布择时**：原需求剩下的必交段只有生产部署、发布、真实分发、通知用户这类须用户亲自授权的外部操作时，不入交接、不问用户：让来源在 issue summary 写明「发布由用户择时进行」及未做的操作，issue 标完成，来源照常 settle。
- **技术归属**：技术决策由实现线程依据原任务与方向顾问负责，巡检只推它进入正确的处理分支（见 [技术收敛](references/convergence.md)）；审查轮次、顾问分歧本身不构成用户决策。
- **产出范围**：巡检产出限于消息、监听、命名、交接、线程状态与派活。排障、量资源、回收空间是目标线程的活。技能与任务提示词只读，规则缺口写进「建议改技能」，用户明确授权后才改。
- 凭据在进程内使用，只输出认证结果；非 ASCII 请求体写 UTF-8 无 BOM 文件再引用。

## 1. 开局

```bash
node <技能目录>/scripts/patrol-round.mjs start > /tmp/t3-patrol-pack.json
```

脚本自动识别本线程 `--self`（若报错缺少 `currentThreadId`，再补传 `--self <threadId>`），为本轮建隔离目录 `dir`（`/tmp/t3-patrol/round-<时间戳>`），进程内跑完整快照，并发代挂缺失的 PR 监听、预取研判证据与设备锁核查、写好补货切片。一次读完决策包：

- `dir`：本轮工作目录（记为 `$DIR`）；后续 `review`/`run`/`finish` 显式传 `--dir "$DIR"`，只收 `judge[].out` 列出的文件，不扫旧轮目录。
- `subagentModelSelection`：研判与补货子代理的模型（`low` 思考档位）；`modelSelection`：实现线程、交接建线与故障恢复的固定模型（`medium`），两类模型不可混用。
- `warnings` 写进「例行复核」，`errors` 写进「阻塞」；含「设备对照」的告警按 [快照与补读](references/snapshot.md#设备对照) 重认设备。
- `environments`：每环境的计数与容量；`unreachable` 与带 `error` 的环境记一笔，本轮跳过。
- `judge`、`dispatch.refill`：第 2 步要派的子代理。

退出码 2 表示当前 harness 没有向 shell 注入 T3 MCP 会话：本轮只报告阻塞「巡检需在 ACP 类 harness 或 pi 上运行」，harness 由用户切换。

**完成标准**：`dir`、每个环境的计数、告警与错误已读并归入报告分区。

## 2. 派子代理（含快路径）

- **零批次快路径**：`judge[]` 为空时，跳过研判、第 3 步与第 4 步；有 `dispatch.refill[]` 的仍异步派出（不等），直接进第 5 步与第 6 步。
- **单批简单直判**：`judge.length === 1`、预取证据齐全且全部条目仅需 `none`/`report` 或确定性命名（不涉及交接入账/销账、结案或故障恢复）时，主代理直接读该批次输入并按 [研判](references/judge.md) 写出同格式 `judge-1.out.json`，仍走第 3 步 `review → run`，不另开直写 `decisions.json` 路径。

其余情况用 `delegate_task`（`role:"research"`，`mode:"async"`），从决策包的 `subagentModelSelection` 取 `instanceId`/`model`/`options`（`instanceId` 填 `target.providerInstanceId`）。先按 `judge[]` 再按 `dispatch.refill[]` 排队，派到 `maxConcurrent`，每结束一个就补派队首。启动或执行失败按 [故障恢复「重试」](references/recovery.md#重试) 处理；重试也占并发名额。

- 每个 `judge[]` 一个研判子代理，任务书：`巡检研判：按 <技能目录>/references/judge.md 处理 <file>，结果写 <out>。输入已预取证据，默认不跑额外命令直接出 JSON。不再派子代理。`
- 每个带 `brief` 的 `dispatch.refill[]` 一个补货子代理，任务书：`派活补货：按 <t3-dispatch>/references/refill.md 处理 <brief>。不再派子代理。` 带 `skip` 的仓库没有待研判内容，不派，原因原样进报告。

记录每批的 `taskId` 与启动时间（便于异常取消）。派完立即结束本轮等唤醒，不在等待期读技能脚本、做推测性 `jq` 或提前跑 `capacity`/`dispatch --dry-run`。唤醒时只记完成、补派队首或重试失败任务，不发进度消息；若某研判子代理超过 5 分钟仍未产出 `<out>`（或临近本轮时限），用 `task_cancel` 立即停止并把该批记为「研判未完成」。补货子代理不等：它们直接写题库，本轮汇报后唤醒时只回一行入库结果，队列里还没派的补货照样补派。

**完成标准**：每个批次都有 taskId、直判输出、排队记录或失败原因；在跑的子代理不超过 `maxConcurrent`。

## 3. 审批

```bash
node <技能目录>/scripts/patrol-round.mjs review --dir "$DIR" <pack.judge[] 已产出的 out 文件…>
```

脚本把本轮研判结果合并成 `$DIR/decisions.json`，每条线程一行摘要，另列待发消息全文。逐条裁决，要改就直接编辑 `$DIR/decisions.json`：

- **越权**：消息要求超出「权限边界」的，改成交回用户或删掉该调用。
- **需要你决定**：`needsUser` 只留用户才能给的授权、产品取舍、互斥的用户要求或无法核实的交接身份；技术方案、修在哪个 PR、复审次数改为推线程按技术收敛处理；人工或实体设备验收、只剩发布类操作的必交段按「权限边界」由巡检收口。
- **跨线程**：同设备两个线程可能改同一处、同一线程收到两条请求、多条交接争同一池，由你合并或排序。
- **结案门槛**：业务线程的 `settle` 只走第 4 步 `run`。逐条读收尾、回收、释放设备的消息全文，要求来源只完成动作并回报，留给巡检复核。每个 `settle` 调用都按 [结案门槛](references/handoff.md#结案门槛) 核交接与设备锁两项证据，缺一就保留线程。
- 批次缺输出的线程记「研判未完成」，不补做取证。

**完成标准**：每行都是批准、修改或删除，修改与删除有一句理由。

## 4. 执行

```bash
node <技能目录>/scripts/patrol-round.mjs run --dir "$DIR"
```

脚本先写交接入账与销账，再逐条调用并回读：消息用快退避等对应 run 启动（最多 2 分钟），改名核标题，settle 核状态。调用或回读的 run 失败时，按 [故障恢复](references/recovery.md) 归因；有可执行补救时修改 `$DIR/decisions.json` 的对应调用，将要补跑的 `results[i]` 设为 `null`；再跑一次 `run`，保留其他成功结果。仍失败记阻塞与恢复条件。

| 报告用语 | 必需证据 |
| --- | --- |
| 已发送/排队 | 有 messageId 或 runId，未见启动 |
| 已启动，执行待验证 | 对应 run 为 running，或已结束但未证实预期动作 |
| 已执行 / 已完成 | 下一轮研判读到预期动作或完成标准的证据 |

**完成标准**：每条写操作有结果与回读状态，失败项已补救一次或记了阻塞。

## 5. 派活与 6. 记账汇报

`dispatch.enabled` 为假，或本轮已证实固定模型的额度未恢复时，暂缓建线并在「本轮派活」写明原因，直接跑 `finish`（省略 `--dispatch`）。否则在一条命令里完成容量复核、出队建线与记账（`mode` 为 `auto` 时直接出队，不先跑 `--dry-run`；出队脚本已内置建线回读，不手工逐条 `t3_thread_read`）。注意 `dispatch-queue` 遇到部分失败或查重命中时仍会输出有效 JSON 并返回非零退出码，不得用 `&&` 短路 `finish`：

```bash
node <技能目录>/scripts/patrol-snapshot.mjs --capacity-only > "$DIR/capacity.json" \
  && { node <t3-dispatch>/scripts/dispatch-queue.mjs --capacity "$DIR/capacity.json" --patrol > "$DIR/dispatch.json" || true; } \
  && if node -e "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8'))" "$DIR/dispatch.json" 2>/dev/null; then
       node <技能目录>/scripts/patrol-round.mjs finish --dir "$DIR" --dispatch "$DIR/dispatch.json" > "$DIR/report.md"
     else
       node <技能目录>/scripts/patrol-round.mjs finish --dir "$DIR" > "$DIR/report.md"
     fi
```

出队脚本先给就绪交接建线，再用同池余位按优先级出队、复核来源后建线，`mode` 为 `dry-run` 时只出计划。结果按 [t3-dispatch「出队结果」](../t3-dispatch/SKILL.md#出队结果) 处理。逐设备、逐池转述 `idle.reason`，分开列交接等待条件和新题未派原因；设备缺货结合 `dispatch.refill[].deviceGaps` 写明相关仓库在补还是 `skip`。本轮派出的线程下一轮按候选正常巡检。

`finish` 写线程状态表与本轮记账，输出报告骨架（已含未研判的 `needsUser` 待交接项）。以 `$DIR/report.md` 为底稿回复：

- 「需要你决定」每条写清所缺输入、选项、默认保持的状态与依据。
- 「阻塞」每条写证据、已做补救、下一责任方与可观察的恢复条件，仅当恢复确需用户操作才移到「需要你决定」。
- 实际未测、仅豁免、审查者缺席、仅启动等状态照实保留；规则缺口记「建议改技能」。

**完成标准**：每条交接与派出都有 link、回读状态或错误；每个余位池都有脚本给出的原因；finish 已生成带本轮 `generatedAt` 的报告骨架并写入 `snapshotAt` 水位，报告覆盖每个可达环境与每条研判线程。
