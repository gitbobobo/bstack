---
config: t3-dispatch.json
version: 1
---

# t3-dispatch 初始化

bstack-setup 调用，写 t3-dispatch.json 与模板；默认见 [config.defaults.json](config.defaults.json)。前提：environments.json/池名额已由 t3-patrol 配好，`~/.config/fast-ship/config.yaml` 就绪。

1. **仓库**：`node <t3-patrol>/scripts/patrol-snapshot.mjs --capacity-only` 列 canonicalKey 选仓 → 定 heavy/general 入 t3-patrol.json capacity.projects（[setup.md](../../t3-patrol/references/setup.md#3-询问偏好)）→ 问 source(仅 fast-ship)/statuses(unset,todo)/devices(缺省全含)/template(default)/baseRef(非 main 填) → `node <技能目录>/scripts/issue-source.mjs list --repo <repo> --excerpt 0` 核 project 与候选数，异常显式写 project。
2. **模板**：展示 [templates/default.md](templates/default.md)；自定义写 `~/.config/bstack/templates/<名>.md`（独占行 `{{source_block}}`，斜杠命令首行）。
3. **偏好**：model(instanceId/model/options 整组替换)、runtimeMode、limits(perRun/perDay 0=不限/maxAttempts)、trustedUsers([labels.md](labels.md) 覆盖)、stock(multiplier/maxAgeHours/recheckHours)、mode(off/dry-run/auto，初始 dry-run；当面派活不受限)。
4. **试跑**：写配置跑 `node <技能目录>/scripts/dispatch-config.mjs`（exit 0、无 warnings）→ 按 [labels.md](labels.md) 核仓类型、补目录并验标签进 list/show（每仓有结果，缺口已记）→ 按 SKILL.md 补货一次跑 `dispatch-queue.mjs --dry-run` 交用户确认（异议记「建议改技能」或调 statuses/devices）。
