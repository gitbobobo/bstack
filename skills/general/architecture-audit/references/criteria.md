# 审计准则

## 必用术语（禁替）
- module：含 interface 与 implementation 的代码单元（禁替 component/service/unit/layer/wrapper）
- interface：调用方依赖面即测试面（禁替 API/signature）；implementation：interface 后实现
- depth：Deep=简 interface+丰 implementation；Shallow=interface 近似 implementation 复杂
- seam/adapter：可替换处及实现（1 adapter=假想 seam，≥2=真 seam；禁替 seam：boundary）
- leverage：单 interface 服务多调用点；locality：相关行为与缺陷集中一处

## 原则与探索
- Deletion test：删疑似浅 module，复杂度集中才算，仅挪走不算。
- 领域与 ADR：领域名从 CONTEXT.md；尊重 docs/adr/，冲突项仅摩擦大到值得重开时提并标出。
- 探索：无指定方向时先看 `git log --oneline` 热点（分散再扩大），读 CONTEXT.md/ADR，排查：理解概念跨多小 module、浅 module、为好测抽纯函数损 locality、紧耦合经 seam 泄漏、难经当前 interface 测试处，对疑似浅 module 做 deletion test。查证限环境现有工具（读码/搜引用/git/已有测试/linter/vet/semgrep）。
