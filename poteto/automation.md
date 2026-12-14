# 把一件日常工作交给 Bot

[返回目录](README.md) · [自动化指南原文](https://x.com/poteto/status/2123159537016533493) · [12 月 9 日再次推荐](https://x.com/poteto/status/2130372149483393160)

以客户预约为例。发一封邮件只完成了一个步骤。要判断预约是否办妥，还得看系统里有没有正确的记录、客户有没有收到确认。这两个问题能帮你从一串操作里找出真正的目标。

下面按使用场景拆开指南里的五段原话。Potato 是她随手给 Bot 取的名字，尖括号里填自己的内容。

## 1. 已经想清楚了，就说结果

```text
Hi Potato, this is the goal I want you to be responsible for: <goal>. Pick out a name and picture for yourself based on it.
```

**中译**

```text
嗨，Potato，我想让你负责这个目标：<目标>。根据这个目标，给自己取个名字、选张头像吧。
```

她还列了七种可以直接告诉 Bot 的目标，每行都是一个独立例子。

```text
Save money towards buying a new car, house, college fund for my kids
Schedule new customer bookings for my small business
Improve my customer experience for my small business so they leave me good reviews
Hire new employee for my small business
Gather feedback for my product so I can make improvements to it
Prepare slides for a weekly meeting
Build new features for my product
```

**中译**

```text
为买新车、买房或孩子上大学存钱
为我的小店安排新客户预约
改善小店的顾客体验，让顾客愿意留下好评
为我的小店招聘新员工
收集产品反馈，以便改进产品
准备周会幻灯片
为我的产品开发新功能
```

## 2. 目标说不清，就让它采访你

这段可以代替上面的开场。访谈的结束条件是你认可目标的表述。

```text
Hi Potato, I'd like you to be responsible for a goal, but I'm not sure how to best describe it. Can you ask me some questions and interview me until we have a goal that I'm happy with?
```

**中译**

```text
嗨，Potato，我想让你负责一个目标，但还没想好怎么描述最合适。你能像做访谈一样问我一些问题，直到我们把目标说清楚、让我满意为止吗？
```

## 3. 口述现有流程，先听它复述

她建议直接用语音把经验讲出来。说说平时按什么顺序做、留意哪些细节、用哪些工具、信息从哪来、怎么检查做得对不对，以及事后去哪看反馈。

```text
Potato, this is how I usually do this goal myself: <process>

I want you to think about how you can take this over completely from me. Before you begin, restate what you think my goal and process is in simple English so I can give you feedback and confirm it. I don't want you to start executing on this yet, let's focus on getting the process planned first.
```

**中译**

```text
Potato，我自己通常这样实现这个目标：<流程>

想一想，你怎样才能把这件事从我手里完全接过去。开始前，先用浅显的英语复述一下你理解的目标和流程，让我提意见并确认。现在先别执行，我们先把流程规划好。
```

看完复述，纠正误解，再让它接入需要的工具。如果某个步骤必须原样照做，交代清楚哪些地方没有调整余地。

## 4. 拿最初的目标检查流程

适合流程已经能跑、但你怀疑有多余步骤的时候。

```text
Review our process against my original goal, and if you see a way to make it better or more efficient, let me know.
```

**中译**

```text
对照我最初的目标，重新审视一下我们的流程。如果发现能做得更好或更高效的办法，请告诉我。
```

## 5. 把习惯性的判断讲清楚

```text
Potato, help me figure out what I haven't told you about this process yet. Ask me questions about how I make decisions, where I get my information, how I check the work, and when you should ask me for help. Ask one question at a time, then walk me through a few examples so I can give you feedback before we automate this.
```

**中译**

```text
Potato，帮我找出这个流程里还有哪些事我没告诉你。问问我怎么做决定、从哪里获取信息、怎么检查工作，以及你什么时候该找我帮忙。一次只问一个问题，然后带我走过几个例子，让我在实现自动化之前给你反馈。
```

拿三种真实情况试一遍，比继续补充正常流程更容易发现遗漏。

| 预约场景 | 复述时要听什么 |
| --- | --- |
| 邮件与预约系统里的时间不一致 | 哪个来源优先？什么时候需要找人确认？ |
| 服务时长不同，能接单的员工也不同 | 如何选择员工、估算时长、预留间隔？ |
| 顾客还没补齐资料 | 如何保存待办、恢复进度、避免重复建单？ |

## 运行之后，给它看结果

- **找出等待发生在哪一步。** 顾客说等太久，先把评价与当天的服务记录对应起来。她举的汽修店例子会记下到店、接待、交钥匙、开工和完工时间。用统一的订单号或客户 ID 串起记录，才能区分前台排队和维修耗时。
- **决定什么时候触发。** 先手动试几次，再按邮件、消息或固定时间启动。她提醒过，自动化也会放大低质量输出。[关于触发方式的回复](https://x.com/poteto/status/2130306877506679129)
- **额度紧张时检查例程。** 她建议请 Bot 帮忙优化用量，例程过多是她经常看到的原因。可以从重叠任务和触发频率查起，后两项是整理建议。[用量回复](https://x.com/poteto/status/2130376229849354339)
