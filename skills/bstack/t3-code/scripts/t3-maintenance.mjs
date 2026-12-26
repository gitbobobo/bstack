#!/usr/bin/env node
// 定期维护。只接受 T3 明确认领的工作树和分支，独立于磁盘告急时的 GC 策略。
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { hostname, homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const { values: args } = parseArgs({
  options: {
    root: { type: "string" },
    repo: { type: "string", multiple: true },
    apply: { type: "boolean" },
    json: { type: "boolean" },
  },
});
const config = process.env.BSTACK_CONFIG_DIR || join(homedir(), ".config", "bstack");
const home = process.env.T3CODE_HOME || join(homedir(), ".t3");
const state = join(config, "state", "maintenance");
const settings = join(config, "t3-code.json");
const cfg = existsSync(settings) ? JSON.parse(readFileSync(settings, "utf8")) : { version: 1 };
const hours = cfg.graceHours ?? 72;
if (cfg.version !== 1 || !Number.isSafeInteger(hours) || hours < 24) throw Error("配置版本或 graceHours 错误");
if (args.apply && existsSync(join(config, "PAUSE"))) throw Error("BStack PAUSE");
const configuredRoot = args.root ?? cfg.roots?.[hostname()] ?? join(home, "worktrees");
if (![configuredRoot, ...(args.repo ?? [])].every((v) => isAbsolute(v))) throw Error("需要绝对路径");
const key = (p) => (process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p));
// T3 项目路径可能经过 Windows junction 或 POSIX 符号链接。按物理根目录
// 合并同仓库的线程与占用信息，不把项目子目录向上提升为可维护仓库。
function repoKey(path) {
  try {
    return key(realpathSync.native(path));
  } catch {
    // 历史项目可能已移走，留给下游过滤，不影响其他仓库。
    return key(path);
  }
}
// 只解析管理根，分组和叶目录仍按原名校验。历史叶目录已回收时也能匹配。
const root = repoKey(configuredRoot);
function treeKey(path, aliases = new Map()) {
  if (!path || !isAbsolute(path)) return path;
  const raw = key(path);
  if (raw.startsWith(root + sep)) return raw;
  const parts = raw.split(sep);
  for (let i = 2; i < parts.length; i++) {
    if (!/^t3-[\w-]+$/.test(parts[i])) continue;
    const base = parts.slice(0, i - 1).join(sep);
    if (!base || !isAbsolute(base)) continue;
    if (!aliases.has(base)) aliases.set(base, repoKey(base));
    if (aliases.get(base) === root) return join(root, ...parts.slice(i - 1));
  }
  return raw;
}
function linkOrUnknown(path) {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch (error) {
    return error.code !== "ENOENT";
  }
}
const cutoff = Date.now() - hours * 3600000;
const rows = [];
const note = (repo, subject, action, reason, type = "repo") => rows.push({ repo, type, subject, action, reason });
const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"), { readOnly: true });
const select = db.prepare(`SELECT t.payload_json,p.workspace_root,
  EXISTS(SELECT 1 FROM orchestration_v2_projection_runs r WHERE r.thread_id=t.thread_id
  AND r.status IN ('queued','preparing','starting','running','waiting')) AS active
  FROM orchestration_v2_projection_threads t
  JOIN projection_projects p ON p.project_id=t.project_id
  WHERE p.deleted_at IS NULL AND p.archived_at IS NULL`);
function snapshot() {
  const roots = new Map(),
    aliases = new Map();
  return select.all().map((r) => {
    if (!roots.has(r.workspace_root)) roots.set(r.workspace_root, repoKey(r.workspace_root));
    const t = JSON.parse(r.payload_json);
    return {
      ...t,
      worktreePath: treeKey(t.worktreePath, aliases),
      repo: roots.get(r.workspace_root),
      active: r.active,
    };
  });
}
const owners = snapshot();
const reload = db.prepare("PRAGMA data_version");
let cache;
function latest() {
  const version = reload.get().data_version;
  if (cache?.version !== version) cache = { version, threads: snapshot() };
  return cache.threads;
}
const allowed = args.repo?.map(repoKey);
const repos = new Set(
  allowed ?? owners.filter((t) => t.worktreePath && existsSync(join(t.repo, ".git"))).map((t) => t.repo),
);
const procOptions = {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  timeout: 15000,
  maxBuffer: 16 * 1024 * 1024,
  windowsHide: true,
};
function git(repo, ...argv) {
  return execFileSync("git", ["--no-optional-locks", "--no-replace-objects", "-C", repo, ...argv], {
    ...procOptions,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_NO_LAZY_FETCH: "1",
      GIT_SSH_COMMAND: "ssh -o BatchMode=yes",
    },
  }).trimEnd();
}
function occupiedPaths() {
  try {
    const script = fileURLToPath(new URL("./t3-worktree-gc.mjs", import.meta.url));
    const aliases = new Map();
    return JSON.parse(execFileSync(process.execPath, [script, "--occupants"], procOptions)).map((p) =>
      treeKey(p, aliases),
    );
  } catch {
    return null;
  }
}
const occupied = occupiedPaths();
if (!existsSync(root)) note("", root, "keep", "工作树根目录不存在");
function managed(dir) {
  const parts = relative(root, dir).split(sep);
  return (
    parts.length === 2 &&
    ![".", "..", ""].includes(parts[0]) &&
    /^t3-[\w-]+$/.test(parts[1]) &&
    key(realpathSync(dir)) === key(join(realpathSync(root), ...parts)) &&
    !lstatSync(dir).isSymbolicLink() &&
    !lstatSync(join(root, parts[0])).isSymbolicLink()
  );
}
function reason(threads, repo, name, path) {
  const own = threads.filter((t) => t.repo === repo && t.branch === name);
  if (
    !own.some((t) => {
      if (!t.worktreePath || !isAbsolute(t.worktreePath)) return false;
      const parts = relative(root, t.worktreePath).split(sep);
      return (
        key(t.worktreePath).startsWith(root + sep) &&
        (!path || key(t.worktreePath) === key(path)) &&
        parts.length === 2 &&
        ![".", "..", ""].includes(parts[0]) &&
        /^t3-[\w-]+$/.test(parts[1]) &&
        !linkOrUnknown(join(root, parts[0])) &&
        !linkOrUnknown(t.worktreePath)
      );
    })
  )
    return "无对应 T3 工作树记录";
  const bindings = threads.filter(
    (t) =>
      own.includes(t) ||
      (path &&
        t.worktreePath &&
        (key(t.worktreePath) === key(path) || key(t.worktreePath).startsWith(key(path) + sep))),
  );
  const merged = new Set();
  for (const t of threads.filter((t) => t.repo === repo)) {
    for (const pr of t.pullRequests ?? []) {
      if (pr.snapshot?.headBranch === name && pr.snapshot.state !== "merged") return "关联 PR 未合并";
      if (pr.snapshot?.state === "merged") merged.add(pr.url);
    }
  }
  for (const t of bindings) {
    if (t.active || t.pinnedAt || t.snoozedAt || !(t.deletedAt || t.archivedAt || t.settledOverride === "settled"))
      return "线程未终结或仍在使用";
    if (!(Date.parse(t.updatedAt) < cutoff && Date.parse(t.deletedAt || t.archivedAt || t.settledAt) < cutoff))
      return "未过宽限期或时间未知";
    if (
      (t.pullRequests ?? []).some((p) => p.snapshot?.state !== "merged" || p.watching) ||
      [t.linkedPullRequest, t.branchPullRequest].some((p) => p && !merged.has(p.url))
    )
      return "关联 PR 未确认合并";
  }
  return null;
}
function remote(repo) {
  const lines = git(repo, "ls-remote", "--symref", "origin", "HEAD", "refs/heads/*").split("\n");
  const base = lines
    .find((l) => l.startsWith("ref: refs/heads/"))
    ?.split("\t")[0]
    .slice(5);
  const refs = new Map(lines.map((l) => l.split("\t").reverse()));
  if (!base || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(refs.get(base)) || refs.get(base) !== refs.get("HEAD"))
    throw Error("远端默认分支未知");
  return { base, sha: refs.get(base), refs };
}
function worktreeBlock(dir, paths) {
  if (!managed(dir)) return "工作树越界或路径异常";
  if (!paths || paths.some((p) => p === key(dir) || p.startsWith(key(dir) + sep))) return "工作目录占用或不可验证";
  return null;
}
function cleanTree(repo, dir, name, sha) {
  if (
    key(git(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")) !==
      key(git(repo, "rev-parse", "--path-format=absolute", "--git-common-dir")) ||
    git(dir, "symbolic-ref", "HEAD") !== "refs/heads/" + name ||
    git(dir, "rev-parse", "HEAD") !== sha
  )
    return false;
  // 任一忽略目录即阻止回收，避免逐个枚举大型构建缓存。
  if (git(dir, "status", "--porcelain", "--ignored=matching", "-unormal", "--ignore-submodules=none")) return false;
  return !git(dir, "ls-files", "-v", "--stage", "-z")
    .split("\0")
    .some((l) => l && !/^H (100644|100755|120000) /.test(l));
}
function scan(repo) {
  if (key(realpathSync.native(git(repo, "rev-parse", "--show-toplevel"))) !== repo) {
    note(repo, repo, "keep", "非仓库根");
    return;
  }
  const fmt = "%(refname:lstrip=2)%00%(objectname)%00%(worktreepath)%00%(symref)";
  const list = git(repo, "for-each-ref", "--format=" + fmt, "refs/heads/t3/", "refs/heads/t3code/");
  if (!list) return;
  let tip;
  try {
    tip = remote(repo);
  } catch {
    note(repo, repo, "keep", "远端默认分支无法读取");
    return;
  }
  let merged;
  try {
    try {
      git(repo, "cat-file", "-e", tip.sha + "^{commit}");
    } catch {
      // 仅补齐对象，禁止刷新远端跟踪引用、标签、FETCH_HEAD 或触发 prune。
      git(
        repo,
        "fetch",
        "--no-prune",
        "--no-prune-tags",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--refmap=",
        "origin",
        tip.sha,
      );
    }
    merged = new Set(
      git(repo, "for-each-ref", "--merged=" + tip.sha, "--format=%(refname)%00%(objectname)").split("\n"),
    );
  } catch {
    note(repo, repo, "keep", "远端默认分支提交本机不可验证");
    return;
  }
  for (const line of list.split("\n")) {
    const [name, sha, rawDir, sym] = line.split("\0");
    const dir = treeKey(rawDir);
    const ref = "refs/heads/" + name;
    const record = (action, message) => note(repo, name, action, message, dir ? "worktree" : "branch");
    const skip = (why) => record("keep", why);
    try {
      if (sym !== "" || !/^t3(code)?\//.test(name) || ref === tip.base || tip.refs.has(ref)) {
        skip("远端同名分支仍在或引用异常");
        continue;
      }
      if (!merged.has(ref + "\0" + sha)) {
        skip("未合入默认分支");
        continue;
      }
      const why = reason(owners, repo, name, dir);
      if (why) {
        skip(why);
        continue;
      }
      const log = git(repo, "reflog", "-1", "--date=unix", "--format=%gD", ref);
      const changed = Number(log.match(/@\{(\d+)\}$/)?.[1]) * 1000;
      const ownerEnd = Math.max(
        ...owners
          .filter((t) => t.repo === repo && t.branch === name && t.worktreePath)
          .map((t) => Date.parse(t.updatedAt)),
      );
      if (!(changed < cutoff && changed <= ownerEnd)) {
        skip("分支近期变化或来源未知");
        continue;
      }
      if (
        !dir &&
        owners.some(
          (t) =>
            t.repo === repo && t.branch === name && t.worktreePath && existsSync(join(t.worktreePath, ".git")),
        )
      ) {
        skip("历史工作目录仍存在检出，需核实分支占用");
        continue;
      }
      if (dir) {
        const block = worktreeBlock(dir, occupied);
        if (block || !cleanTree(repo, dir, name, sha)) {
          skip(block || "工作树存在改动、忽略文件或特殊索引");
          continue;
        }
      }
      if (!args.apply) {
        record("candidate", dir ? "工作树（分支留待下轮）" : "本地分支");
        continue;
      }
      const now = remote(repo);
      if (
        now.base !== tip.base ||
        now.sha !== tip.sha ||
        now.refs.has(ref) ||
        reason(latest(), repo, name, dir) ||
        git(repo, "for-each-ref", "--format=" + fmt, ref) !== line
      ) {
        skip("复查时状态变化");
        continue;
      }
      if (dir) {
        if (treeKey(rawDir) !== dir || worktreeBlock(dir, occupiedPaths()) || !cleanTree(repo, dir, name, sha)) {
          skip("复查工作树未通过");
          continue;
        }
        git(repo, "worktree", "remove", "--", dir);
        record("removed", "工作树（分支留待下轮）");
      } else {
        git(repo, "update-ref", "--no-deref", "-d", ref, sha);
        record("removed", "本地分支");
      }
    } catch {
      record("error", "Git 或路径核验失败");
    }
  }
}
for (const repo of repos) {
  try {
    scan(repo);
  } catch {
    note(repo, repo, "error", "仓库、远端或默认分支提交不可用");
  }
}
// 占位壳只能移除唯一的标记文件和空目录，不递归。
const marker = ".worktree-placeholder";
function shellOnly(dir) {
  const files = readdirSync(dir);
  if (files.length !== 1 || files[0] !== marker) return false;
  const file = join(dir, marker);
  const stat = lstatSync(file);
  return (
    stat.isFile() &&
    stat.size < 1024 &&
    /^Emptied by git-prefs\/scripts\/empty-worktree\.mjs at [^\n]+\nAll contents removed at user request; the empty directory is kept only to\npreserve a bound terminal cwd\. Safe to delete once the owning thread settles\.\n$/.test(
      readFileSync(file, "utf8"),
    )
  );
}
const shellNote = (repo, dir, action, message) => note(repo, dir, action, message, "placeholder");
const seen = new Set();
for (const t of owners) {
  if (!repos.has(t.repo) || !t.worktreePath || !t.branch || !/^t3(code)?\//.test(t.branch)) continue;
  const dir = key(t.worktreePath);
  if (seen.has(dir) || !existsSync(join(dir, marker))) continue;
  seen.add(dir);
  try {
    const why = worktreeBlock(dir, occupied) || reason(owners, t.repo, t.branch, dir);
    if (why || !shellOnly(dir)) {
      shellNote(t.repo, dir, "keep", why || "非空占位目录");
      continue;
    }
    if (args.apply) {
      if (worktreeBlock(dir, occupiedPaths()) || reason(latest(), t.repo, t.branch, dir) || !shellOnly(dir)) {
        shellNote(t.repo, dir, "keep", "复查未通过");
        continue;
      }
      unlinkSync(join(dir, marker));
      rmdirSync(dir);
    }
    shellNote(t.repo, dir, args.apply ? "removed" : "candidate", "占位目录");
  } catch {
    shellNote(t.repo, dir, "error", "占位目录处理失败");
  }
}
db.close();
const counts = { candidate: 0, keep: 0, removed: 0, error: 0 };
for (const row of rows) counts[row.action]++;
const report = {
  version: 1,
  host: hostname(),
  at: new Date().toISOString(),
  root,
  apply: !!args.apply,
  counts,
  rows,
};
mkdirSync(state, { recursive: true });
const tmp = join(state, process.pid + ".tmp");
writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600, flag: "wx" });
renameSync(tmp, join(state, "latest.json"));
console.log(args.json ? JSON.stringify(report) : JSON.stringify(counts));
if (counts.error) process.exitCode = 1;
