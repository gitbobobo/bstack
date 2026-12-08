# 审计准则

## 类型与排除
- 类型：N+1 与循环串行 I/O/await、循环重复计算/编译、热路径 O(n²)、同步阻塞（主线程/事件循环 I/O、启动重活）、无界内存、列表渲染（缺稳定 key/未懒加载/未复用）、冷启动同步重活。
- 排除：固定小 n（常量小数组/枚举/小配置）；非热路径（一次性脚本/迁移/测试/示例/生成/vendor）；已靠缓存/批量/分页/并发避开（丢弃或降级）；语义误报（单次拼接非累积、循环内闭包 defer 按次释放）；缺规模代价的「可能较慢」；虚构耗时/QPS/benchmark；整体重写或纯风格。

## 语言线索与工具
命中仅线索，须开码核实调用链与规模；无工具纯阅读，不锁版本。
- 通用：循环/批量 DB/HTTP/RPC、同步 I/O、无界缓冲/缓存、启动/首屏重活。
- Go：循环内 +=、defer、正则编译、handler 逐元素查库。
- Rust/Python/JS/TS：循环内 await/ORM/HTTP、同步 fs/exec、循环内 find/indexOf/includes/filter/sort 致 O(n²)、JSON.parse(JSON.stringify(...))、多余 clone/collect（已有 clippy/linter 可作线索，缺/败跳过）。
- Kotlin(Compose)/ArkTS/Swift：LazyColumn/LazyRow items 缺 key、ForEach 未懒加载/缺 key、未复用、body/Composable/build()/aboutToAppear 重计算或同步 I/O、不稳定 List、循环内新建 DateFormatter/NSRegularExpression（须证规模或频繁重组代价）。
- 可选规则：[rules.yml](rules.yml)（排除 vendor/node_modules/生成/压缩/第三方拷贝；无 semgrep 可跳过）。

## 测量与严重级
测量取可读 profile/trace/日志/基准并注源；推断按复杂度/次数/规模/阻塞点标「推断」写依据。按已核触发、规模与代价分级，勿因模式名（N+1/主线程 I/O）自动定 P0，证据不足向下评：
- P0：热路径故障级影响（随数据量放大致卡死/ANR/OOM），触发与规模明确。
- P1：热路径明确可感知代价（掉帧、高频串行 I/O 或 await、冷启动重活），未达故障级。
- P2：真实路径局部可量化浪费（循环编译正则、多余拷贝、字符串累积拼接），影响有限。
