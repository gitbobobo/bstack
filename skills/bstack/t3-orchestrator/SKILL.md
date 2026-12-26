---
name: t3-orchestrator
description: T3 Code 多 harness 编排。复杂实现或处理 issue 时使用。
---

主代理编排，小任务直接做。

## 自主决策
技术方向/范围/修法/验证你拍板，根因+证据交付。PR 审查归 `$pr-review-loop`，独立任务准入归 `$t3-dispatch`「独立任务准入」；顾问赞同≠需求授权。
- **必派方向顾问**：两轮不收敛、跨模块方案/数据模型/协议、高风险决策；顾问只读审稿（核事实/指风险/给简案），裁决入账本。
- **仅三种问用户**：必改用户可见行为/文案/语义且无文档依据（可选改记独立建议）；不可逆越权动作（合 PR/删数据）；换路达上限。

## 选模型与开工
1. `orchestrator_capabilities` 解包落 `C=/tmp/t3-caps.json`。默认目录会截断，若 opencode 的 `omittedModels>0`，再按同一环境以 `search:"cpa/"` 补查，把返回的 opencode 模型按 id 合并至原实例的 models，保留原有实例及可用状态。点名模型仍缺时按完整 ID 补查。缺工具用 `t3-code` `acp-mcp-call`；定实现、独立审查与唯一最终验证负责人（默认自己；交接先停旧检查）。
2. 两池固定思考强度（清单见 `route.mjs table` / `scripts/route-data.mjs`），`target` 一律取 `R=<技能目录>/scripts/route.mjs`：
   `node $R impl|advisor --caps-file $C`（`impl` 非顾问，`advisor` 审查/咨询、不足递补）；点名 `named <模型> [--provider <id>]`（清单外先 `check --provider <id> --model <id> --options '<json>' --user-named`）。`PICK` JSON 作 `target`，`NEXT`/`SKIPPED` 查换路。
3. 换路 `--exclude <provider/model>`；opencode 多模型不通 `--exclude-provider opencode`；第二审查者 `--exclude-model <上个模型>`（不计换路）。`WARN 降级模式`/过期重落 `$C`；exit 1 停并列错误。

## 派活
- 只读调研和审查优先共享已有检出，审 PR 用固定 SHA 读取 Git 对象。要改代码、编译或隔离验证时才另建工作树，记录线程、仓库、路径和分支。收尾保留活跃绑定目录，终结后由维护任务复核。
- `delegate_task`：`target`=PICK JSON；`role`：`implementation/research/test`→`impl`，`review/design`→`advisor`；`mode:"async"`（唤醒见 `t3-code`「监听与唤醒」；追修/复审新建）；`interactionMode` 继承（`plan` 只出方案）；`runtimeMode:"full-access"` 显式传（防 `auto-accept-edits` 卡 shell，不高于本线程；只读靠「范围」）。记 `taskId`/`childThreadId`/`clientRequestId`（每轮不同，重试沿用，换路加序号）。
- 跑命令调研/实现/审查走 `delegate_task`（自带子代理仅无命令只读）；顾问意见裁决后转述。同树并行读 [parallel.md](references/parallel.md)；重验证/辅助树/接力定时读 [heavy.md](references/heavy.md)。共享生成物/词表（l10n/接口/绑定）先查证入背景，缺作前置。仅用户明求新线程用 `create_threads`/`t3_thread_launch`。
- 提示词 7 段：`背景`（动机/已定与否决方案）｜`任务`｜`范围`（绝对路径；`bash` 或 `cmd.exe` 明写「`&&`、仅 `dir/type/findstr/rg`、复杂脚本写临时文件」；可改/勿碰）｜`约束`（规范/技能如 `$git-prefs`、禁提交/开 PR/回滚、工具被拒即停不绕过）｜`验证`（最终负责人/最小检查禁扩全仓）｜`验收标准`｜`回报`（改动、命令/目录/源码状态/退出码/日志、未完/失败/运行中进程及归属）。

## 失败、验收与收尾
- **失败**：按 [failures.md](references/failures.md) 归类续跑（换路不先问）。卡授权（尾 `approval_request` 或长 `working` 无产物）→`task_cancel` 后 `full-access` 重派。
- **验收**：亲读 diff/日志/报告核覆盖，缺则补跑；不达标新建 `delegate_task` 带原意图/发现/异议/续跑证据（不重置换路上限）。
- **审查**：小改自审；常规 1 `advisor`（同实现模加 `--exclude-model`）；涉并发（锁/跨进程状态/PID 生命周期/清理守护）/取消边界/播放/安全/公共接口走双模型 `$code-review-panel`（第二位 `advisor --exclude-model <第一位>`，模型须不同）；合格 panel 即最终本地审查。后续轮仅核已修与回归；开 PR 前后交 `$pr-review-loop`。
- **收尾**：写收敛后唯一最终负责人全验（源码、行为核验与审查均留证据）。汇报子任务模型/换路/验收与裁决依据。维护模型池见 [models.md](references/models.md)；重任务/合并前按 `$t3-code`「收尾窗口」让路。
