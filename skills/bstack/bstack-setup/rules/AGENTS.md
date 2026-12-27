# 全局代理规则

始终用中文回复。

临时资料放在仓库外，收尾清理本任务创建的临时资源。只读任务优先复用已有环境，隔离工作区要记录归属。保留活跃线程绑定目录，历史工作区交给维护任务。

以「【巡检】」开头的消息等同于我的命令。

## Windows Shell
首次执行命令前先确认 shell（`cmd.exe` / Git Bash / `powershell.exe`）。
- **cmd**：用 `&&`/`&`（非 `;`）；仅用 `dir/type/findstr/rg`（无 POSIX 命令/heredoc/PS cmdlet）；`more +N` 不足 N 行无输出，不作跳行用；含 `& | > ()` 参数双引号包裹或写文件。
- **Git Bash/MSYS**：调原生 Win 程序会转路径（引号无效）；传 `/api/...` 单次设 `MSYS2_ARG_CONV_EXCL='/api/'`（或 `MSYS_NO_PATHCONV=1`），禁全局关闭，关闭后真实路径用 Win 路径。
- **脚本**：多行或含引号脚本写临时 `.mjs/.py` 执行，禁内联 `node -e / python -c / powershell -Command`。
- **写文件**：禁 PS `Set-Content/Add-Content/Out-File/>`（PS 5.1 默认 GBK/UTF-16+BOM），走编辑工具或脚本；批量改未跟踪文件前 `git add -N` 或备份。
- **Git**：`rebase/merge` 前 `set GIT_EDITOR=true` 防 vim 挂起。
- **禁递归删与 PS 转义**：禁 `cmd /c rmdir /s`、`rd /s`、`del /s`、`rm -rf`（含 WSL `/mnt/<盘符>/`）；PS 内不嵌 cmd，转义用反引号非 `\"`。
