---
name: t3-patrol
description: 巡检线程命名、故障与已收敛/已合并收尾，推进巡检派出线程交付。仅定时任务点名时使用。
---

独立的「BStack 维护」项目只报告失败或异常，跳过其余巡检动作，不重跑、不派活、不做清理。

`<P>=<技能目录>/scripts`，`<t3-dispatch>` 同级，产物 `/tmp/t3-patrol/`。整轮在 `schedule.everyMinutes` 内收口，超时记「研判未完成」/「补货未完成」留待下轮。

## 0. 前提
每轮新会话；状态 `~/.config/bstack/state/t3-patrol.json`，上轮发言读「【巡检】」，延迟工具用 `tool_search`。配置只读（默认 [config.defaults.json](references/config.defaults.json)，覆写 `~/.config/bstack/t3-patrol.json`，schedule 见 [setup.md](references/setup.md)）。

### 权限边界
授权唯一出处：
- **维护**：全未结业务线（含自建）查命名、故障与收尾；失当改名，取证确认故障原线恢复回读；原任务已授权复审且交回后同 HEAD 新增失败审查，仅发固定复核指令恢复原线复审；本线 open PR 审查已收敛、代理交回待合并且检查通过或仅余已证实的基线失败，发固定收尾指令（`$pr-finish`）；PR 已合并的读完整收尾——给出明确下一站与交接提示词的入待交接队列（目标接手、工作树已留壳并核设备锁后 settle），确认无后续项的核来源 issue 已置完成（有来源 issue 时）、工作树已留壳并核设备锁后 settle（补做限一条对应固定消息）；其余健康/暂停/未收尾/缺交接提示词留给用户不动。
- **Fast Ship**：维护与交付均授权按[结案门槛](references/handoff.md#结案门槛)补挂合并 PR、置 `done` 并回读。保留开关状态；仅用户明确要求关闭时才关单。旧指令、关单询问或仅关闭被拒均按此重判，不列 `needsUser` 或阻塞。
- **交付**：仅派活 launched 与巡检交接目标（PR/容量/审查回执非授权）；以下仅限纳管交付。
- **代答**：代答原任务提交/推/建 PR/复审/收尾与合本线 PR（含「收敛即交回」「未授权合并」）；合他人 PR/删数据/动生产/直推强推主分支交用户。
- **验收豁免**：缺人工/实体设备验收以审查+自动化替代，写「按巡检授权豁免人工/实体设备验收」、替代证据与未测项，核余项（非 needsUser）。
- **发布择时**：必交仅剩部署/发布/分发/通知用户→不入交接不问用户，令来源 issue 协作区（`summary`，不发公开评论）写「发布由用户择时进行」及未做操作，按结案门槛核单后 settle。
- **技术归属**：归实现线与顾问，推 [收敛](references/convergence.md)；轮次与分歧非 needsUser。
- **产出**：仅消息/监听/命名/交接/状态/派活与已获授权的[跨环境核单](references/handoff.md#跨环境核单)（排障/量资源/回收归目标）；技能与提示词只读，缺口记「建议改技能」。凭据进程内用只报认证结果；非 ASCII 请求体写 UTF-8 无 BOM 文件。

## 1. 开局
Claude Code 先用当前线程的 Shell 运行脚本，核对退出码和回执。会话缺失按「Shell 缺少 MCP 会话」走定时任务指定的辅助通道或只读降级，不读取/转存其他线程凭据，不向未指定线程借用授权。

`node <P>/patrol-round.mjs start > /tmp/t3-patrol-pack.json`（缺 currentThreadId 补 `--self <id>`；退出码 2 表示 Shell 缺 MCP 会话，按下文兼容处理；派活启用时同步将各仓已关闭仍为 `todo`/`in_progress` 的 Fast Ship 问题置 `done`，`dry-run` 只查）。若 `watch.pending` 非空（例如辅助子代理会话不提供 `watch_pull_request`），主线程直接用自身原生 `watch_pull_request`（传入 `environmentId`、`threadId`、`url`）逐条代挂并记入回报。后续 review/run/finish 必传 `--dir "$DIR"`；`modelSelection` 仅用于实现、交接与恢复；warnings→「例行复核」（含「设备对照」走 [设备对照](references/snapshot.md#设备对照)），errors→「阻塞」，unreachable/带 error 跳过记一笔。

### Shell 缺少 MCP 会话

- **已指定本机 Shell 辅助代理**（定时任务或用户已明确指定目标代理及模型）：主线程仍独立负责全部研判、补货、审批（`review`）、四环境容量核实、`finish` 与汇报；仅将需要 T3 MCP 会话的单步脚本命令（`start --self <巡检线程 id>`、`patrol-evidence`、主线程审批后的 `run --dir`、`--capacity-only --self <巡检线程 id>`、核实四环境容量后的 `dispatch-queue --patrol`）按阶段委托该指定辅助用其自身会话执行一次，返回退出码与文件路径（禁止辅助改决策、自行重试、再派人或转交凭据）。该分阶段委托属于本次已授权巡检的执行通道，**不视为跨线程复用授权**；指定辅助收到巡检主线程的单步脚本委托后，确认命令限定在上述阶段且无凭据转交即可直接执行，勿以「跨线程复用授权」拒签。
- **未指定辅助或辅助不可用**：用当前线程的原生 T3 工具 `t3_environment_links`、`t3_thread_list`、`t3_thread_read` 按 [快照](references/snapshot.md) 和 [研判](references/judge.md) 只读取证，保持上面的权限边界并按环境报告异常与漏查项。没有脚本快照、容量和状态校验时不直接执行写操作或派活，列出未执行步骤及缺少的 MCP 会话。不要读取或转存其他线程的凭据。

## 2. 主代理研判

研判和补货均由主代理直接完成，不委派、不留后台任务。按 [研判](references/judge.md) 逐批读 `judge[].file`，优先使用预取证据，逐条覆盖并写入对应 `out`。仅提交完整批次给 review，临近时限记录未完成批次，预留审批、执行和记账时间。无批次也继续后续流程。

## 3. 审批与 4. 执行
1. `node <P>/patrol-round.mjs review --dir "$DIR" <已产出 out…>`：审 `$DIR/decisions.json` 与待发全文并直接改（留一句理由）：`lateReview` 按[迟到审查](references/judge.md#2-选主动作)审授权与时间，越界的自拟消息改为固定复核指令；逐条复核 `baselineReview` 的 HEAD、失败归因与交回依据；`issueReview` 或远端核单缺证先走[跨环境核单](references/handoff.md#跨环境核单)，将回读与改判写回原决策；越权交用户或删；needsUser 仅留用户授权/产品取舍/互斥要求/无法映射到环境的交接目标（无序多端的接力顺序由出队按空位自动决定、纳管线缺交接提示词令来源线补，均不属 needsUser）；合看 `snapshot.json` 的 pendingHandoffs 和各批新增/更新，按[目标端前序](references/handoff.md#目标端前序)逐端核首版、反馈修订和验收，未就绪写入对应 `launch.waitFor`；settle 仅走 run，核收尾全文（`no-followup` 必有完整收尾确认无后续段，截断即补读）、来源 issue 完成态（带来源 issue 的 `no-followup`/`release-deferred` 须确认已置 `done`）、工作树已留壳（保留待 GC 不算已回收）与 [结案门槛](references/handoff.md#结案门槛) 双证；按门槛区分证据未读全与实际未做：前者补读，后者合成一条指令；同一目标本轮最多一条收尾消息；缺输出记「研判未完成」不补取证。
2. `node <P>/patrol-round.mjs run --dir "$DIR"`（工具超时给 300 秒）：设备核验被拦先按 [结案门槛](references/handoff.md#结案门槛) 用原回执重判，证齐本轮改 settle；其余失败走 [恢复](references/recovery.md)；补救置 `results[i]=null` 重跑一次，仍败记阻塞与恢复条件。中断按原目录核对 `results` 与目标活动，已送达的补录回执，投递不明记失败留查，只续跑确认未执行项；保留原调用顺序和成功回执，不重做 review。每条调用有回执再派活。用语凭证据：已发送/排队（有 messageId/runId 未启）、已启动，执行待验证（running 或未证动作）、已执行/已完成（下轮见动作证据）。

## 5. 补货、派活与 6. 记账汇报
派活启用时，主代理按 [补货](../t3-dispatch/SKILL.md#2-补货) 逐仓处理 `dispatch.refill[].brief`，不重复生成清单。预留容量复核、出队和记账时间，余时不足即停，报告已入库结果、跳过原因、失败和续查断点。补货未完成仍按现有题库走下列流程。

`dispatch.enabled` 假或固定模型额度未恢复→暂缓建线记原因，直跑 finish（无 `--dispatch`）。否则桥接模式逐条执行下方命令中的三步，分别使用 read（容量）、write（出队）、普通 Shell（finish）。容量失败或环境缺失不派活，出队失败照常 finish，仅在 dispatch.json 有效时传 --dispatch。普通模式单命令（mode:auto 禁先 `--dry-run`，勿手工 t3_thread_read，勿 `&&` 短路 finish）：
```bash
C="$DIR/capacity.json";Q="$DIR/dispatch.json";node <P>/patrol-snapshot.mjs --capacity-only >"$C" && { node <t3-dispatch>/scripts/dispatch-queue.mjs --capacity "$C" --patrol >"$Q" || true; } && node <P>/patrol-round.mjs finish --dir "$DIR" $(node -e 'JSON.parse(require("fs").readFileSync(process.argv[1]))' "$Q" 2>/dev/null && echo --dispatch "$Q") >"$DIR/report.md"
```
按 [出队结果](../t3-dispatch/SKILL.md#出队结果) 转述 idle.reason（分列交接等待与新题未派）与 deviceGaps。以 `$DIR/report.md` 回复：「需要你决定」写缺输入/选项/默认/依据；「阻塞」写证据/补救/下责任方/可观察恢复条件（仅需用户操作移「需要你决定」）；照实留未测/豁免/审查者缺席/仅启动；缺口记「建议改技能」。完成：交接/派出有 link/回读/错误，余池有原因，finish 生成本轮 generatedAt 并推进 snapshotAt。
