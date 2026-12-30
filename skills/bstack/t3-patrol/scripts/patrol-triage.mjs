// 分诊：把候选分成「有事」与「静默」，巡检只对有事的线程做完整取证。
//
// 每小时一轮、二十来个候选，多数结论是「在跑，不打扰」或「上轮后没变化」。逐条深读把一轮拖到 20 分钟以上，
// 却不改变动作。分诊按「上一轮以来的变化」与「跨过阈值」判定：线程有新活动、PR 有新事件、某个等待在两轮之间超时，
// 都会让它变成有事；巡检发出的消息会触发目标线程的新 run，下一轮自然回到有事，动作验证不会漏。
// 未结 PR 的停驻、pending 超时与「PR 已合并未收结」是持续条件，每轮复核；fullEveryHours 全量只兜住其余漏项。
// 上一轮研判写下 recheckAt（线程状态表 hold）且未到期时，只压住这些持续条件；新变化照常叫醒。
// 到期持续叫醒，直到实际研判更新约定，避免漏批或环境离线吞掉复查。

const FAILED = new Set(["failed", "interrupted", "cancelled"]);
const QUEUED = new Set(["preparing", "queued", "starting"]);
const RUNNING = new Set(["running", "waiting"]);

const ms = (iso) => Date.parse(iso ?? "") || 0;

// 本轮是否全量：首轮、上一轮太久以前、或距上次全量已超过 fullEveryHours。
export function fullRoundOf(lastRound, { fullEveryHours }, now = Date.now()) {
  if (!lastRound?.snapshotAt) return { full: true, reason: "没有上一轮记录" };
  const since = ms(lastRound.snapshotAt);
  const lastFull = ms(lastRound.lastFullAt ?? lastRound.snapshotAt);
  if (now - since > 3 * 3600 * 1000) return { full: true, reason: "上一轮距今超过 3 小时" };
  if (lastRound.lastFullAt == null || now - lastFull >= fullEveryHours * 3600 * 1000) return { full: true, reason: `距上次全量已满 ${fullEveryHours} 小时` };
  return { full: false, since: lastRound.snapshotAt };
}

// T3 Code 新版 t3_thread_read(view:"activity") 的 command_execution 使用 commandInput/commandOutput（不含 text）；
// 统一抽取命令输入与完整文本并兼容旧版 "$ <cmd>\n<out>" 的 text 格式。
export function commandInputOf(item) {
  if (!item) return "";
  if (typeof item.commandInput === "string" && item.commandInput.trim()) return item.commandInput.trim();
  if (typeof item.text === "string" && item.text.trim()) return item.text.replace(/^\$ /, "").split("\n")[0].trim();
  if (typeof item.commandDescription === "string" && item.commandDescription.trim()) return item.commandDescription.trim();
  return "";
}

const clipPart = (s, n) => {
  const t = String(s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…[截断，共 ${t.length} 字]` : t;
};

const clipOutput = (s, n) => {
  const t = String(s ?? "").trim();
  if (t.length <= n) return t;
  if (n < 80) return clipPart(t, n);
  const head = Math.floor(n * 0.35);
  const tail = n - head;
  return `${t.slice(0, head)}…[中间省略 ${t.length - n} 字]…${t.slice(-tail)}`;
};

export function commandTextOf(item, limit = null) {
  if (!item) return "";
  if (item.type === "command_execution" && (item.commandInput != null || item.commandOutput != null || item.commandDescription != null)) {
    const input = String(item.commandInput ?? "").trim() || String(item.commandDescription ?? "").trim();
    const output = String(item.commandOutput ?? "").trim();
    const full = [input ? `$ ${input}` : "", output].filter(Boolean).join("\n");
    if (!full) return String(item.text ?? "");
    if (!limit || full.length <= limit) return full;
    if (input && output) {
      const inBudget = Math.max(80, Math.floor(limit * 0.4));
      const outBudget = Math.max(80, limit - inBudget);
      return `$ ${clipPart(input, inBudget)}\n${clipOutput(output, outBudget)}`;
    }
    return input ? `$ ${clipPart(input, limit)}` : clipOutput(output, limit);
  }
  const text = String(item.text ?? "");
  return limit ? clipPart(text, limit) : text;
}

// 只凭明确的 POSIX `nohup … &` 启动加工具超时判 bgKills；cmd 的 `&` 是顺序分隔符。
// 缺少 shell 元数据时保守识别，其余后台/存活问题交给持续停驻超时分支核验。
// items 是 activity 条目，兼容 commandInput/commandOutput 与旧版 text（形如 "$ <命令>\n<输出>"）；屏蔽引号与转义里的字面量。
const BG_LAUNCH = /(?<![&>|])&(?![&>])/;
const NOHUP = /(?:^|[;&|])\s*(?:\/\S*\/)?nohup\s/;
const shellCode = (cmd) => cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"|\\./g, " ");
export function bgKillsOf(items) {
  const hits = (items ?? []).filter((i) => {
    if (i.type !== "command_execution") return false;
    const hasStruct = i.commandInput != null || i.commandOutput != null;
    const cmd = hasStruct ? String(i.commandInput ?? "") : String(i.text ?? "").replace(/^\$ /, "").split("\n")[0];
    const out = hasStruct ? String(i.commandOutput ?? "") : String(i.text ?? "").split("\n").slice(1).join("\n");
    const code = shellCode(cmd);
    return NOHUP.test(code) && BG_LAUNCH.test(code) && /timed out/i.test(out);
  });
  if (!hits.length) return null;
  const last = hits.at(-1);
  const sample = (last.text != null ? String(last.text).split("\n")[0] : commandInputOf(last)).slice(0, 200);
  return { count: hits.length, lastAt: last.updatedAt ?? null, sample };
}

// 线程停在资源不足时按约定留下的标记（t3-orchestrator「资源不足时」）：最后一条消息首行以它开头。
export const WAIT_MARK = "【等待资源】";

// c 是快照候选（含 prHealth 判定字段、waitingResources）；since 是上一轮快照时间（全量时为 null）；
// deviceFreed 表示这台设备的占用比上一轮少了（有线程结束，资源可能已释放）。
export function prGateFailed(h) {
  return /^(Conflicting|DIRTY)$/i.test(h.mergeable) || Boolean(h.failChecks?.length) ||
    h.checks?.some((ck) => ck.state === "failure") || /^(REQUEST_CHANGES|CHANGES_REQUESTED)$/i.test(h.headReview?.state ?? "");
}

const PERSISTENT = /^(?:待核监听|PR 门禁未通过|未结 PR 停驻超时|PR 已合并未收结|消息沉默|久审|待交接未销账|待交接排队建线|待交接等待接手|待交接等用户决定)$|久未出结论$|HEAD 无审查与检查$/;

function handoffReasonsOf(c, { thresholds, now, hold }) {
  const h = c.pendingHandoff;
  if (!h) return [];
  // 已建线的交接：目标异常、排队超时或已出现实质工作活动时立即唤醒验收；仍在准备或刚启动则走持续等待（可被 recheckAt 压住）。
  if (h.launchedThreadLink) {
    const t = c.handoffTarget;
    if (!t) return ["待交接未销账"];
    if (t.error || FAILED.has(t.status)) return ["交接目标异常"];
    if (QUEUED.has(t.status) && ms(t.queuedSince) && now - ms(t.queuedSince) > thresholds.queuedMinutes * 60000) return ["交接目标排队超时"];
    if (t.hasWorkActivity) return ["交接目标已有进展"];
    return ["待交接等待接手"];
  }
  // 等用户授权的交接由报告直接呈报「需要你决定」，不每轮重判；到期或来源变化再复核。
  if (h.needsUser) return ["待交接等用户决定"];
  // 容量等待可静默，前序缺证却只能由研判解除。
  if (c.needsPredecessor) return ["待核前序交付"];
  if (h.launch || h.candidates?.length) return ["待交接排队建线"];
  // 未写 launch 的阻塞交接：目标仓库所在池出现空位时立即唤醒复核阻塞是否已解除（无 hold 时原样报「待交接未销账」）。
  if (c.handoffTargetPoolReady && hold?.recheckAt) return ["交接目标池有空位"];
  return ["待交接未销账"];
}

export function triageOf(c, { since, thresholds, now = Date.now(), deviceFreed = false, resourceWakeHours = 3, hold = null }) {
  const reasons = [];
  const s = since ? ms(since) : null;
  const after = (iso) => s !== null && ms(iso) > s;
  const overdue = (iso, minutes) => ms(iso) > 0 && now - ms(iso) >= minutes * 60000;
  const crossed = (iso, minutes) => {
    // 截止时间落在 (上一轮, 本轮] 之间：等待在两轮之间超时。
    const due = ms(iso) + minutes * 60000;
    return ms(iso) > 0 && due <= now && (s === null || due > s);
  };

  if (s === null) reasons.push("全量");
  // 交接按目标状态与是否已写 launch 精细分诊：就绪待建线/等待中可受 recheckAt 压制，目标进展/异常/目标池空出立即叫醒。
  if (c.pendingHandoff) reasons.push(...handoffReasonsOf(c, { thresholds, now, hold }));
  if (c.scope === "pr-closeout" && c.needsWatch) reasons.push("待核监听");
  if (c.incomplete || c.error) reasons.push("取证失败");
  if (c.fault === "stalled-queued") reasons.push("运行久无活动且有排队回执");
  if (FAILED.has(c.status)) reasons.push("失败");
  if ((c.pendingRequestCount ?? 0) > 0) reasons.push("待答请求");
  if (QUEUED.has(c.status) && ms(c.lastRunEndedAt) && now - ms(c.lastRunEndedAt) > thresholds.queuedMinutes * 60000) reasons.push("排队超时");
  // 不论在跑还是停着：每次都白白丢掉一轮验证，上一轮以来出现过就叫醒。
  if (c.bgKills && (s === null || after(c.bgKills.lastAt))) reasons.push("后台进程随超时被杀");

  if (RUNNING.has(c.status)) {
    if ((c.recentToolCalls ?? 0) >= 10 && (c.distinctRecentCommands ?? 99) < thresholds.minDistinctCommands) reasons.push("疑似空转");
    // 优先看最近实质活动时间（未四舍五入），避免在跑且持续执行工具的线程因未发长消息被误报沉默；缺失时回退消息沉默。
    const silentMs = Number.isFinite(c.lastActivityAt) ? now - c.lastActivityAt : null;
    if (silentMs !== null) {
      if (silentMs > thresholds.silenceMinutes * 60000) reasons.push("消息沉默");
    } else if ((c.minutesSinceLastMessage ?? 0) > thresholds.silenceMinutes) {
      reasons.push("消息沉默");
    }
  } else if (!QUEUED.has(c.status)) {
    if (after(c.lastMsgAt) || after(c.lastRunEndedAt)) reasons.push("上轮后有新活动");
    const hasOpenPr = (c.prHealth ?? []).length > 0 || (c.prs ?? []).some((p) => /:open\b/.test(p));
    const lastActivity = Math.max(ms(c.lastMsgAt), ms(c.lastRunEndedAt));
    if (hasOpenPr && lastActivity > 0 && now - lastActivity >= thresholds.silenceMinutes * 60000) reasons.push("未结 PR 停驻超时");
    // 候选只含未 settle 线程：PR 全部合并后线程仍在，就是收尾、交接或 settle 漏了一步。
    if (!hasOpenPr && !c.pendingHandoff && (c.prs ?? []).some((p) => /:merged\b/.test(p))) reasons.push("PR 已合并未收结");
    for (const h of c.prHealth ?? []) {
      if (prGateFailed(h)) reasons.push("PR 门禁未通过");
      if (after(h.latestAt) || after(h.headAt)) reasons.push(`${h.pr} 有新事件`);
      // 结论可能是 HEAD 上的 review，也可能是检查状态（审查服务常写成提交状态）。
      for (const ck of (h.checks ?? []).filter((x) => x.state === "pending")) {
        if (overdue(ck.at, thresholds.reviewWaitMinutes)) reasons.push(`${h.pr} ${ck.name} 久未出结论`);
      }
      if (!h.headReview && !(h.checks ?? []).length && overdue(h.headAt, thresholds.reviewWaitMinutes)) reasons.push(`${h.pr} HEAD 无审查与检查`);
    }
    if ((c.prs ?? []).some((p) => p.includes("(stale)"))) reasons.push("结论未消费");
    if ((c.prs ?? []).some((p) => p.includes("(health-unavailable)"))) reasons.push("PR 实况缺失");
    if (crossed(c.lastMsgAt, thresholds.idleQuestionMinutes) && /[？?]\s*$/.test(String(c.tail?.at(-1) ?? ""))) reasons.push("提问久未答");
    // 等资源的线程靠巡检叫醒：设备空出名额，或等待在两轮之间满 resourceWakeHours。
    if (c.waitingResources) {
      if (deviceFreed) reasons.push("设备空出名额，资源可能已释放");
      if (crossed(c.waitingResources.at, resourceWakeHours * 60)) reasons.push(`等待资源已满 ${resourceWakeHours} 小时`);
    }
  }

  // 久审本身不叫醒线程：M2 有重发窗口，上一轮已审计且没有新变化时再看一遍只是重复。有别的变化或全量时才一并审。
  if (c.needsConvergenceAudit && reasons.length) reasons.push("久审");
  if (hold?.recheckAt && ms(hold.recheckAt) <= now) reasons.push(`复查到期：${hold.waitFor ?? hold.kind ?? "上轮约定复查"}`);
  let uniq = [...new Set(reasons)];
  const held = hold?.recheckAt && ms(hold.recheckAt) > now && uniq.some((r) => PERSISTENT.test(r));
  if (held) uniq = uniq.filter((r) => !PERSISTENT.test(r));
  if (uniq.length) return { triage: "hot", triageReasons: uniq };
  if (held) return { triage: "quiet", triageReasons: [`等待中：${hold.waitFor ?? hold.kind ?? "上轮已处置"}（${hold.recheckAt.slice(5, 16)} 复查）`] };
  return { triage: "quiet", triageReasons: [RUNNING.has(c.status) || QUEUED.has(c.status) ? "在跑，信号正常" : c.waitingResources ? "等待资源" : "上轮后无变化"] };
}
