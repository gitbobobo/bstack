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

先用 `t3_thread_list` 的 `currentThreadId` 回读 `t3_thread_read`，取 `thread.threadId` 作 `--self`：

```bash
node <技能目录>/scripts/patrol-round.mjs start --self <threadId> > /tmp/t3-patrol-pack.json
```

脚本跑完整快照、代挂缺失的 PR 监听、写好研判与补货输入。一次读完决策包：

- `modelSelection`：本技能固定使用的派活模型。研判、补货、新派及交接都用它；实现线程内部的编排按它自己的技能。
- `warnings` 写进「例行复核」，`errors` 写进「阻塞」；含「设备对照」的告警按 [快照与补读](references/snapshot.md#设备对照) 重认设备。
- `environments`：每环境的计数与容量；`unreachable` 与带 `error` 的环境记一笔，本轮跳过。
- `judge`、`dispatch.refill`：第 2 步要派的子代理。

退出码 2 表示当前 harness 没有向 shell 注入 T3 MCP 会话：本轮只报告阻塞「巡检需在 ACP 类 harness 或 pi 上运行」，harness 由用户切换。

**完成标准**：每个环境的计数已读，告警与错误已归入报告分区。

## 2. 派子代理

子代理用 `delegate_task`（`role:"research"`，`mode:"async"`），从决策包的 `modelSelection` 取 `instanceId`/`model`/`options`，其中 `instanceId` 填入 `target.providerInstanceId`。先按 `judge[]` 再按 `dispatch.refill[]` 排队，派到 `maxConcurrent`，每结束一个就补派队首。启动或执行失败按 [故障恢复「重试」](references/recovery.md#重试) 处理；重试也占并发名额。

- 每个 `judge[]` 一个研判子代理，任务书：`巡检研判：按 <技能目录>/references/judge.md 处理 <file>，结果写 <out>。不再派子代理。`
- 每个带 `brief` 的 `dispatch.refill[]` 一个补货子代理，任务书：`派活补货：按 <t3-dispatch>/references/refill.md 处理 <brief>。不再派子代理。` 带 `skip` 的仓库没有待研判内容，不派，原因原样进报告。

研判子代理全部回来（或到时限）再进第 3 步；其间完成事件唤醒你时，只补派队首或重试失败任务，不发进度消息。补货子代理不等：它们直接写题库，本轮出队时已入库的题目照常派出；本轮汇报之后它们的完成事件唤醒你时，只回一行入库结果，队列里还没派的补货照样补派。

**完成标准**：每个批次都有 taskId、排队记录或失败原因与恢复条件；在跑的子代理不超过 `maxConcurrent`。

## 3. 审批

```bash
node <技能目录>/scripts/patrol-round.mjs review /tmp/t3-patrol/judge-*.out.json
```

脚本把研判结果合并成 `/tmp/t3-patrol/decisions.json`，每条线程一行摘要，另列待发消息全文。逐条裁决，要改就直接编辑 `decisions.json`：

- **越权**：消息要求超出「权限边界」的，改成交回用户或删掉该调用。
- **需要你决定**：`needsUser` 只留用户才能给的授权、产品取舍、互斥的用户要求或无法核实的交接身份；技术方案、修在哪个 PR、复审次数改为推线程按技术收敛处理；人工或实体设备验收、只剩发布类操作的必交段按「权限边界」由巡检收口。
- **跨线程**：同设备两个线程可能改同一处、同一线程收到两条请求、多条交接争同一池，由你合并或排序。
- **结案门槛**：业务线程的 `settle` 只走第 4 步 `run`。逐条读收尾、回收、释放设备的消息全文，要求来源只完成动作并回报，留给巡检复核。每个 `settle` 调用都按 [结案门槛](references/handoff.md#结案门槛) 核交接与设备锁两项证据，缺一就保留线程。
- 批次缺输出的线程记「研判未完成」，不补做取证。

**完成标准**：每行都是批准、修改或删除，修改与删除有一句理由。

## 4. 执行

```bash
node <技能目录>/scripts/patrol-round.mjs run
```

脚本先写交接入账与销账，再逐条调用并回读：消息等对应 run 启动（最多 2 分钟），改名核标题，settle 核状态。调用或回读的 run 失败时，按 [故障恢复](references/recovery.md) 归因；有可执行补救时修改 `decisions.json` 的对应调用，将要补跑的 `results[i]` 设为 `null`；再跑一次 `run`，保留其他成功结果。仍失败记阻塞与恢复条件。

| 报告用语 | 必需证据 |
| --- | --- |
| 已发送/排队 | 有 messageId 或 runId，未见启动 |
| 已启动，执行待验证 | 对应 run 为 running，或已结束但未证实预期动作 |
| 已执行 / 已完成 | 下一轮研判读到预期动作或完成标准的证据 |

**完成标准**：每条写操作有结果与回读状态，失败项已补救一次或记了阻塞。

## 5. 派活

`dispatch.enabled` 为假，或本轮已证实固定模型的额度未恢复时，暂缓建线并在「本轮派活」写明原因。否则取动作后的实际容量，以 `--patrol` 使用固定模型出队：

```bash
node <技能目录>/scripts/patrol-snapshot.mjs --capacity-only > /tmp/t3-patrol/capacity.json
node <t3-dispatch>/scripts/dispatch-queue.mjs --capacity /tmp/t3-patrol/capacity.json --patrol > /tmp/t3-patrol/dispatch.json
```

脚本先给就绪交接建线，再用同池余位按优先级出队、复核来源后建线，`mode` 为 `dry-run` 时只出计划。结果按 [t3-dispatch「出队结果」](../t3-dispatch/SKILL.md#出队结果) 处理。逐设备、逐池转述 `idle.reason`，分开列交接等待条件和新题未派原因；设备缺货结合 `dispatch.refill[].deviceGaps` 写明相关仓库在补还是 `skip`。本轮派出的线程下一轮按候选正常巡检。

**完成标准**：每条交接与派出都有 link、回读状态或错误；每个余位池都有脚本给出的原因。

## 6. 记账与汇报

```bash
node <技能目录>/scripts/patrol-round.mjs finish --dispatch /tmp/t3-patrol/dispatch.json > /tmp/t3-patrol/report.md
```

没走第 5 步就省略 `--dispatch`。脚本写线程状态表与本轮记账，输出报告骨架：按环境逐条列研判与回读、静默合并一行、例行复核计数、派活结果、「需要你决定」与「阻塞」。以骨架为底稿回复：

- 「需要你决定」每条写清所缺输入、选项、默认保持的状态与依据。
- 「阻塞」每条写证据、已做补救、下一责任方与可观察的恢复条件，仅当恢复确需用户操作才移到「需要你决定」。
- 实际未测、仅豁免、审查者缺席、仅启动等状态照实保留；规则缺口记「建议改技能」。

**完成标准**：finish 已输出本轮 `snapshotAt`；报告覆盖每个可达环境，每条研判线程与每个空位池都有去向。
