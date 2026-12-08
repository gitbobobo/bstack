# 线程命名格式

`needsRename:true`或交接建线时读。`t3_thread_update(action:"rename",title,threadId,environmentId)`改为`<标识> <主题>[-<段>]`，宽≤20汉字（ASCII半字），禁状态/轮次/模型名（防抖动与刷新updatedAt）：
- **标识**：自身交付open PR`#<PR号>`；否则issue`INT-<号>`；均无选贴合类别词（审查/巡检/调研/实施/运维/排查等）。
- **主题**：3–10字，去feat/fix/仓库名/「实施/处理」；取task/tail/prs（不足读线程；派活附Fast Ship issue ID取`GET /api/issues/{id}`标题；均无用`<类别词> <首条消息关键词>`，禁占位词，拿到PR/issue再改）。
- **段**：多端加`-Android`/`-Windows`/`-Swift`。例：`#685 歌词-Android`、`#683 INT-1378 验收`、`INT-1550 灌队取消守卫`、`审查 #653 R4`。

## PR 归属
prs/监听含依赖，`stale-id`仅待核。以task/tail与PR仓库/分支核归属：仅本线程交付作标识，依赖留监听/任务书；未明留issue标识记依据。`renameReasons`：`raw`重写堆砌、`wide`压主题、`stale-id`核实交付再换号。**完成标准**：有归属依据与改后回读或保留理由（监听≠归属）。
