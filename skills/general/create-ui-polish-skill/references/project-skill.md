---
name: ui-polish-{{app}}
description: {{App}}界面打磨与地图：分批截图评分改到达标并维护分族蓝图。打磨/评分或增删改界面后用。
---

- 地图：`config.json`、`screens/<id>.json`（[map-format.md](map-format.md)）；蓝图：`blueprints/<名>.md`；标准：[rubric.md](rubric.md)（原样拼入提示词）。
- `ui-map`/`ui-shots` 指 `node {{本目录相对根路径}}/scripts/{ui-map,ui-shots}.mjs`（见 `--help`）。`map-format.md`、`assets/` 与两脚本由 create-ui-polish-skill 升级覆盖，仓库内容写其余文件。
- 平台族：{{各族及平台}}。「共通」全应用一致，各族「布局」仅同族对齐。

### 打磨范围与蓝图过期
- 本族首轮定调轮（评并起草「锁定/可调」，用户看图确认写入本族「布局」下 `### 打磨范围：<界面 id>`），之后打磨轮仅改「可调」不超幅（`prepare` 据该节自动判定）。放开锁定/改布局/扩幅由用户定，先改蓝图并追加「决定记录」。
- 改蓝图不自动过期。改某族「布局」涉同族，改「共通」涉全族；逐平台判：不符（区块顺序/主操作位置/状态元素增减）或存疑 → `ui-map invalidate`（支持界面/`--blueprint`/`--platform`/`--family`/`--state`/`--reason`）；仍符（措辞/补约束/决定记录/族内允许差异）或发起平台不标。

## 修改界面之后
同提交更新地图：1) 新增界面/状态：{{有注册表先登记并 `ui-map sync-registry`，}}补 `screens/<id>.json`（states/sources/blueprint/priority），新状态补截图入口或记 gaps；2) 删除界面：删地图文件{{（注册表按其规则）}}，单平台下线写 unsupported；3) 改布局/状态：同提交改蓝图、追加「决定记录」，按上节处理他平台；4) `ui-map check` 无错误无漏登（「已过期」正常）。

## 打磨一批
1. **评审员与参数**：未指定评审员（模型/harness/渠道）先问用户。阈值/批大小取 `config.json`，变更用 `ui-map config threshold/batchSize <值>` 保存随提交。
2. **挑界面**：`ui-map next --platform {{本机平台（按仓库规则或「全部平台」）}}`，得现状与同族达标参照平台。
3. **截图**：按「截图」截全格至批次下 `round-1`/`round-2`…（gap 先补入口删 gaps；可截参照平台不评分），`ui-shots verify <轮次>` 无错。
4. **评审**：`ui-shots prepare <轮次>`（有参照加 `--ref <参照>`）。开新会话原样发 `prompt.md` 作唯一消息，回复存 `review.json`，跑 `ui-shots merge <轮次> --review <轮次>/review.json` 产出 `scores.json`/`suggestions.json`。缺项同会话补齐重合并；`opened` 未全覆盖作废换新会话重评（自核先看输出，需核再开拼图）。
5. **定调（仅定调轮）**：`ui-shots page <轮次> --out <批次>/calibrate.html`，发绝对路径（可渲染 HTML 并展示），请用户确认范围与 D。写入本族「布局」`### 打磨范围：<界面 id>`（分 `锁定：`、`可调：`，每条 `- <元素>：<原因/幅度>`），追加「决定记录」提交；放开 D 先入蓝图再采纳。确认后自主跑完第 9 步。
6. **修改**：仅据 `suggestions.json`（S 建议、M 按蓝图改回、D 本轮不动）。拒超范围/违蓝图约束/冲突项，采纳项按方向幅度改。写 `changes.json`：`{"adopted":[{"id":"S1","change":""}],"declined":[{"id":"S2","reason":""}]}`（每条 S/M 有交代，每处改动对应采纳项）；未入蓝图拒改约束补「产品约束」注出处。
7. **复评**：全格重截进下轮，自第 3 步循环，`prepare` 加 `--prev <上轮>` 沿用未变格（改过布局/共通加 `--fresh`）。其一即停：全格达标；无可采纳建议；最低分连两轮未破历史最佳（后两者报卡点）。
8. **记录**：提交界面与蓝图改动，`ui-map record --from <末轮>/scores.json`，再提交地图。
9. **汇报**：`ui-shots page <round-1> ... --out <批次>/report.html`（缺交代先补 `changes.json`），发绝对路径，列前后最低分、未达标格与因、新增入口、待决 D 及 `ui-map status --platform <本机平台>`。

## 截图
三条契约：1) 单次截一轮输出图与 `manifest.json`（[map-format.md](map-format.md)）；2) 就绪断言确认进入目标状态（标记/加载/滚动到位），失败报错退出不产图；3) 同构建连拍 `ui-shots compare <A> <B>` 全一致，易变区（状态栏/时间）小框入 ignore，动画/光标等待或关闭，仍不稳写明原因（每轮重评）。拼图需 `magick` 或 `ffmpeg`（缺字体设 `UI_SHOTS_FONT`）。

{{实填：截图命令与界面×主题×状态参数（深链/夹具）；就绪断言、各平台 ignore 坐标与不稳定原因；启停清理；仓库外轮次目录（如 /tmp/ui-polish-{{app}}/<日期>/round-<n>/，不提交）；拼图工具安装；设备/模拟器并发与防抢前台约束；新增状态需改文件。}}
