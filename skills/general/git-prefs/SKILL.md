---
name: git-prefs
description: git 提交、同步远程、删除当前工作树（仅限用户明确要求）。
---

## 提交
1. `git status --porcelain`；临时/忽略文件问用户：提交/`.gitignore`/删除。
2. 最小检查：源码（含脏改动）、工具链与范围一致则查原日志与退出码复用，否则补跑；败先修。
3. Conventional Commits、可审计粒度、仅应入库文件，收尾干净。

## 同步
用户要求或首次推送前执行（已开 PR 见 `$pr-review-loop`「不追目标分支」）。先 `git status --porcelain`，有改动先「提交」；未推分支优先 `rebase`，留提交，按提交时间解双方意图处理冲突，存疑问用户。

## 删除当前工作树（仅限用户明确要求）
`cd` 链接树根（子目录/主检出拒），跑 `node <技能目录>/scripts/empty-worktree.mjs`（`--dry-run` 预演）：清含 `.git`、写 `.worktree-placeholder` 留壳、主仓 `worktree prune`。禁删目录本身（`rm -rf`/`worktree remove` 自身毁终端）；清后 `git` 失败属预期。
