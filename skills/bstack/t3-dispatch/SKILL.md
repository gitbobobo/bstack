---
name: t3-dispatch
description: 补货题库并出队建工作树线程派活。给设备派任务或巡检派活时使用。
---

题库 `~/.config/bstack/state/t3-dispatch-candidates.json` 两段执行：**补货**（库存 < 可派池名额之和×`stock.multiplier` 或单设备适配 < 池空位）→ **出队**（仓库按上次成功派活从早到晚轮询，未派过的优先；仓内按题库顺序取 ready 复核建线）。
`S=<技能目录>/scripts`，`P=<t3-patrol>/scripts`；容量沿用 t3-patrol，盘/内存由新线重验证前自查（`t3-orchestrator`「资源不足时」）。

## 1. 前提
- `node $S/dispatch-config.mjs`：errors 停交用户；warnings 入报告；repos 空经 bstack-setup 配 [setup.md](references/setup.md)。
- 巡检由脚本判 mode(off/dry-run/auto) 与 `~/.config/bstack/PAUSE`；当面派活加 `--user` 按指定设备与数量执行。
- 定时任务巡检模式下，主线程核准容量后按 `t3-patrol` 委托指定本机 Shell 辅助代理执行单次 `dispatch-queue.mjs --capacity <文件> --patrol`，属于已授权的巡检出队执行通道（不视为缺少用户派活授权）；辅助仅用自身会话执行并返回退出码与路径，禁止重试、改参、再派人或转交凭据。

### 派活模型
巡检 `--patrol` 用固定模型；独立调用优先用户/项目指定，缺省用配置 model；未指定且额度失败按 [failures.md](../t3-orchestrator/references/failures.md) 换路。

## 2. 补货
巡检 `patrol-round start` 已代跑。独立调用（`T=/tmp/t3-dispatch`）：
`node $P/patrol-snapshot.mjs --capacity-only > $T-cap.json && node $S/dispatch-plan.mjs --capacity $T-cap.json --brief-dir $T-briefs > $T-plan.json`

主代理按 [补货规则](references/refill.md) 逐仓直接处理每份 brief，不委派。沿用题库已有结论，按 nextCheck 续查，避免跨轮重复取证。记录各仓入库结果、未完成原因和 `skip`。

## 3. 出队
刷新 `$T-cap.json` 后 `node $S/dispatch-queue.mjs --capacity $T-cap.json [--user] > $T-queue.json`；点名问题写计划跑 `node $S/dispatch-launch.mjs --plan <文件>`。

### 出队结果
- `handoffs[].blocked`：「等你授权」不建线不占池→「需要你决定」；「同需求同目标已有前序」「待前序」「待核前序交付」按[目标端前序](../t3-patrol/references/handoff.md#目标端前序)留队复核；余列目标设备/池（不可达列环境）与原因。
- `launched[]`：pending 保认领/台账算成功（下轮巡检核）；duplicate 已移库附 link；error 核验/查重失败未认领、主问题认领失败=已认领、明确/run 失败已归还留库、响应丢失保认领与 clientRequestId 暂不出队交补货 ledgerStale 对账。恢复：巡检走 [recovery.md#重试](../t3-patrol/references/recovery.md#重试)，独立走「派活模型」；已建线原线续跑，恢复后重认领归还项并 record。
- dropped 已移库、recheck 改待核；idle 逐池转述余位与 reason。交接/派出须有 link+回读态或 error+归还；额度失败补救一次或记证据。

## 4. 报告
派活（模型依据、编号/标题/设备/link/理由，dry-run 标未执行）；题库（库存/目标、移出/重核数、补货结果/断点/skip）；空位（余位+idle.reason+补货去向）；待办（归还/准备失败、警告、读写失败）。
