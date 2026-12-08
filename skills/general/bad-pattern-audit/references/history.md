# 历史（可选）

同仓同类去重；仅用本轮用户/调用方指定文件或状态，未指定即无历史。

- 读取：按仓过滤，按规范化类别（辅以模式名/摘要）去重。文件不存在视无历史；解析失败原样保留、告知用户、只读不写。兼容 reported 数组字段：repo/date/pattern/category（缺则按名与摘要就近判）/summary 或 description/evidence/sha/旧 issue。
- 写入：仅调用方指明写入位且有新模式时，报告后追加到 reported（或按调用方格式）：repo/date/timezone(YYYY-MM-DD+时区)/pattern/category/summary/sha/evidence。先读后写、只追加不改旧条、写同目录临时文件后改名。
