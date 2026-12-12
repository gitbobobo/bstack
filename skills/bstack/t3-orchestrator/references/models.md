# 模型参考

调研：2026-11-22，GPT 入口复核：2026-12-12。实时 ID 取 `orchestrator_capabilities`；池/档位/入口/`EFFORT_KEYS`/`PROVIDER_RULES` 见 [route-data.mjs](../scripts/route-data.mjs) 与 `route.mjs table`，覆盖见 [route-config.mjs](../scripts/route-config.mjs)。

## harness 与特性

- `pi`：glm/deepseek/grok/gpt 首选，经 `~/.pi/agent/cliproxyapi.json` 切渠道；`opencode-go/*`/`commandcode/*`/`opendesign/*` 不进路由。
- `codex`：gpt-6.3-astra 备用（仅 GPT），`serviceTier` 保 default。
- `acpRegistry_devin`：swe-2/opus 主入口，ID 自带档位后缀（`swe-2-high`/`claude-opus-5-5-medium`）。
- `acpRegistry_factory_droid`：备用，无 SWE-2，需 ≥0.234.0（Factory-AI/factory#9）。
- 特性：GLM 5.3 Flash 便宜多模态；SWE-2 看图、超长终端弱于 Opus；DeepSeek V4.1 Flash 便宜快弱视觉；GPT-6.3 Astra 固定 medium，顾问专用，依次走 Pi、Codex（Droid 未提供 reasoning_effort）；Opus 5.5/Grok 4.7 限额点名（Grok 慢且输出多）；不进 `MODELS` 即禁用（如 GLM 5.3 非 flash 耗 token 无视觉及旧版）。

## 夹具与更新

- 夹具 `scripts/fixtures/caps-trimmed.json`：按 entries 过滤实时 caps（留完整选项描述），`canRunChildTask`/`canRunCrossProviderChildTask` 置 `true`，`constraints` 清空。
- 来源：可用 ID 查 caps 与 `~/.pi/agent/cliproxyapi-models.json`（`stale:false`）；统一榜 cognition.com/frontiercode、cursor.com/cursorbench（Terminal-Bench/DeepSWE 自报不横比）；发布 openai.com/news、anthropic.com/news、x.ai/news、cognition.com/blog、docs.z.ai；价 help.openai.com、factory.ai/pricing；本机故障只读查 `~/.t3/userdata/statev2.sqlite`（`mode=ro`）`projection_thread_activities` 的 `runtime.error`。
- 标准：池归属/档位/点名/harness 分工仅用户改；优先第三方分与单任务成本（自报注「厂商」）；换入实现池须 cliproxyapi 可调、不低于同位 5 分且更便宜或更高分同价；移出为同厂同价/更便宜新版、落后池首 >10 分或本机反复失败；数字标来源。
- 流程：1. 比对 caps 与 entries，变化重生成夹具；2. `node scripts/route.mjs audit --caps-file <caps>`；3. 列建议表（模型/原池档位/新池档位/理由/来源）交用户确认；4. 改 `route-data.mjs` 与本页，跑 `node --test scripts/route.test.mjs scripts/route-config.test.mjs` 更日期（单机偏好改用户配置）。
