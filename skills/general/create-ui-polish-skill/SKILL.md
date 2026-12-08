---
name: create-ui-polish-skill
description: 为当前仓库生成或升级界面打磨专用技能（地图、分族蓝图、截图与评分循环）。
disable-model-invocation: true
---

生成仓库专用技能 `ui-polish-<app>`，供无上下文代理按地图分批截图评分、改界面时更新地图（命令/路径/名词全取自本仓，无占位符）。已有时直接走 [upgrade.md](references/upgrade.md)。

## 文件与归属
- 覆盖（原样复制，保 `assets/`、`scripts/`）：[map-format.md](references/map-format.md)、[review-calibrate.md](assets/review-calibrate.md)、[review-polish.md](assets/review-polish.md)、[page.html](assets/page.html)、[ui-map.mjs](scripts/ui-map.mjs)、[ui-shots.mjs](scripts/ui-shots.mjs)
- 对齐模板：[project-skill.md](references/project-skill.md) → `SKILL.md`（「截图」填第 2 步入口）
- 保留：[rubric.md](references/rubric.md)（已有标准改用；「评审补充」写背景/演示数据来历/额外要求）；`config.json`、`screens/`、[blueprints/](references/blueprint.md)（第 3–4 步）

## 步骤
1. **读仓库**（从代码取证，仅未明处问用户，每项注出处）：客户端与平台（手机/平板及多形态按形态拆）及按屏宽/交互（指针/触摸/遥控/表冠）归族；全部主题、路由/导航/注册表/截图契约与已有截图/E2E/深链/fixture；各平台 `AGENTS.md`、设计规范、已确认决定、机器-平台分工、技能目录（默认 `.agents/skills/`）。
2. **准备截图工具**：产出可复用命令按界面×主题×状态截任意格，满足 [project-skill.md](references/project-skill.md)「截图」三条（扩展已有或新建统一入口，走真实渲染路径不写假页，图落仓外不提交，装 ImageMagick 或 ffmpeg）。本机可跑平台各截一格验通并将易变区入 `manifest.json` `ignore`，跑不了的写入口并标「未在本机验证」。
3. **建立界面地图**：按 [map-format.md](references/map-format.md) 建 `config.json`（默认 threshold=9、batchSize=3、families 取第 1 步）与 `screens/<id>.json`。逐平台查路由/导航/全弹层（sheet/dialog/popover/确认框/全屏覆盖）/首启引导/设置子页/独有页（有注册表先 `ui-map sync-registry`，漏登补回）；状态取代码渲染分支（加载/空/错/离线/门禁/禁用/选中/编辑/长文本等，截不到写 gaps）；填 unsupported、sources（含共享样式）、核心 priority=1；界面多按平台派只读子代理采集去重。完成：附路由/弹层核对清单，`ui-map check` 无错无漏。
4. **写蓝图**：按流程依 [blueprint.md](references/blueprint.md) 写蓝图并填 `blueprint`。「共通」写一致信息结构/状态/产品约束（含已确认决定及易误判设计：盖主题独立配置、业务圆点/徽标、演示数据重复，注出处）；各族「布局」写逐界面区块顺序与相对位置（不写打磨范围，留首轮定调）。同族不一致标「待定」列现状（跨族差异不算）。完成：全界面有蓝图、覆盖各族区块顺序、决定入约束、「待定」入汇报。
5. **生成技能**：按「文件与归属」建 `ui-polish-<app>/`，文件齐且无 `{{`。
6. **接入日常修改**：根 `AGENTS.md` 加一行指针（增删改界面后按 `ui-polish-<app>`「修改界面之后」更新地图）；将 `ui-map check`（不加 `--strict`）接入 lint/门禁。
7. **跑通一次**：请用户指定评审员，按生成技能「打磨一批」用 `ui-map next --count 1 --platform <本机平台>` 走通单界面（定调确认→复评→两轮 page→record→check）。另不改代码连拍两轮 `ui-shots compare`，差异补 ignore 或消除（做不到写入「截图」）。遇阻修技能/工具重跑；完成：蓝图有范围、地图有带哈希分、网页含两轮对比与 changes.json、check 无错、compare 一致或明因、未用技能外步骤。
8. **汇报**：技能路径、界面/状态/格数、gaps、蓝图「待定」、截图工具增改与未验证平台、第 7 步结果、门禁位置。
