# 回复与宿主接口
先走 [写入隔离](pr-writes.md) 回读。`github.com`→`gh`（`<R>=repos/<repo>`）；Forgejo/Gitea→`fj`，缺/未登退 REST（`<B>=/api/v1/repos/<owner>/<repo>`，凭据：`FORGEJO_TOKEN`、`~/.agents/env/forgejo.sh`、git credential helper）。

| 动作 | GitHub | Forgejo |
|---|---|---|
| 行内回复 | `gh api <R>/pulls/<n>/comments -X POST -F in_reply_to=<首id> -F body=@<文件>` | 无 `in_reply_to`：顶层引原意见+`html_url`；落 diff 用 `POST <B>/pulls/<n>/reviews/<id>/comments`（`path`/`new_position`/`old_position`/正文，id 查 `GET <B>/pulls/<n>/reviews`） |
| 顶层评论 | `gh api <R>/issues/<n>/comments -X POST -F body=@<文件>` | `fj pr comment <PR> --body-file '<文件>'` 或 `POST <B>/issues/<n>/comments` |
| 改描述 | `gh pr edit <n> --body-file '<文件>'` | UTF-8 JSON `PATCH <B>/pulls/<n>` |
| 读评论/检查 | `gh pr view`/`gh pr checks`/`gh api … --paginate` | `fj pr view <PR> comments`/`fj pr review <PR> list -c`/`fj pr status <PR>` |

己方评论尾必带 `<!-- pr-review-loop:reply -->`（共号判据）；REST 用 UTF-8 无 BOM JSON。禁对任何评论 `PATCH`/`DELETE`（含 `fj pr edit comment`），错发补更正；改描述不受限。
