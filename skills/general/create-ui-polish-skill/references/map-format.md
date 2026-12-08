# 界面地图格式

`config.json`、`screens/<id>.json`经`scripts/ui-map.mjs`读写（仅未覆盖字段手改）；轮次经`scripts/ui-shots.mjs`读写。

## config.json
```json
{"threshold":9,"batchSize":3,"platforms":["macos","ios"],"themes":["light","dark"],"families":{"desktop":["macos"],"phone":["ios"]},"registry":{"file":"p.json","list":"pages","id":"id","name":"name"}}
```
- threshold/batchSize用`ui-map config`改；platforms拆形态并沿用仓库命名；families每平台恰好一族（驱动蓝图/参照/`--family`）；registry可选，list为数组点分路径，供check/sync-registry。

## screens/&lt;id&gt;.json
```json
{"id":"login","name":"登录","priority":1,"blueprint":"auth","unsupported":{"tvos":"无"},"sources":{"*":["shared"],"ios":["ios/L.swift"]},"states":[{"id":"default","name":"默认"},{"id":"err","name":"错","gaps":{"web":"缺"}}],"scores":[{"platform":"ios","theme":"light","state":"default","score":8.4,"commit":"<SHA>","date":"2026-01-01","deductions":["未齐 -0.3"],"shot":"<hash>"}]}
```
- 文件名`<id>.json`（id同注册表/路由）；priority 1核心/2常用/3低频；blueprint指`blueprints/<名>.md`（改蓝图不自动过期，需invalidate）；platforms/themes可选（省取全集）；unsupported记原因。
- sources为过期依据（`*`共用+按平台，文件/目录，宁多勿漏共享样式）；states至少含default，gaps补齐后删；scores每格留最新（record写，invalidate写invalidated、重record清）。
- next顺位：unscored/gap（先补入口）[1] > low（<threshold）[2] > stale（sources改动含未提交或invalidate）[3] > ok（不挑）；界面按最差格归档，同档按priority→最低分。

## 截图轮次
单轮落仓库外目录；截图工具写图与`manifest.json`：
```json
{"platform":"ios","logicalWidth":360,"ignore":[{"height":96}],"shots":[{"screen":"home","theme":"dark","state":"default","file":"a.png","logicalWidth":412,"ignore":[{"x":0,"y":0,"width":9,"height":9}]}]}
```
- 单轮单平台；logicalWidth为逻辑宽（shot可覆，省取原宽）；ignore（仅PNG）清零像素区，省x/y为0、省width/height到边，顶层与shot叠加；shots须截齐出现界面除gaps外全格（verify校验，file相对或绝对）。
- 产物：prepare→`plan.json`（mode:calibrate|polish、哈希、沿用）、`sheets/`、`prompt.md`；评审员→`review.json`；merge→`scores.json`（供`record --from`/`--prev`）、`suggestions.json`（S/M/D及定调scope）；代理→`changes.json`（交代S/M，供page）。
- 画面哈希：PNG按尺寸、调色板及清零ignore后还原像素计算（无关压缩）；他格式按字节。同构建连拍compare须一致，否则不沿用。
