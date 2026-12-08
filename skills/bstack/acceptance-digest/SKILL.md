---
name: acceptance-digest
description: 验收清单：筛近 24h 合并 PR 中需人工验收项并生成总览页。要验收清单或定时任务点名时用。
---

产物默认 `/tmp/acceptance-digest/`（`ACCEPTANCE_DIGEST_DIR` 可改）；脚本 `<技能目录>/scripts/digest.mjs`。

## 1. 收集
`node digest.mjs collect [--hours 24] [--repo <host/owner/name>]...`
缺省取 bstack 派活与巡检全仓，输出 `prs.json`（含 `waiverHints` 验收豁免/真机未测原句）。每仓须得合并数或 `error`（`error` 原样入报告）。

## 2. 判定
逐读 `prs.json`，每合并 PR 恰好归 `accept` 或 `skip`。命中任一 → `accept`：
- **用户可感知**：新功能或界面/交互/文案/通知/默认值/对外接口变化，自动化难替代亲眼看（截图已证的一眼小改如错字/间距 → `skip`）。
- **代答取舍**：含假设/暂定/取舍/待确认，或与原 issue 出入。
- **证据缺口**：`waiverHints` 非空、合并后有待办验证，或体感类改动（外观/动效/音频/性能/手感）。
- **主路径重写**：播放/同步/登录/存储等核心链路大改（声称不变也给冒烟路径）。
- **高风险面**：数据迁移/删除、支付/权益、认证权限、发布/分发配置、外部集成；改行为或重写链路标 `risk:"high"`。

其余（局部重构/测试/文档/CI/依赖/日志/内部工具、已有回归且难复现修复）→ `skip` 附 `reason`。信息不足补读 diff/issue（GitHub `gh pr diff`，Forgejo 取 `.diff`）。

写 `verdicts.json`（`summary` 1–2 句用户视角不写文件名；`why` 命中条+缺口；`checks` 1–4 条针对主分支/最新构建的「入口→操作→预期」，未读代码可照判；`evidence` 可选）：
```json
{"projects":{"github.com/owner/name":{"accept":[{"num":12,"risk":"normal","summary":"…","why":"…","checks":["…"],"evidence":"…"}],"skip":[{"num":13,"reason":"…"}]}}}
```

## 3. 发布与汇报
`node digest.mjs publish /tmp/acceptance-digest/verdicts.json [--dry-run]`
退出码 1 补缺项重跑；退出码 2 按 `html-preview` 首次流程配好重跑。有 `accept` 按 [assets/page.html](assets/page.html) 生成 `acceptance.html` 并上传（7 天有效，按仓分组；`--dry-run` 本地预览）。

以脚本报告为底稿：首行唯一链接（或本地路径）与总待验收数 → 分仓状态行（待验收/全免验收/无合并/取数失败）→ 逐条点名高风险 PR（`#编号 标题：为什么要看`）→ 失败仓原样附错。全成功且 0 待验收仅回窗口与合并总数。
