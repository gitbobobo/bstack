# 从模糊想法到可以反馈的结果

[返回目录](README.md)

## 先拿到能挑出毛病的原型

[她谈自己怎么做复杂项目](https://x.com/poteto/status/2132243920314872156)时说，边做边看，才慢慢知道自己想要什么。她会尽快做出一样具体的东西，让自己能提出有用的批评。

这和[自动化指南](automation.md)里的“先复述、暂不执行”适用于不同阶段。还在探索玩法时，先试一版才知道哪里不好玩。已经要替顾客办预约时，先确认怎么处理冲突，能避免把错误重复很多次。

### 用产品语言提出要求

她在[给 José Valim 的回复](https://x.com/poteto/status/2131840674303738211)里举了三句例子。每行是一句独立的需求。

```text
make it really fast
this shit keeps breaking
needs to support 1,000 concurrent players
```

**中译**

```text
让它跑得特别快。
这破玩意儿老是坏。
得能支持 1,000 名玩家同时在线。
```

这是她对未来模型能力的设想。今天读这三句，可以练习分别补上一个可观察的条件。哪个操作慢？什么步骤总出错？千人同时在线时，延迟和错误率能接受到什么程度？

### 让代理把提速幅度想得再大一点

[她给出的催提速原话](https://x.com/poteto/status/2130563337302004007)保留了重复、口语和小写。

```text
we need to go way faster. way, way, way, way, way, way faster. impress me. i believe in u big dawg
```

**中译**

```text
咱们得快得多。再快、再快、再快、再快、再快、再快。让我开开眼。我看好你，老兄。
```

她也[赞成看起来离谱的目标](https://x.com/poteto/status/2130720250438230217)。原帖没有跑分。实际使用时，先确认要缩短的是程序运行时间，还是代理完成工作的时间。前者可以在同一负载下测量，后者可以从执行记录里找反复等待的地方。

### 线程引用的另一组高目标

[一条转发中的引用](https://x.com/davis7/status/2128710033798214020)保留了下面四句英文。线程摘录未带出被引用帖的独立链接和署名，因此单列。

```text
• make this 100x faster
• delete half the codebase without breaking anything
• turn every bug we've ever fixed into a property test
• find all implicit invariants, formally prove them or find counterexamples
```

**中译**

```text
• 让它快 100 倍。
• 在不破坏任何功能的前提下删掉一半代码。
• 把我们修过的每个 bug 都转成属性测试。
• 找出所有隐含的不变量，形式化证明它们成立，或者找出反例。
```

## 给出对象，减少猜测

- **直接指给它看。** 她把这种交互称为 [Point and bot](https://x.com/poteto/status/2131446661243396567)。[官方演示](https://x.com/bot/status/2131436802481467495)里，先选中 Slack 讨论串、表格或日历中的某一天，再说希望提取什么。选区说明“哪一段”，问题说明“看什么”。
- **语音里逐项列举。** 她[分享的视频](https://x.com/poteto/status/2131297203998036158)里，[xQc](https://x.com/topgamerely/status/2131276592038982015)讨论游戏原型时接连说出想要的载具。从中可以借鉴的是先交代项目，再列具体对象。视频没有证明提高音量会改善结果。

## 说清效果，给实现留出空间

### 先分清自己想改什么

在[解释为什么要多学词汇](https://x.com/poteto/status/2132371862160347289)时（北京时间 2026 年 12 月 14 日 15:07），她对比了两种说法。第一句点明设计方向，第二句只表达了不满。

```text
diegetic ui
i don't like this ui, there's too much stuff on the screen
```

**中译**

```text
融入游戏世界的界面
我不喜欢这个界面，屏幕上的东西太多了。
```

**整理示例**　假设画面里一直悬着一条氧气读数。你希望它平时隐藏、快耗尽时再出现，还是希望玩家低头看潜水表就能读到它？两种改法都能减少屏幕上的元素，后者才用到了她说的设计概念。

### 说不清动作时，直接演一遍

据 [Alex 的转发案例原帖](https://x.com/alexmichael/status/2132327486491156502)（北京时间 12 月 14 日 12:11），xQc 用摄像头录下自己翻滚闪避的动作，让 Codex 把它加进游戏。@poteto 转发了这条帖子，并在 [15:10 的回复](https://x.com/poteto/status/2132372676937421277)中说自己也想借鉴。X 未显示具体转发时刻。

**整理建议**　给录像配一句说明，指出要参考哪一段、看什么。例如只参考从起身到重新站稳的节奏，角色造型和镜头角度沿用现有设计。原帖没有给出 xQc 的逐字提示词。

### 写完后，检查有没有过早指定做法

她在[同日 15:15 的回复](https://x.com/poteto/status/2132373899623178489)中提醒，工程师也会受“知识的诅咒”影响，太熟悉一种解法，可能把提示词写得过细，限制模型探索。

**练习**　回看潜水表的例子。若玩家必须能从角色佩戴的仪表读出氧气量，就保留这个验收条件。如果你只关心读数清楚、画面干净，可以让模型先展示两种方案，再决定是否需要潜水表。

## 缺少表达方式时，先学概念

她说的 [learn more words](https://x.com/poteto/status/2132279637657235527) 是认真的。[她的解释](https://x.com/poteto/status/2132279889122476512)还包括概念和心智模型。知道两个相近概念的区别，才容易说清要改哪个行为。可以从[游戏篇末尾的跳跃例子](games.md)读起。

她建议把[技术材料交给代理讲解](https://x.com/poteto/status/2130178209178112191)，也可以让它[按你容易理解的方式，从缺失的前置知识教起](https://x.com/poteto/status/2132284194713960710)。日报据此拟了一个练习，先让代理提问找出知识缺口，再一次学一个概念，用实际例子检查理解。

### 她推荐的两条命令

[推荐原帖](https://x.com/poteto/status/2132280461514924209)附了 [Cursor Plugins 仓库](https://github.com/cursor/plugins)。以下是两条独立命令，中文只解释字面意思，使用时保留英文。

```text
/reframe
/sharpen
```

**中译**

```text
换个角度重新表述问题
把要求说得更清晰、更精确
```

## 转发补充 · 别人的实践

**[James Hawkins](https://x.com/james406/status/2129970560419446914)** 用提速百倍和让狗当司机的打车服务举例。前者挑战性能上限，后者打破对产品形态的惯常假设。

**[Vjeux 的小复盘](https://x.com/Vjeux/status/2130699471885586822)** 适合代理一直在忙、进展却很慢的时候。把 Lean 模块迁到 Rust 时，逐函数编译造成大量等待。复盘提出按模块写、编辑时局部类型检查、后台完整构建。截图给出了诊断和方案，没给实测倍数。

**[Superlinear 汇集的 13 个术语](https://x.com/superlinear_fm/status/2130722441203012027)** 来自多位分享者，原帖未逐项署名。下面按你想交代的要求查词。

| 场景 | 可以说得更精确的地方 |
| --- | --- |
| 界面 | Nine-patch 九宫格拉伸，保留图片边角。Coyote time 给操作留短暂宽限。Rice the design 给终端界面做个性化美化。 |
| 架构与发布 | Blue-green deployment 蓝绿部署，方便切换与回滚。Feature flags 功能开关，分开发布与开放。Preemptive pluralization 提前考虑一对多关系。 |
| 重写或迁移 | Bit-for-bit identical 要求输出逐比特一致。Test oracle 指定判定对错的依据，例如可信的旧实现。Golden testing 保存已知正确的输出供回归比对。 |
| 优化与测试 | Hill climbing 反复试验、测量并保留改进。Tautological tests 指只重复实现逻辑、无法有效检验行为的测试。 |
| 数据建模 | Make impossible states unrepresentable 用类型排除非法状态。Parse, don't validate 把输入解析成可信的结构化类型，避免下游反复校验。 |

**练习**　迁移导出功能时，假如新旧文件看起来一样，但换行符不同，算通过吗？如果答案是不通过，可以用旧实现作 test oracle，保存几份基准文件做 golden testing，再用 bit-for-bit identical 规定比较方式。三个短语分别回答“谁说了算”“样本存在哪”“差到什么程度算失败”。
