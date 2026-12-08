---
name: pr-finish
description: PR 收敛或要求收尾时使用：整合、清基线、合并、交接、关问题、回收分支与工作树。
---

收敛且有合并/收尾/交付主分支授权时执行（早先授权有效）。检查、合并与交接格式优先仓文档（`AGENTS.md`/贡献指南/门禁）。

1. 核对起点：PR=OPEN、HEAD==远端、工作区干净；未提交（含已验未推）先 `$git-prefs`「提交」并推。
2. 整合目标分支：`git fetch` 合 `origin/<base>`（默认 `git merge`，仓规优先）。
3. 清理基线：独立提交修目标带入的阻塞/重大风险编译/lint/测试；失败走 `$pr-review-loop`「测试失败处置」，余按「分级」记；推后跑合并前检查至远端必需检查过（隔离单列）。
4. 收尾复核：1–3 步推送沿 `$pr-review-loop` 账本预算（不重置轮数），仅核整合与基线：blocker 修推，余回（不开新修轮）；无冲突未改只等检查；超时跳过。完成：检查过、无 blocker、新意见已回。
5. 合并：仓入口或 `gh pr merge <号> --match-head-commit <HEAD>` 合复核提交。目标前进：允许直合，须最新回第 2 步，反复被拒记因走协调串行（无则报阻）。完成：PR=MERGED；T3 按 `$pr-review-loop`「监听与交付关联」撤监听留关联。
6. 分流遗留与交接：视觉按 `$pr-review-loop`「改动准入」本 PR 结清。必交后续段读 `AGENTS.md`/`.agents/skills/` 写来源/范围/验收/提示词/目标设备（纯验证交证据不造 PR）；独立建议记目标/事实/未核项交规划；测试遗留沿「测试失败处置」。无必交段写「无后续段」。
7. 关闭关联问题：全需求落地标完成，有后续 PR 留进行中。
8. 回收分支与工作树（视同明确删当前树）：删远端分支；记 `git rev-parse --path-format=absolute --git-common-dir` 与分支；辅助树 `git worktree remove --force <路径>` + `prune`；链接树 `cd` 根仅用 `node <git-prefs>/scripts/empty-worktree.mjs` 留壳，再 `git --git-dir <主git> branch -D <分支>`（主检出切回目标拉取删本地）。仅清本任务已交付无他用树，不做全盘清理。
9. 汇报：本段交付（合并提交/冲突与基线/轮次与 blocker/关联问题）；后续交接（无必交段，或提示词/去向/接手态）；回收结果（远端本地分支/辅助树/当前树留壳）。巡检复查交回执。
