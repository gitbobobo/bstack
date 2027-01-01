---
name: bstack-setup
description: bstack 设备初始化、全局规则同步与技能偏好配置入口。仅限用户主动调用。
disable-model-invocation: true
---

配置目录 `~/.config/bstack/`（`BSTACK_CONFIG_DIR` 可改），JSON 格式，技能只读、缺省用默认。脚本在 `<技能目录>/scripts/`；各技能字段与验证见其 `references/setup.md`。

## 流程
1. **设备初始化**：按「设备初始化」同步规则并体检（仅改偏好且已初始化跑 `--check`）。
2. **配置同步**：`node scripts/config-repo.mjs status`
   - `repo:true` → `pull`，失败即停报，禁在分叉配置上写入。
   - `repo:false` → 问是否私有仓同步：新建先 `fj`/`gh repo create bstack-config --private` 再 `init --remote <url>`；已有跑 `clone <url>`（非空说明改名 `.bak-<时间戳>` 保留，确认加 `--backup-existing`，克隆后对比备份问是否并入独有偏好）；不同步继续。
3. **选技能**：`node scripts/discover.mjs`，列「技能/配置/状态」表问本次项；提醒 `outdated/broken`，`newer` 先 `npx skills update -g`，`invalid` 报技能缺陷。
4. **逐个配置**：读所选 `setup.md`，逐个提问、写入、验证，完成一个再下一个。
5. **提交同步**：仓库模式每完一技能跑 `commit -m "chore(<技能名>): <改了什么>"`（推失败留本地并报，下次重推）。

完成：体检退出 0、所选验证全过、仓库模式 `dirty` 空且 `ahead:0`；未通过项写明原因与下一步。

## 写配置
- 先读现文件，仅改问到的键；`environments.json` 多技能共用，禁整份覆盖。
- 只写异于默认的键 + `version`（取 `setup.md`）；恢复默认删键。2 空格缩进，UTF-8 无 BOM，末尾换行。
- 禁写密钥（凭据留原位：`~/.config/fast-ship/`、gh/fj 登录、T3 `request_secret`；必落盘放 `secrets/`）。`secrets/、PAUSE、state/` 仅留本机不入库。

## 技能接入
在 `references/setup.md` 写 frontmatter `config: <技能名>.json`、`version: 1`（变更 +1 并写迁移），正文含提问（附默认）、结构与验证。

## 设备初始化
将 `rules/AGENTS.md` 链接到各 harness 全局路径（清单见 `setup-env.mjs` `TARGETS`，项目规则优先），并体检 CLI/本机工具/Cargo 缓存（只报不装）。

1. `node scripts/setup-env.mjs [--check]`（Win 或无符号链接权限加 `--copy`）；退出 0 且各 harness 为「已链接」或「副本一致」即完成。
2. 跟进：
   - `<文件>.bak-<时间戳>` 提醒核对合并；旧 `setup-env` 链接直接改指不备份（迁移后跑 `npx skills remove setup-env -g -y`，`--copy` 内容一致免处理）。
   - `cargo-nextest` 报 PATH 不可见 → 在代理实际启动环境补 PATH，新代理跑 `cargo nextest --version` 验证。
   - 已装 `sccache` 自动写 `$CARGO_HOME/config.toml` 的 `[build] rustc-wrapper`（已有 wrapper 或设 `RUSTC_WRAPPER` 不覆盖，改前备份）。
   - 用 `codex --version` 核对 CLI。保留原 `codex` 登录，为 `codex-cpa` 指定独立的 `~/.codex-cpa`，同步全局规则和技能。用 `orchestrator_capabilities` 确认两个 Flash 模型和推理档位。

**边界**：全局规则仅保加载，`delegate_task` 硬约束仍原文写 prompt；仓规放各仓 `AGENTS.md`，通用约定只改 `rules/AGENTS.md`（`--copy` 机器重跑）；不装 CLI 不改项目，装技能走 `docs/setup.md` 的 `npx skills`。
