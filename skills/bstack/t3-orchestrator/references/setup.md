---
config: t3-orchestrator.json
version: 2
---

# t3-orchestrator 初始化

bstack-setup 调用，写 `t3-orchestrator.json`；默认见 [route-data.mjs](../scripts/route-data.mjs)，校验见 [route-config.mjs](../scripts/route-config.mjs) 文件头。

1. **现状**：`orchestrator_capabilities` 落 `C=/tmp/t3-caps.json` → 跑 `node <技能目录>/scripts/route.mjs audit --caps-file $C` 与 `table` → 报 PROBLEM 与两池现值；v1 旧键（`routes`/`status`/`tasks`/`vision`）废弃整份重写。
2. **偏好**（答「默认」跳过，harness 一致不写）：`implementers`/`advisors`（序即优先，整组替换且互斥；池外仅点名）；`models.<key>.entries`（`{ provider, id, options? }` 整组替换，`options` 不放档位）；`models.<key>.effort`；新增须齐 `label`/`effort`/`entries`；`maxAttempts`。
3. **验证**：写配置 → `route.mjs table`（首行路径，无 `WARN 配置`）→ `audit --caps-file $C`（无不可接受 PROBLEM）→ `impl`/`advisor --caps-file $C` PICK 交用户确认。完成：PICK 获认可且 table 无配置警告。
