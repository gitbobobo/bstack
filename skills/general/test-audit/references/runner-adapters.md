# Runner 适配六问
适配单元=执行器+入口+配置。查版本/`--help`/配置/日志，不按语言推隔离；仅对本轮候选 runner 展开六问，余记位。

## 六问
1. 发现：目录/命名/属性/手工注册、显式配置、列举副作用（加载配置/顶层/插件/外资，先读后跑），对静态清单。
2. 跳过：skip/ignore、早退、focused、重试对汇总与退出码影响；必需/可选缺依赖可见性（日志 SKIP≠skipped）。
3. 隔离：进程/线程/文件/用例并发粒度、全局/模块/单例、worker 重用/败重启/序/清理、跨树或 runner 共享端口/库/服务。
4. 时间：可控时钟/队列 vs 独立推进真线程/网络/子进程/浏览器/库；正向等待与负向观察原语。
5. 生命周期：setup/teardown/fixture/cleanup 作用域与序、败/取消回收；追所有者（可属 helper/外层）再判泄漏。
6. 已有防线：lint/注册/哨兵/泄漏守卫/预算/基线/失败库覆盖面，本地/远端验证链，报告绑源码与配置。

## 常见核验重点（非默认答案）
- JS/TS（Vitest/Jest/node:test）：pool/worker、setup 替身、异步等待、fake timers/句柄；node:test 按版核并发与 mock。
- Playwright/E2E：默认 vs `-c`、matrix/storageState/webServer/attach；context 不隔服务端态；还原原值非默认；禁写非本任务服务；核 list 副作用。
- Rust（libtest/nextest）：进程/线程/profile、内联/集成/doctest、env/静态/Tokio；paused time 不推真 I/O；`return`≠skip；panic 后台任务。
- Go：包进程边界、`TestMain`、`t.Parallel`/`t.Cleanup`/defer 败路径、缓存、`-race` 单列；单文件无 Close 不证泄漏。
- Swift：suite/进程并发、`serialized` 非全进程互斥、单例与真时间。
- JVM/Android：source set、fork/worker/协程、虚/真时间；本地与 instrumented 分记。
- 设备/自定义：手工注册、起止哨兵、runId、产物新鲜度、截断/退出码；注册序≠执行序；缺设备标未验。
- Python/他：collection/hooks、fixture scope、worker/全局模块；lint 核版与目标。

## 搜索方法
按清单搜实 API（skip/only/早退、sleep/时钟、mock/源码读、资源创建、共享写）；由 helper 反查高扇出调用者，搜资源写追读者/所有者/cleanup。行数/命中仅选样非阈值；多配置认领核有意矩阵。
