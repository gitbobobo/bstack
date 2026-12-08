# 升级已有的ui-polish-&lt;app&gt;

将已有`ui-polish-<app>/`对齐当前版本。文件归属见[SKILL.md](../SKILL.md)：本技能文件覆盖，仓库文件保内容对齐结构。旧分数缺shot兼容（仅首轮不沿用）。

1. 读现状：读SKILL.md、rubric.md、config.json与截图工具，`git log -- <技能目录>`辨仓库自加内容。完成：明确模板外新增段落与要求。
2. 覆盖：原样复制map-format.md、assets/、scripts/ui-map.mjs、scripts/ui-shots.mjs，跑`ui-map check`。完成：一致且无错。
3. 迁提示词：提示词现由`ui-shots prepare`拼assets/与rubric.md生成。rubric.md留打分说明与维度表（含自改维度）；对照旧提示词（原rubric.md「评审提示词」「用法要点」或review-prompt.md）与新模板，将自加要求、应用背景与演示数据迁入「评审补充」，删旧节与review-prompt.md。完成：只留维度与「评审补充」，无遗漏、无review-prompt.md。
4. 对齐SKILL.md：以[project-skill.md](project-skill.md)逐节比对：非`{{}}`正文以新模板为准；`{{}}`留已填值，新增按SKILL.md第1步补填；留自加段，冲突以新模板为准并入汇报；按模板「截图」三条核补工具并写实。完成：每节对应模板或自加段，搜不到`{{`。
5. 对齐蓝图：按SKILL.md第4步核对（既有约束/范围/决定记录不动）：笼统或「待首轮写实」布局改为本族现有实现（已打磨页按当前代码）；补易误判设计与设计文档决定并注出处；缺`### 打磨范围：<界面>`不代起草，待下次自动定调。完成：各族布局含逐界面区块顺序，新增约束有出处。
6. 跑通一次：请用户指定评审员，按SKILL.md第7步走通单界面本机平台（含连拍compare）。完成同第7步。
7. 汇报：覆盖文件；迁入「评审补充」的要求；SKILL.md冲突与处理；截图工具增补、未验证与不稳定平台；改写布局与新增约束；第6步结果。
