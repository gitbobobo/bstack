---
name: architecture-audit
description: 架构审计：找浅 module 做深的 deepening opportunities，出中文报告。
---

找 architectural friction 与 deepening opportunities（浅 module 做深），提升可测试性与 AI 可导航性。只读：不改/提交仓库，不装依赖/工具；grilling 与重构另行发起。

1. 基线：取指定仓库/路径/方向（默认当前区），记仓名与 HEAD SHA（旧版 git show <SHA>:<path>）。
2. 探索：按[准则](references/criteria.md)；工具命中须开码核实，依赖版本查真实 registry（查不到标未核验）。
3. 核实（四关全过才纳入）：真实（SHA 上路径/行号/描述一致）；有收益（改善 locality/leverage/测试面，跳过风格/命名/投机）；可控（落点到文件/module/验收，排除整体重写）；未覆盖（对照 ADR、已有/进行中深化、既有 issue 与旧报）。
4. 报告（中文，允许零发现，结论限所查范围与方法）：
- 范围：仓库、SHA、方向与方法。
- 候选：按 Strong/Worth exploring/Speculative 分组，含短名、path:line、问题、建议、收益、验收要点。
- 未纳入（可选）：简述跳过方向。
