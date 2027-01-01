// 巡检和出队共用同一轮的待核基线。问题来源故障不影响本地题库取证。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const read = file => JSON.parse(readFileSync(file, "utf8"));
const text = value => typeof value === "string" && value.trim().length > 0;

export function startRefill(dir, snap, dispatch, readPool) {
  const round = { generatedAt: snap.generatedAt, checkpoints: [] };
  if (!dispatch.enabled) round.disabled = dispatch.reason;
  else {
    try {
      const { state } = readPool();
      for (const [repo, entries] of Object.entries(state.repos)) {
        for (const e of entries) {
          if (e.state !== "pending") continue;
          const { id, ref, devices, checkedAt, evidenceRefs, nextCheck } = e;
          round.checkpoints.push({ repo, id, ref, devices, checkedAt, evidenceRefs, nextCheck });
        }
      }
    } catch (e) {
      round.error = e.message;
    }
  }
  writeFileSync(join(dir, "refill-check.json"), JSON.stringify(round));
  return round;
}

export function readRound(dir, snap) {
  if (!dir) throw new Error("--patrol 需要 --dir <本轮目录>");
  const round = read(join(dir, "refill-check.json"));
  const snapshot = snap ?? read(join(dir, "snapshot.json"));
  if (!Array.isArray(round.checkpoints) || !Number.isFinite(Date.parse(round.generatedAt)) ||
      round.generatedAt !== snapshot.generatedAt) throw new Error("续查基线与快照不属于同一轮");
  return round;
}

export function requireRefillReceipt(dir, round, dispatch, skip, now = Date.now()) {
  if (round.disabled) return round.disabled;
  const retry = join(dir, "refill-retry.json");
  const last = existsSync(retry) ? read(retry) : null;
  const since = last?.generatedAt === round.generatedAt ? last.at : Date.parse(round.generatedAt);
  const fresh = at => Date.parse(at) >= since && Date.parse(at) <= now;
  if (dispatch && skip) throw new Error("不能同时提交派活和跳过回执");
  if (skip === "capacity") {
    const cap = read(join(dir, "capacity.json"));
    const ef = cap.environmentsFile ?? {};
    const errors = [...(cap.unreachable ?? []), ...(ef.missing ?? []), ...(ef.unlisted ?? []),
      ...(ef.errors ?? []), ...(cap.config?.errors ?? []), ...(cap.environments ?? []).filter(e => e.error || !e.capacity).map(e => e.error || e.environmentId)];
    if (fresh(cap.generatedAt) && (errors.length || !cap.environments?.length)) {
      return `容量核验失败 ${cap.generatedAt}：${JSON.stringify(errors)}`;
    }
  }
  if (skip === "failure") {
    const f = read(join(dir, "dispatch-failure.json"));
    if (["quota", "tool"].includes(f.kind) && fresh(f.at) && text(f.error) && text(f.evidenceRef)) {
      return `${f.kind} ${f.at}：${f.error}（${f.evidenceRef}）`;
    }
  }
  const check = dispatch?.refillCheck;
  if (!round.error && check?.generatedAt === round.generatedAt && fresh(check.at) &&
      (dispatch.skipped || check.status === "complete" && !check.remaining.length ||
       check.status === "cutoff" && Date.parse(check.at) >= Date.parse(check.cutoff))) return null;
  throw new Error("本轮续查未通过，补查 remaining 后重新出队；确有容量或工具、额度故障时提交本轮失败回执");
}
