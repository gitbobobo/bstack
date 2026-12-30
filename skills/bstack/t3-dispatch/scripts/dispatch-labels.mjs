// 用户意愿：来源适配器与派活排序共用，精确匹配保留标签名。
export const DISPATCH_LABELS = [
  { name: "bstack:priority", color: "D93F0B", description: "用户希望优先实现；仍需通过派活准入检查" },
  { name: "bstack:defer", color: "CFD3D7", description: "暂缓自动派活；移除此标签后恢复候选资格" },
];

export function labelPolicy(labels = []) {
  const names = new Set(labels.map((l) => String(l).toLowerCase()));
  const priority = names.has("bstack:priority");
  const deferred = names.has("bstack:defer");
  return { priority, deferred, conflict: priority && deferred };
}

// 初筛与旧题库用来源线索，正文研判写回的布尔值优先。
export function bugOf(entry) {
  if (entry.bug != null) return entry.bug;
  if ((entry.labels ?? []).some(l => /^(bug|defect|regression|缺陷)$/i.test(l))) return true;
  if (/架构[:：]|重构|无用代码|死代码/.test(entry.title)) return false;
  return /\b(?:bug|defect|regression|crash|panic|fix|CVE)\b|漏洞|越权|SQL 注入|泄露|中断|无响应|修复|缺陷|崩溃|闪退|白屏|卡死|丢失|误删|数据损坏|无法启动|无法播放|错误|失败|不生效|异常|无效|不一致|回归|错位/i.test(
    [entry.title, ...(entry.labels ?? [])].join(" "),
  );
}

export function dispatchTier(entry) {
  return (bugOf(entry) ? 0 : 2) + ((entry.priority ?? labelPolicy(entry.labels).priority) ? 0 : 1);
}
