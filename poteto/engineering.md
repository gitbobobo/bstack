# 哪些指令值得占用上下文？

[返回目录](README.md) · [工程实践长帖](https://x.com/poteto/status/2130046873268334977) · [团队协作回复](https://x.com/poteto/status/2130101150418346219) · [再次引用盲测提示词](https://x.com/poteto/status/2130894980352983076)

## 先看一条规则失败时，谁能发现它

同一个团队可以各用各的提示词。要让每个人交付的代码遵守相同标准，可以从一次具体的错误倒推检查手段。

| 经常写进提示词的话（整理举例） | 可以怎样落实 |
| --- | --- |
| 别跨层引用内部模块 | 用导入边界检查拦住违规依赖。 |
| 别再照抄旧接口 | 移除死代码和旧 API，留下可模仿的正确用法。 |
| 测试要有意义 | 做变异测试，故意改变一小段行为，观察测试会不会失败。 |
| 注意业务例外 | 先看类型或测试能否表达。剩下确实需要判断的部分，写成短指令再评估。 |

她把规则和技能看作对模型行为的[临时补丁](https://x.com/poteto/status/2130075631274623336)。存量仓库已经有的模式、lint 和测试能帮助代理，新项目则更需要人把架构定好。[新旧项目的区别](https://x.com/poteto/status/2131171538686931271)

## 纠正代理时，把检查往前移

[@poteto 原帖](https://x.com/poteto/status/2134680206749352047)（北京时间 2026 年 12 月 20 日 23:59）。她建议对代理说的是引号里的两个词。下面保留完整原句。

```text
whenever you find yourself correcting your agent, tell it to "shift left"
```

```text
每当你发现自己在纠正代理时，就让它“把检查往前移”。
```

**整理理解**　如果你在验收时才发现代理漏掉了一个已知条件，先问一句：“最早在哪一步就能看出这个错误？”把你判断对错的依据交给代理，让它在那一步检查。用刚才的错误试一次，看看检查能否真的拦住它。

**拟写示例**　“你把‘满 100 元免运费’写成了‘超过 100 元’。把检查提前到运费计算这一步。先用恰好 100 元的订单跑出失败，再修正判断。把 99.99 元和 100 元两笔订单修复前后的运费列给我看。”

**证据边界**　原帖没有指定检查方式或报告效果。例子里，金额边界已经明确，可以写成测试。如果连优惠前还是优惠后满 100 元都没说清，就先在确认需求时问清计价口径。

## 给验证留出预算

@poteto 转发的 [AI.Engineer 演讲摘要](https://x.com/aiDotEngineer/status/2134378237711241729)（原帖北京时间 2026 年 12 月 20 日 04:00，X 未显示转发时刻）提到她用 TLA+、Lean 和界面测试找错。把大部分 token 用于验证是她提到的 @copyconstruct 的做法。摘要没有给出固定比例、效果对照或逐字提示词。

**整理建议**　当代理已经跑通正常流程，还在反复润色实现时，可以让它把剩余预算用在最担心的失败情形上。以“重试不会重复扣款”为例，先看你想核实哪件事，再选检查方法。

| 想核实什么 | 可以要求的证据 | 证据的边界 |
| --- | --- | --- |
| 付款成功但回包丢失，再次提交会怎样？ | 用 TLA+ 建模，让模型检查器在给定范围内搜索重复扣款的执行顺序。 | 模型可能漏掉真实系统里的行为。 |
| 按约定的状态转换，同一订单能否扣款两次？ | 在 Lean 中列出前提，证明每个允许的转换都保持“至多扣款一次”。 | 证明依赖这些前提，实际代码还要另行核对。 |
| 用户看到超时后点重试，实际发起了几笔扣款？ | 跑界面测试，按订单号核对测试支付端的成功扣款记录。 | 一张成功页截图看不出扣款次数，一次测试也只覆盖这条路径。 |

**拟写示例**　“先停下界面调整，把剩余时间用来检查重复扣款。在测试环境模拟支付已成功、客户端没收到响应，然后从界面重试。按订单号列出两次请求和成功扣款笔数。如果看不到支付端记录，就写明只能确认哪些界面行为。”

## 完整提示词 · 盘点、删减、盲测

[12 月 4 日原帖](https://x.com/poteto/status/2128595523787431957)。这段原文包含直接删除文件内容的要求，阅读时留意第 2 步的先后顺序和第 3 步的对照条件。

```text
Audit all unstructured agent-facing text in this repo (AGENTS.md, skills, cursor rules, architecture/spec markdown docs) and replace as much of it as possible with executable code, types, lints, and tests. Then prove empirically what text actually earns its context window.

1. Inventory: list every doc, rule, and skill file, its byte size, and classify each claim into:
   - Restates code or types (delete)
   - Mechanically enforceable (convert into a linter, compiler check, typed API, or test, then delete the prose)
   - Irreducible judgment call (candidate to keep, only if concise)

2. Prune and enforce: move enforceable rules into CI/lints/tests first, delete the dead prose, and shrink root instructions to only what automated checks cannot catch.

3. Run a blinded ablation eval before keeping any remaining instructions/skills:
   - Pick 1 to 2 representative real tasks from this repo with an objective rubric and stress tests.
   - Pre-register a prune rule before running (for example: drop the larger text set unless its median beats the smaller set by at least 2 points).
   - Run 3 fresh isolated replicates per condition on clean commits that differ ONLY in the text under test:
     - A: full current instructions/skills
     - B: domain-only instructions
     - C: minimal root instructions only (0 skills/extra docs)
   - Audit transcripts for leaks (verify which files were actually opened vs just sitting in the system prompt).
   - Grade blinded diffs + built artifacts only (strip branch names, SHAs, and notes) using a separate judge model + automated probe tests.

4. Report the scorecard, which docs/skills were never opened, where extra text hurt or helped, and delete everything that fails the pre-registered prune rule. Turn any recurring failure modes into tests or lints, not new prose.
```

**中译**

```text
审查这个仓库中所有面向智能体的非结构化文本（AGENTS.md、技能、Cursor 规则、架构或规格说明 Markdown 文档），尽可能用可执行代码、类型、静态检查和测试来替代。然后用实验证明，哪些文字确实值得占用上下文窗口。

1. 盘点：列出所有文档、规则和技能文件，记录各自的字节数，并把其中每条陈述分类：
   - 重述代码或类型已经表达的内容（删除）
   - 可以机械执行（转成静态检查、编译器检查、带类型约束的 API 或测试，然后删除文字说明）
   - 必须依赖判断（只有足够简洁才考虑保留）

2. 删减并落实约束：先把能强制执行的规则移入 CI、静态检查或测试，删除失去作用的文字，把根目录指令精简到只剩自动检查发现不了的事项。

3. 决定保留任何剩余指令或技能之前，做一次盲法消融评估：
   - 从仓库里选 1 到 2 个有代表性的真实任务，配好客观的评分标准和压力测试。
   - 运行前写定删减规则（例如：除非较长文本组的中位分比较短组至少高 2 分，否则舍弃较长组）。
   - 使用干净的提交版本，各版本之间只有待测文本不同。每组在全新、隔离的环境下独立运行 3 次：
     - A：现有的全部指令和技能
     - B：仅领域相关指令
     - C：仅保留最少的根目录指令（不含技能或额外文档）
   - 检查会话记录有无信息泄漏（核实哪些文件真的被打开过，哪些内容只是出现在系统提示里）。
   - 隐去分支名、提交 SHA 和备注，只对匿名化的代码差异和构建产物评分。使用独立的裁判模型和自动化探测测试。

4. 提交评分表，说明哪些文档或技能从未被打开，额外的文字在哪里有帮助、在哪里拖了后腿。删除所有未达到预设保留条件的内容。把反复出现的失败模式变成测试或静态检查规则，别再加文字说明。
```

## 怎样读这份实验

消融就是拿掉一部分指令，看同一个任务会发生什么变化。盲评则让评分者看不到哪个版本用了更多指令。两者分别解决“改了什么”和“评分会不会受标签影响”。

**算分示例（虚构）**　短版三次得分为 6、7、8，中位数是 7。长版得 7、8、10，中位数是 8。虽然最高分达到 10，但中位数只提高 1 分，按帖中的示例仍应删去长版。长版中位数达到 9 才过线。

作者没有在这条提示词里公布实验成绩。[一位读者的四组盲测](https://x.com/kostyniuk00/status/2130040797877682680)是独立实践，与原帖的三组设计分开看。
