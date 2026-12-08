# 生态与查询

## 清单与锁（按证据 SHA，不按仓名猜）
- npm/pnpm/yarn/bun：package.json(workspaces) | package-lock.json/pnpm-lock.yaml/yarn.lock/bun.lock
- pip/PyPI：requirements*.txt/pyproject.toml/Pipfile/setup.cfg | poetry.lock/uv.lock/Pipfile.lock/requirements*.lock/constraints.txt
- Gradle：build.gradle(.kts)/settings.gradle(.kts)/gradle/libs.versions.toml | *.lockfile/解析结果/gradle/wrapper/
- Cargo：Cargo.toml(workspace) | Cargo.lock
- Go：go.mod/go.work | go.sum（留意 // indirect、replace、exclude、retract）
- SwiftPM：Package.swift/Xcode 引用 | Package.resolved
- ohpm：oh-package.json5 | oh-package-lock.json5
- 其它：Maven/Pub/NuGet/Bundler/Composer/GH Actions 钉扎/容器基础镜像同法纳入点名；monorepo 逐子包清点，内部包不查 registry。

## 只读查询、约束与验证
- 声明 vs 锁：分档与漏洞区间对照锁版；无锁标「无锁」仍查 latest。
- 只读直查：直查 registry/公告 API（OSV/GHSA）或已有只读子命令（无命令用读文件+HTTP），注日期（含时区）及 URL/命令；区分预发布与 yanked/retracted。
- 禁止写入：禁止安装/升级/增删包、改清单或 lockfile、提交仓库；避开会写锁的 install/update/add/get/tidy/resolve，需锁解析策略用只读模式（如 -mod=readonly）。
- 私有源：未授权标「未核验」；禁止泄露凭证、绕过授权或改登录态。
- 约束：查 MSRV/edition/Node/Go、SDK/运行时（JDK/Android/HarmonyOS/Swift）、OS/CPU、许可证、peer/宿主/BOM/catalog 上限及 replace/yanked/retract/停维；latest 不可用改给约束内目标并注明。
- 验证建议：立即升级与拟排期可以升级须写验证法（隔离区升级跑测试/构建、核对 changelog 破坏性变更、确认脱离受影响区间），本轮不执行升级。
