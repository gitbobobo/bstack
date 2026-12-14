# 游戏开发 · 把“好玩、流畅、可靠”拆成七个任务

[返回目录](README.md) · [Rageprompt 原帖](https://x.com/poteto/status/2131783153215766591) · [作者推荐尝试的回复](https://x.com/poteto/status/2131783551976636550)

她故意用了夸张的口语。读这七条时，可以圈出每条里能检查的东西，例如回放种子、反例、帧率和实际运行结果。机器人数量和帧率都是示例目标，帖中没有报告实测成绩。

## 1. 并行做出可比较的版本

```text
spawn a fuckton of agents to megacook 5 different versions of the game in parallel. keep the best and delete the others
```

**中译**

```text
叫上一大帮智能体，火力全开，并行做出 5 个不同版本的游戏。留下最好的，其他都删掉。
```

## 2. 让失败可以重放

```text
mass swarm 10,000 headless bots to grief the map until they clip through walls, dupe loot, or crash the server. save every crash as a replay seed and don't stop until all 10,000 pass
```

**中译**

```text
一口气派出 10,000 个无界面机器人，把地图往坏里折腾，直到它们穿墙、复制战利品或把服务器搞崩。每次崩溃都保存能重放的种子，直到 10,000 个机器人全部通过才准停。
```

## 3. 让机器人钻玩法的空子

```text
swarm it hard: have bots play 1,000 matches like the most disgusting rats imaginable. find every degenerate strategy and patch out the boring ones
```

**中译**

```text
给我往狠里测：让机器人用能想象到的最猥琐、最投机的打法玩 1,000 场。找出所有让玩法失衡的策略，把其中让游戏变无聊的那些修掉。
```

## 4. 找出必须始终成立的条件

```text
effort max. find every implicit invariant in the loot and extraction loop (no dupes, no softlocks, no clipping out of bounds). prove them or hand me a counterexample. make no mistakes
```

**中译**

```text
全力以赴。找出搜刮战利品和撤离这一循环中所有隐含的不变量（不能复制物品、不能陷入无法继续的状态、不能穿出地图边界）。证明它们成立，或者给我反例。别出错。
```

## 5. 把一次故障变成长期检查

```text
turn every scuffed bug into a permanent property test so the next swarm can never reintroduce it
```

**中译**

```text
把每个糟心的 bug 都变成一条永久保留的属性测试，免得下一批智能体又把它引回来。
```

## 6. 给性能目标指定场景

```text
spawn 200 exploding cars downtown, profile until it holds 120fps, then delete half the codebase without breaking anything
```

**中译**

```text
在市中心生成 200 辆正在爆炸的汽车，持续做性能分析和优化，直到帧率稳在 120 FPS。然后在不弄坏任何功能的前提下删掉一半代码。
```

## 7. 亲自运行，再下结论

```text
stop telling me "it works." i buy tokens for you to know what the problem is. boot the game, verify it empirically, and get everybody back to work before i get really mad
```

**中译**

```text
别再跟我说“能用”。我花钱买 token，就是要你自己弄清楚问题在哪。把游戏跑起来，实际验证，趁我还没真的发火，赶紧让所有人回去干活。
```

## 连起来读 · 从一次失败到一条属性

**整理示例**　假设机器人在撤离时断线，重连后背包里多了一件物品。第 2 条让你能重放这次断线，第 4 条让你说清楚违反了什么规则，第 5 条再把规则写进测试。只要没有新的掉落或奖励，无论重试多少次，同一件战利品都只能结算一次。这样，即使下次触发问题的操作顺序变了，测试也有机会抓住它。

## 原帖词表 · 按想调整的体验查找

| 想调整什么 | 英文与中文释义 |
| --- | --- |
| 跳跃和移动 | coyote time 离开平台后仍能起跳的短暂宽限期、input buffering 输入缓冲、air strafing 空中横移、momentum preservation 动量保持 |
| 驾驶与角色物理 | weight transfer 重心转移、drift forgiveness 漂移容错、active ragdolls 主动布娃娃物理 |
| 画面和引导 | silhouette readability 轮廓辨识度、visual weenies 引导玩家前进的醒目地标、sightlines 视线通道、diegetic UI 游戏世界内的界面、invisible tutorial 隐性教学 |
| 声音 | sound occlusion 声音遮挡、audio prioritization 音效优先级、audio ducking 重点声音出现时自动压低其他音量 |
| 游戏命中反馈 | favor the shooter 命中判定偏向射击方、bullet magnetism 子弹磁吸、hit confirmation 命中确认、oneshot protection 防秒杀保护 |
| 探索和系统 | the 40 second rule (for open world games) 开放世界的 40 秒法则、systemic interactions 系统间联动、AI director AI 导演 |
| 奖励与难度 | loot gradient 战利品价值梯度、variable ratio rewards 变动比率奖励、pity timer 保底机制、economy sink 经济系统中的资源回收机制、encumbrance 负重限制、rubber banding 橡皮筋式追赶机制 |

**两个容易混淆的词**　玩家晚按了跳跃键，刚走出平台还想跳，关注 coyote time。玩家早按了跳跃键，想让角色落地后立刻跳，关注 input buffering。两者都能改善“按了没反应”，需要记录的输入时机却不同。
