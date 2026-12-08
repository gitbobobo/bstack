# 派活标签

用户打标，代理护目录与执行；无标走常规准入与技术序。优先序：`bstack:defer` > `bstack:priority` > 作者限制（他 `bstack:*` 无授权）：
- `bstack:priority`：豁免 GitHub `trustedUsers`（空名单生效），过其余准入后排无标前，同组按技术序。
- `bstack:defer`：排除自动派活，移除恢复；与 priority 并存→暂缓生效并报冲突。增派守 defer；用户点名暂缓题→经来源删 defer 回读认领记依据。

## 标签目录
初始化/增仓/每轮前检补缺失（dry-run 只查），不动已有；缺权报项目/仓/缺口且已有生效。目标=问题仓（Fast Ship `repository_url`），据配置/元数据定 GitHub 或 Forgejo（勿猜）：
- GitHub：`node <技能目录>/scripts/issue-source.mjs ensure-labels --repo <repo>`（dry-run `--check 1`）；GHE 用 `gh api --hostname <主机> repos/<owner>/<repo>/labels` UTF-8 JSON POST 补齐回读。
- Forgejo：`fj --host <URL> repo labels <owner/repo> view` → 缺项 `create <名> <色> --description <说明>` → view 复核：`bstack:priority`/D93F0B/`User priority; dispatch admission still applies`；`bstack:defer`/CFD3D7/`Defer automatic dispatch until this label is removed`。
- 未识别/无 CLI 列缺口只读继续，禁向非 GitHub 发 `gh` 写请求。Forgejo 抽核 list/show 含标签，否则停该仓报缺口。建后回读托管与 Fast Ship（随 Issue 同步，未同步报「仓库已创建，Fast Ship 待同步」，已有生效）。

## 生效与报告
每轮重读（截 shortlist 前排 defer 提 priority）保序入库；出队前回读，新 defer 移库；合并重复不带 defer；在跑线不取消。报告：优先标「用户标记优先」，未派写因，暂缓汇总数，冲突逐列，目录失败入警告。
