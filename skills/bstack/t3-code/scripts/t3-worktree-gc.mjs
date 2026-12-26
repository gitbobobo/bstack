#!/usr/bin/env node
// t3-worktree-gc.mjs — 回收 ~/.t3/worktrees/ 下「其他已终结线程」留下的孤儿工作树。
//
// 背景：T3 线程把工作区绑定到工作树后没有解绑接口；绑定中的目录被删会让该线程
// 的终端永久失效（spawn 在命令运行前失败，cd 救不回来）。所以本脚本只回收
// 「没有任何存活线程绑定」的工作树；调用者自己所在的工作树同样永不删除——
// 自己工作树的回收交给后续会话收尾时跑本脚本。
//
// 用法：
//   node t3-worktree-gc.mjs              # dry-run：逐目录打印结论，不删任何东西
//   node t3-worktree-gc.mjs --apply      # 真正执行回收
//   node t3-worktree-gc.mjs --root <dir> # 单独指定扫描根
//   node t3-worktree-gc.mjs --purge-build [--apply]
//                                        # 对因脏树/未推送等 git 原因保留的工作树，
//                                        # 只删可重建的构建产物目录（见 purgeTargets）
//   --measure-size                       # 显式运行 du 统计候选产物大小（可能慢）
//   --diagnose                           # 对已阻断的树也收集 git 原因
//   --no-external                        # 不检查扫描根之外的临时工作树（见 externalCandidates；--root 时自动关闭）
//   --path <dir>                         # 可重复；只检查明确目标，关闭其他树发现
//   --disposable                         # T3 根内临时树：ignored 数据不扫描、可丢弃
//   --delivered-head <完整SHA>            # 单目标快清理：调用者已核实交付的 HEAD，免联网
//   --verify-budget-ms <毫秒>             # 交付验证共享截止窗口（默认 10000，单树最多 5000）
//   --sync-delete                        # 强制同步并行删除文件，不走原子移入回收站 + 后台清扫
//
// 日常收尾用 --disposable --path ... --apply，不顺带全盘 GC 或先预演一遍。
// 性能架构：
//   - 纯 FS 解析工作树元数据（.git / commondir / HEAD / packed-refs / worktrees 注册表 /
//     二进制 index 的 assume-unchanged、skip-worktree 与 gitlink 子模块），零冗余 git 启动；
//   - 合并单次 git --no-optional-locks status --porcelain=v1 -z -unormal --no-renames
//     [--ignored=matching]；良性目录段（node_modules/.build/target 等）整目录跳过不展开，
//     只用纯 JS 遍历非良性 ignored 目录检出凭据与嵌套仓库；
//   - 跨树并发扫描与跨仓库并发 fetch（--no-tags --no-recurse-submodules），同仓库共享单次
//     fetch Promise；纯 FS 匹配 refs/remotes/origin/* 精确 tip 免 for-each-ref；
//   - SQLite 复用只读连接 + PRAGMA data_version 变更检测 + 父目录 realpath 缓存 + 排序前缀索引；
//   - POSIX 进程占用异步并行执行：Linux 优先直读 /proc，macOS 优先自检版 libproc，回退 lsof -n -P -w；
//     删除复查按批共享占用快照，绑定线程已全终结的目录复查跳过重扫；
//   - 默认 --apply 将待删工作树原子 rename 到 <T3CODE_HOME>/.worktree-gc-trash 后由分离后台进程并行
//     unlink，并按仓库合并 worktree prune 与并行删分支；--purge-build --apply 与 --sync-delete 使用
//     同步分片并行删除（--purge-build --apply 同时同步清空历史回收站，确保磁盘空间立即释放）。
//
// 环境变量 T3CODE_HOME 覆盖 ~/.t3（worktrees=<home>/worktrees、
// 数据库=<home>/userdata/statev2.sqlite），主要给测试夹具用。

import { execFile, spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
} from "node:fs";
import * as fsp from "node:fs/promises";
import { createRequire } from "node:module";
import { cpus, homedir, platform } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const req = createRequire(import.meta.url);
const SELF_PATH = fileURLToPath(import.meta.url);
const TRASH_DIR_NAME = ".worktree-gc-trash";

// ---------- 并行分片删除（供后台回收站清扫、--sync-delete 与 --purge-build 共用） ----------
// 全局信号量限制同时活跃的 fsp.rm 并发度（避免多棵树并发删除时 100+ 协程争抢单卷元数据锁）
const MAX_RM_CONCURRENCY = 12;
let activeRmWorkers = 0;
const rmWaiters = [];
async function withRmSlot(fn) {
  if (activeRmWorkers >= MAX_RM_CONCURRENCY) {
    await new Promise((r) => rmWaiters.push(r));
  }
  activeRmWorkers++;
  try {
    return await fn();
  } finally {
    activeRmWorkers--;
    if (rmWaiters.length) rmWaiters.shift()();
  }
}

async function parallelRm(dir, concurrency = 8) {
  let st;
  try {
    st = await fsp.lstat(dir);
  } catch (e) {
    if (e?.code === "ENOENT") return;
    throw e;
  }
  if (!st.isDirectory()) {
    await withRmSlot(() => fsp.rm(dir, { force: true, maxRetries: 3, retryDelay: 200 }));
    return;
  }
  const topEnts = await fsp.readdir(dir, { withFileTypes: true }).catch(() => null);
  if (!topEnts) {
    await withRmSlot(() => fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
    return;
  }
  const queue = [];
  const secondLevelDirs = [];
  for (const e of topEnts) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const subEnts = await fsp.readdir(p, { withFileTypes: true }).catch(() => null);
      if (subEnts && subEnts.length > 4) {
        for (const se of subEnts) queue.push(join(p, se.name));
        secondLevelDirs.push(p);
        continue;
      }
    }
    queue.push(p);
  }
  if (queue.length) {
    let idx = 0;
    const worker = async () => {
      while (idx < queue.length) {
        const target = queue[idx++];
        await withRmSlot(() => fsp.rm(target, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
  }
  for (const p of secondLevelDirs) {
    await fsp.rm(p, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  }
  await fsp.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
}

async function drainTrashDir(trashRoot) {
  if (basename(trashRoot) !== TRASH_DIR_NAME) return;
  let st;
  try {
    st = lstatSync(trashRoot);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  let ents;
  try {
    ents = readdirSync(trashRoot);
  } catch {
    return;
  }
  if (ents.length) {
    await runPool(ents, Math.min(8, ents.length), async (name) => {
      try {
        await parallelRm(join(trashRoot, name), 8);
      } catch {}
    });
  }
  try {
    rmdirSync(trashRoot);
  } catch {}
}

async function runPool(items, concurrency, fn) {
  const results = new Array(items.length);
  if (!items.length) return results;
  let next = 0;
  const n = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        results[i] = await fn(items[i], i);
      }
    })
  );
  return results;
}

// 内部后台回收站清扫入口：必须早于参数校验与任何输出执行。
if (process.argv[2] === "--reap-trash" && process.argv.length === 4) {
  const trashRoot = resolve(process.argv[3]);
  if (basename(trashRoot) !== TRASH_DIR_NAME) process.exit(2);
  await drainTrashDir(trashRoot);
  process.exit(0);
}

// ---------- 参数 ----------
const args = process.argv.slice(2);
const usage = "用法：node t3-worktree-gc.mjs [--apply] [--purge-build [--measure-size]] [--diagnose] [--root <dir>] [--no-external] [--path <dir> ...] [--disposable [--delivered-head <sha>]] [--verify-budget-ms <毫秒>] [--sync-delete]";
let apply = false;
let rootOverride = null;
let purgeBuild = false;
let measureSize = false;
let diagnose = false;
let external = true;
let disposable = false;
let deliveredHead = null;
let verifyBudgetMs = 10000;
let syncDelete = false;
const targetPaths = [];
for (let i = 0; i < args.length; i++) {
  if (args.length === 1 && args[i] === "--occupants") continue;
  if (args[i] === "--apply") apply = true;
  else if (args[i] === "--purge-build") purgeBuild = true;
  else if (args[i] === "--measure-size") measureSize = true;
  else if (args[i] === "--diagnose") diagnose = true;
  else if (args[i] === "--no-external") external = false;
  else if (args[i] === "--disposable") disposable = true;
  else if (args[i] === "--sync-delete") syncDelete = true;
  else if (args[i] === "--verify-budget-ms") {
    const v = args[++i];
    if (!v || !/^\d+$/.test(v) || !Number.isSafeInteger(Number(v)) || Number(v) <= 0) {
      console.error(`--verify-budget-ms 需要正整数毫秒\n${usage}`);
      process.exit(2);
    }
    verifyBudgetMs = Number(v);
  } else if (["--path", "--delivered-head"].includes(args[i])) {
    const flag = args[i];
    const v = args[++i];
    if (!v?.trim() || v.startsWith("--")) {
      console.error(`${flag} 需要参数\n${usage}`);
      process.exit(2);
    }
    if (flag === "--path") targetPaths.push(resolve(v));
    else deliveredHead = v;
  } else if (args[i] === "--root") {
    const v = args[++i];
    // 缺值/空白/以 -- 开头：拒绝静默回退——resolve("") 会落到调用者 cwd，
    // --apply --root "$空变量" 会把 cwd 下的目录当工作树根扫描
    if (v === undefined || !v.trim() || v.startsWith("--")) {
      console.error(`--root 需要目录参数\n${usage}`);
      process.exit(2);
    }
    rootOverride = v;
  } else {
    console.error(`未知参数：${args[i]}\n${usage}`);
    process.exit(2);
  }
}

if (measureSize && !purgeBuild) {
  console.error(`--measure-size 需要 --purge-build\n${usage}`);
  process.exit(2);
}

if (deliveredHead && (!disposable || targetPaths.length !== 1 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(deliveredHead))) {
  console.error(`--delivered-head 需要 --disposable、一个 --path 和完整提交 SHA\n${usage}`);
  process.exit(2);
}

const t3Home = process.env.T3CODE_HOME || join(homedir(), ".t3");
const scanRoot = resolve(rootOverride ?? join(t3Home, "worktrees"));
const dbPath = join(t3Home, "userdata", "statev2.sqlite");
const trashRoot = join(t3Home, TRASH_DIR_NAME);
const isWindows = platform() === "win32";
const managedRoot = resolve(t3Home, "worktrees");
const WORKER_CONCURRENCY = Math.max(4, Math.min(cpus().length, 8));

// ---------- 异步命令执行 ----------
// 数组传参，禁止拼 shell 字符串；失败不抛异常，由调用处按保守策略处理。
const progress = (text) => console.error(`[进度] ${text}`);
function shErr(cmd, argv, opts = {}) {
  const started = performance.now();
  const heavy = ["du", "lsof"].includes(cmd) || argv.some((a) => ["status", "ls-files", "fetch", "submodule", "cherry", "patch-id", "diff", "log", "for-each-ref", "merge-base"].includes(a));
  const label = opts.label ?? `${cmd} ${argv.join(" ")}`;
  if (heavy) progress(`开始 ${label}`);
  const done = (result) => {
    const ms = Math.round(performance.now() - started);
    if (heavy || ms >= 1000) progress(`${result} ${label}（${ms}ms）`);
  };
  return new Promise((res) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      res(val);
    };
    let child;
    try {
      child = execFile(
        cmd,
        argv,
        {
          encoding: "utf8",
          timeout: opts.timeout ?? 15000,
          maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
          cwd: opts.cwd,
          env: opts.env ? { ...process.env, ...opts.env } : process.env,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (!err) {
            done("完成");
            finish({ ok: true, out: String(stdout ?? "").trim(), err: "" });
            return;
          }
          const timedOut = err.code === "ETIMEDOUT" || Boolean(err.killed && err.signal);
          done(`失败 ${err.code ?? err.status ?? "unknown"}${err.signal ? ` signal=${err.signal}` : ""}`);
          finish({
            ok: false,
            out: "",
            timedOut,
            err: String(stderr || err.stderr || err.message || "").trim(),
          });
        }
      );
      if (child?.stdin) {
        if (opts.input !== undefined) child.stdin.end(opts.input);
        else child.stdin.end();
      }
    } catch (e) {
      done(`失败 ${e.code ?? e.status ?? "unknown"}`);
      finish({ ok: false, out: "", timedOut: e.code === "ETIMEDOUT", err: String(e.stderr || e.message || "").trim() });
    }
  });
}
const sh = async (cmd, argv, opts = {}) => {
  const r = await shErr(cmd, argv, opts);
  return r.ok ? r.out : null;
};

// ---------- 珍贵忽略文件模式 ----------
const PRECIOUS_PATTERNS = [
  // 环境变量与常藏凭据的配置
  ".env*",
  "*.properties",
  "*.tfvars",
  "secrets.*",
  "*.token",
  // 密钥 / 证书 / 钥匙串
  "*.pem",
  "*.key",
  "*.crt",
  "*.cer",
  "*.p12",
  "*.pfx",
  "*.jks",
  "*.keystore",
  "*.keytab",
  "*.ppk",
  "*.mobileprovision",
  "*.ovpn",
  "id_*",
  // 凭据命名、口令库与各平台账号目录/文件
  "*credential*",
  "*secret*",
  ".htpasswd",
  ".netrc",
  "_netrc",
  ".git-credentials",
  ".ssh",
  ".gnupg",
  ".aws",
  ".pypirc",
  ".npmrc",
  ".gitconfig",
  ".dockercfg",
  ".git-crypt",
  "hosts.yml",
  ".kube",
  ".docker",
  ".azure",
  "local.settings.json",
  "kubeconfig*",
  "*.serviceaccount*",
  "*.tfstate*",
  // 本地数据库
  "*.sqlite*",
  "*.db",
];
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const PRECIOUS_RE = PRECIOUS_PATTERNS.map(
  (p) => new RegExp(`^${p.split("*").map(escapeRe).join(".*")}$`, "i")
);
const PRECIOUS_SUBSTRINGS = [".config/gh/", ".config/gcloud/"];
const isPrecious = (p) =>
  p.split("/").some((seg) => seg && PRECIOUS_RE.some((re) => re.test(seg))) ||
  PRECIOUS_SUBSTRINGS.some((s) => p.includes(s));

const BENIGN_PROPERTIES_KEYS = new Set([
  "sdk.dir",
  "ndk.dir",
  "cmake.dir",
  "flutter.sdk",
  "flutter.buildmode",
  "flutter.versionname",
  "flutter.versioncode",
  "flutter.minsdkversion",
  "flutter.targetsdkversion",
  "flutter.compilesdkversion",
  "flutter.ndkversion",
]);
const endsContinuation = (s) => {
  let n = 0;
  for (let i = s.length - 1; i >= 0 && s[i] === "\\"; i--) n++;
  return n % 2 === 1;
};
function propertiesBenign(abs) {
  if (!abs.toLowerCase().endsWith(".properties")) return false;
  let st;
  try {
    st = statSync(abs);
  } catch {
    return false;
  }
  if (!st.isFile() || st.size > 64 * 1024) return false;
  let text;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    return false;
  }
  let cont = false;
  for (const raw of text.replace(/^\uFEFF/, "").split("\n")) {
    const line = raw.trim();
    if (cont) {
      cont = endsContinuation(line);
      continue;
    }
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const m = /^([A-Za-z0-9._-]+)(?=[\s:=]|$)/.exec(line);
    if (!m || !BENIGN_PROPERTIES_KEYS.has(m[1].toLowerCase())) return false;
    cont = endsContinuation(line);
  }
  return true;
}

const BENIGN_DIR_SEGMENTS = [
  "node_modules",
  "dist",
  "build",
  ".build",
  "target",
  "out",
  "coverage",
  ".gradle",
  ".cxx",
  ".next",
  ".turbo",
  ".cache",
  "artifacts",
  "tmp",
  "temp",
  ".tmp",
  "vendor",
  "pods",
  "carthage",
  "sourcepackages",
  "deriveddata",
  "checkouts",
  "bower_components",
  ".venv",
  "venv",
  "__pycache__",
  ".dart_tool",
  ".idea",
  ".vscode",
];
const BENIGN_SET = new Set(BENIGN_DIR_SEGMENTS.map((s) => s.toLowerCase()));
const hasBenignSegment = (p) => p.split("/").some((seg) => seg && BENIGN_SET.has(seg.toLowerCase()));

const PLACEHOLDER_NAMES = new Set([
  ".keep",
  ".worktree-placeholder",
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  ".localized",
]);
function placeholderOnly(dir) {
  let seen = 0;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let ents;
    try {
      ents = readdirSync(d, { withFileTypes: true });
    } catch {
      return false;
    }
    for (const e of ents) {
      if (++seen > 2000) return false;
      if (e.isDirectory()) {
        stack.push(join(d, e.name));
        continue;
      }
      if (!e.isFile()) return false;
      if (!PLACEHOLDER_NAMES.has(e.name.toLowerCase())) return false;
    }
  }
  return true;
}

// ---------- 路径工具与 realpath 缓存 ----------
const norm = (p) => resolve(p).replace(/[\\/]+$/, "");
const tryReal = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};
const inside = (child, parent) => child === parent || child.startsWith(parent + sep);

// 父目录级 realpath + 目录项缓存：按唯一父目录只读一次 readdir，
// 避免对数据库里数千条已删除历史工作树逐条 lstatSync / realpathSync。
const parentRealCache = new Map();
const parentDirEntsCache = new Map(); // parentReal → Map<name, isSymlink> | null
function cachedParentReal(dir) {
  let v = parentRealCache.get(dir);
  if (v === undefined) {
    v = tryReal(dir);
    parentRealCache.set(dir, v);
  }
  return v;
}
function cachedDirEnts(dir) {
  let v = parentDirEntsCache.get(dir);
  if (v === undefined) {
    try {
      v = new Map();
      for (const e of readdirSync(dir, { withFileTypes: true })) v.set(e.name, e.isSymbolicLink());
    } catch {
      v = null;
    }
    parentDirEntsCache.set(dir, v);
  }
  return v;
}
function fastTryReal(p) {
  const n = norm(p);
  const parent = dirname(n);
  if (parent === n) return tryReal(n);
  const pReal = cachedParentReal(parent);
  if (pReal === null) return null;
  const name = basename(n);
  const ents = cachedDirEnts(pReal);
  if (ents) {
    const isLink = ents.get(name);
    if (isLink === undefined) return pReal !== parent ? join(pReal, name) : null;
    const candidate = join(pReal, name);
    return isLink ? tryReal(candidate) : candidate;
  }
  const candidate = join(pReal, name);
  try {
    const st = lstatSync(candidate);
    return st.isSymbolicLink() ? tryReal(candidate) : candidate;
  } catch {
    return null;
  }
}

// ---------- 纯 FS Git 元数据与索引解析 ----------
function isPathInsideGitRepo(dir) {
  let cur = resolve(dir);
  while (true) {
    if (existsSync(join(cur, ".git"))) return true;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}
const scanRootInGitRepo = isPathInsideGitRepo(scanRoot);

function parseHeadText(headRaw) {
  const trimmed = headRaw.trim();
  if (trimmed.startsWith("ref: refs/heads/")) {
    return { branch: trimmed.slice("ref: refs/heads/".length), headRef: trimmed.slice(5).trim(), detachedSha: null };
  }
  if (trimmed.startsWith("ref: ")) {
    return { branch: null, headRef: trimmed.slice(5).trim(), detachedSha: null };
  }
  if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(trimmed)) {
    return { branch: null, headRef: null, detachedSha: trimmed.toLowerCase() };
  }
  return { branch: null, headRef: null, detachedSha: null };
}

// 纯 FS 读取工作树 .git / commondir / HEAD，仅在特殊结构时回退 git 命令。
async function inspectGitDir(dir, { allowUpward = false } = {}) {
  const dotGit = join(dir, ".git");
  let st;
  try {
    st = lstatSync(dotGit);
  } catch {
    if (!allowUpward && !scanRootInGitRepo) return null;
    const gitDirOut = await sh("git", ["-C", dir, "rev-parse", "--git-dir"]);
    if (gitDirOut === null) return null;
    const [branch, commonOut] = await Promise.all([
      sh("git", ["-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]),
      sh("git", ["-C", dir, "rev-parse", "--git-common-dir"]),
    ]);
    const gitDir = tryReal(resolve(dir, gitDirOut)) ?? resolve(dir, gitDirOut);
    const gitCommon = tryReal(resolve(dir, commonOut ?? gitDirOut)) ?? resolve(dir, commonOut ?? gitDirOut);
    return { gitDir, gitCommon, branch, isLinked: gitDir !== gitCommon };
  }

  if (st.isDirectory()) {
    if (!existsSync(join(dotGit, "HEAD")) || !existsSync(join(dotGit, "objects"))) return null;
    const gitDir = tryReal(dotGit) ?? resolve(dotGit);
    let branch = null;
    try {
      branch = parseHeadText(readFileSync(join(gitDir, "HEAD"), "utf8")).branch;
    } catch {}
    return { gitDir, gitCommon: gitDir, branch, isLinked: false };
  }

  if (st.isFile()) {
    let text;
    try {
      text = readFileSync(dotGit, "utf8");
    } catch {
      return null;
    }
    const m = /^gitdir:\s*(.+)$/m.exec(text);
    if (!m) return null;
    const rawGitDir = resolve(dir, m[1].trim());
    const headPath = join(rawGitDir, "HEAD");
    if (!existsSync(headPath)) return null;
    let rawCommon = rawGitDir;
    const commondirPath = join(rawGitDir, "commondir");
    if (existsSync(commondirPath)) {
      try {
        const relCommon = readFileSync(commondirPath, "utf8").trim();
        if (relCommon) rawCommon = resolve(rawGitDir, relCommon);
      } catch {
        return null;
      }
    }
    if (!existsSync(join(rawCommon, "objects")) && !existsSync(join(rawCommon, "HEAD"))) return null;
    const gitDir = tryReal(rawGitDir) ?? rawGitDir;
    const gitCommon = tryReal(rawCommon) ?? rawCommon;
    let branch = null;
    try {
      branch = parseHeadText(readFileSync(headPath, "utf8")).branch;
    } catch {}
    return { gitDir, gitCommon, branch, isLinked: gitDir !== gitCommon };
  }

  // .git 是符号链接等少见情况：回退 git 命令
  const gitDirOut = await sh("git", ["-C", dir, "rev-parse", "--git-dir"]);
  if (gitDirOut === null) return null;
  const [branch, commonOut] = await Promise.all([
    sh("git", ["-C", dir, "symbolic-ref", "-q", "--short", "HEAD"]),
    sh("git", ["-C", dir, "rev-parse", "--git-common-dir"]),
  ]);
  const gitDir = tryReal(resolve(dir, gitDirOut)) ?? resolve(dir, gitDirOut);
  const gitCommon = tryReal(resolve(dir, commonOut ?? gitDirOut)) ?? resolve(dir, commonOut ?? gitDirOut);
  return { gitDir, gitCommon, branch, isLinked: gitDir !== gitCommon };
}

const packedRefsCache = new Map(); // gitCommon → { sig, map }
function getPackedRefs(gitCommon) {
  const p = join(gitCommon, "packed-refs");
  let st;
  try {
    st = statSync(p);
  } catch {
    packedRefsCache.delete(gitCommon);
    return null;
  }
  const sig = `${st.ino}:${st.size}:${st.mtimeMs}`;
  const cached = packedRefsCache.get(gitCommon);
  if (cached && cached.sig === sig) return cached.map;
  const map = new Map();
  try {
    const text = readFileSync(p, "utf8");
    for (const line of text.split("\n")) {
      if (!line || line[0] === "#" || line[0] === "^") continue;
      const sp = line.indexOf(" ");
      if (sp > 0) map.set(line.slice(sp + 1).trim(), line.slice(0, sp).toLowerCase());
    }
  } catch {
    return null;
  }
  packedRefsCache.set(gitCommon, { sig, map });
  return map;
}

function readLooseRef(baseDir, refName) {
  try {
    const t = readFileSync(join(baseDir, refName), "utf8").trim();
    if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(t)) return t.toLowerCase();
  } catch {}
  return null;
}

async function resolveHeadSha(dir, gitDir, gitCommon) {
  try {
    const headRaw = readFileSync(join(gitDir, "HEAD"), "utf8");
    const parsed = parseHeadText(headRaw);
    if (parsed.detachedSha) return parsed.detachedSha;
    if (parsed.headRef) {
      const loose = readLooseRef(gitCommon, parsed.headRef) ?? readLooseRef(gitDir, parsed.headRef);
      if (loose) return loose;
      const packed = getPackedRefs(gitCommon)?.get(parsed.headRef);
      if (packed) return packed;
    }
  } catch {}
  const out = await sh("git", ["--no-optional-locks", "-C", dir, "rev-parse", "HEAD"]);
  return out ? out.toLowerCase() : null;
}

// 收集 refs/remotes/origin/* 精确 SHA 集合（用于免 for-each-ref 快速命中）。
// 仅用于正命中；未命中时一律回退 git for-each-ref（覆盖祖先提交与 reftable 后端）。
function readOriginTipShas(gitCommon) {
  const shas = new Set();
  const packed = getPackedRefs(gitCommon);
  if (packed) {
    for (const [ref, sha] of packed) {
      if (ref.startsWith("refs/remotes/origin/")) shas.add(sha);
    }
  }
  const originDir = join(gitCommon, "refs", "remotes", "origin");
  if (existsSync(originDir)) {
    const stack = [originDir];
    while (stack.length) {
      const d = stack.pop();
      let ents;
      try {
        ents = readdirSync(d, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const e of ents) {
        const p = join(d, e.name);
        if (e.isDirectory()) {
          stack.push(p);
        } else if (e.isFile() && e.name !== "HEAD") {
          try {
            const t = readFileSync(p, "utf8").trim();
            if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(t)) shas.add(t.toLowerCase());
          } catch {}
        }
      }
    }
  }
  return shas;
}

// 解析 <gitCommon>/config 检查 origin 远端配置与 sshCommand（纯 FS 缓存；含 include/includeIf 时回退 git）。
const gitConfigCache = new Map(); // gitCommon → { hasOrigin, hasInclude, hasSha256, hasSshCmd }
let globalGitConfigInfo = undefined; // { hasInclude, hasSshCmd } | null
function readGlobalGitConfigInfo() {
  if (globalGitConfigInfo !== undefined) return globalGitConfigInfo;
  if (process.env.GIT_CONFIG_GLOBAL || process.env.GIT_CONFIG_SYSTEM || process.env.GIT_CONFIG_PARAMETERS || process.env.GIT_CONFIG_COUNT) {
    globalGitConfigInfo = null;
    return null;
  }
  const paths = [join(homedir(), ".gitconfig"), join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "git", "config")];
  let hasInclude = false;
  let hasSshCmd = false;
  for (const p of paths) {
    if (!existsSync(p)) continue;
    try {
      const text = readFileSync(p, "utf8");
      if (/^\s*\[include(?:If\b[^\]]*)?\]/im.test(text)) hasInclude = true;
      if (/^\s*sshcommand\s*=/im.test(text)) hasSshCmd = true;
    } catch {
      globalGitConfigInfo = null;
      return null;
    }
  }
  globalGitConfigInfo = { hasInclude, hasSshCmd };
  return globalGitConfigInfo;
}

function parseLocalGitConfig(gitCommon) {
  let cached = gitConfigCache.get(gitCommon);
  if (cached) return cached;
  let text;
  try {
    text = readFileSync(join(gitCommon, "config"), "utf8");
  } catch {
    return null;
  }
  const hasInclude = /^\s*\[include(?:If\b[^\]]*)?\]/im.test(text);
  const hasSha256 = /^\s*objectformat\s*=\s*sha256\b/im.test(text);
  const hasSshCmd = /^\s*sshcommand\s*=/im.test(text);
  let inOrigin = false;
  let hasOrigin = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line[0] === "#" || line[0] === ";") continue;
    if (line[0] === "[") {
      inOrigin = /^\[remote\s+"origin"\]$/i.test(line);
      continue;
    }
    if (inOrigin && /^url\s*=/i.test(line)) {
      hasOrigin = true;
      break;
    }
  }
  cached = { hasOrigin, hasInclude, hasSha256, hasSshCmd };
  gitConfigCache.set(gitCommon, cached);
  return cached;
}

// 纯 JS 解析 Git index（v2/v3，SHA-1）检查 assume-unchanged / skip-worktree / gitlink 子模块。
// 遇到 v4、SHA-256、split-index (link)、sparse-index (sdir) 或任何结构异常时返回 null，
// 由调用方无缝回退 git ls-files -s -v -z。
function parseGitIndexFast(gitDir, gitCommon) {
  const cfg = parseLocalGitConfig(gitCommon);
  if (cfg?.hasSha256) return null;
  let buf;
  try {
    buf = readFileSync(join(gitDir, "index"));
  } catch {
    return null;
  }
  if (buf.length < 32) return null;
  if (buf[0] !== 0x44 || buf[1] !== 0x49 || buf[2] !== 0x52 || buf[3] !== 0x43) return null; // "DIRC"
  const ver = buf.readUInt32BE(4);
  if (ver !== 2 && ver !== 3) return null;
  const count = buf.readUInt32BE(8);
  const flagged = [];
  const subs = new Set();
  let off = 12;
  const limit = buf.length - 20;
  for (let i = 0; i < count; i++) {
    if (off + 62 > limit) return null;
    const mode = buf.readUInt32BE(off + 24);
    const flags = buf.readUInt16BE(off + 60);
    const assumeUnchanged = (flags & 0x8000) !== 0;
    const extended = ver >= 3 && (flags & 0x4000) !== 0;
    let skipWorktree = false;
    let nameStart = off + 62;
    if (extended) {
      if (off + 64 > limit) return null;
      const extFlags = buf.readUInt16BE(off + 62);
      skipWorktree = (extFlags & 0x4000) !== 0;
      nameStart = off + 64;
    }
    const nameLen = flags & 0x0fff;
    let nul;
    if (nameLen < 0x0fff) {
      nul = nameStart + nameLen;
      if (nul >= limit || buf[nul] !== 0) return null;
    } else {
      nul = buf.indexOf(0, nameStart);
      if (nul < 0 || nul >= limit) return null;
    }
    if (assumeUnchanged || skipWorktree || mode === 0o160000) {
      const p = buf.toString("utf8", nameStart, nul);
      if (assumeUnchanged || skipWorktree) flagged.push(p);
      if (mode === 0o160000) subs.add(p);
    }
    off += ((nul - off) + 8) & ~7;
  }
  while (off < limit) {
    if (off + 8 > limit) return null;
    const sig = buf.toString("ascii", off, off + 4);
    const sz = buf.readUInt32BE(off + 4);
    if (sig === "link" || sig === "sdir") return null;
    off += 8 + sz;
  }
  if (off !== limit) return null;
  return { flagged, subs: [...subs] };
}

// ---------- 数据库（只读，复用连接 + data_version 变更检测） ----------
let dbHandle = null; // { kind: 'node'|'cli', db?, fileSig, dataVersion?, cachedSnap?, close? }

function statDbSig() {
  try {
    const s = statSync(dbPath);
    let walSig = "";
    try {
      const w = statSync(`${dbPath}-wal`);
      walSig = `|${w.size}:${w.mtimeMs}`;
    } catch {}
    return `${s.ino}:${s.size}:${s.mtimeMs}${walSig}`;
  } catch {
    return null;
  }
}

async function openDbHandle() {
  const sig = statDbSig();
  if (!sig) {
    if (dbHandle?.db) try { dbHandle.db.close(); } catch {}
    dbHandle = null;
    return null;
  }
  // 文件被替换/重写（inode 或主文件变化）时重开连接
  if (dbHandle?.kind === "node") {
    const mainSig = sig.split("|")[0];
    if (dbHandle.mainSig === mainSig) return dbHandle;
    try { dbHandle.db.close(); } catch {}
    dbHandle = null;
  }
  try {
    const { DatabaseSync } = req("node:sqlite");
    const d = new DatabaseSync(dbPath, { readOnly: true });
    const stmtThreads = d.prepare(
      `SELECT thread_id, title, archived_at, deleted_at, payload_json
       FROM orchestration_v2_projection_threads
       WHERE instr(payload_json, '"worktreePath"') > 0
         AND payload_json NOT LIKE '%"worktreePath":null%'`
    );
    const stmtRuns = d.prepare(
      `SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
       WHERE status IN ('queued','preparing','starting','running','waiting')`
    );
    const stmtVer = d.prepare("PRAGMA data_version");
    let hasSubagentsTable = false;
    try {
      d.prepare("SELECT 1 FROM orchestration_v2_projection_subagents LIMIT 1").get();
      hasSubagentsTable = true;
    } catch {}
    dbHandle = {
      kind: "node",
      db: d,
      mainSig: sig.split("|")[0],
      dataVersion: null,
      cachedSnap: null,
      allThreads: () => stmtThreads.all(),
      lookupSubs: (ids) => {
        if (!hasSubagentsTable || !ids.length) return [];
        const out = [];
        // 分批按 child_thread_id / provider_thread_id 索引直查，避免 26GB 库全表扫描 subagents
        for (let i = 0; i < ids.length; i += 200) {
          const chunk = ids.slice(i, i + 200);
          const ph = chunk.map(() => "?").join(",");
          const sql = `SELECT rowid, child_thread_id, provider_thread_id, status
            FROM orchestration_v2_projection_subagents WHERE child_thread_id IN (${ph})
            UNION
            SELECT rowid, child_thread_id, provider_thread_id, status
            FROM orchestration_v2_projection_subagents WHERE provider_thread_id IN (${ph})`;
          try {
            out.push(...d.prepare(sql).all(...chunk, ...chunk));
          } catch {}
        }
        return out;
      },
      allActiveRuns: () => stmtRuns.all(),
      allProjectRoots: () => {
        try {
          return d.prepare("SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL").all();
        } catch {
          return [];
        }
      },
      version: () => stmtVer.get()?.data_version ?? null,
    };
    return dbHandle;
  } catch {}
  if ((await sh("sqlite3", ["--version"])) !== null) {
    const queryCli = async (sql) => {
      const r = await shErr("sqlite3", ["-readonly", "-json", dbPath, sql]);
      if (!r.ok) throw new Error(`sqlite3 查询失败：${r.err}`);
      try {
        return JSON.parse(r.out || "[]");
      } catch {
        return [];
      }
    };
    dbHandle = {
      kind: "cli",
      fileSig: null,
      cachedSnap: null,
      allThreads: () =>
        queryCli(
          `SELECT thread_id, title, archived_at, deleted_at, payload_json
           FROM orchestration_v2_projection_threads
           WHERE instr(payload_json, '"worktreePath"') > 0
             AND payload_json NOT LIKE '%"worktreePath":null%'`
        ),
      lookupSubs: async (ids) => {
        if (!ids.length) return [];
        try {
          const lit = ids.map((id) => `'${String(id).replaceAll("'", "''")}'`).join(",");
          return await queryCli(
            `SELECT rowid, child_thread_id, provider_thread_id, status
             FROM orchestration_v2_projection_subagents WHERE child_thread_id IN (${lit})
             UNION
             SELECT rowid, child_thread_id, provider_thread_id, status
             FROM orchestration_v2_projection_subagents WHERE provider_thread_id IN (${lit})`
          );
        } catch {
          return [];
        }
      },
      allActiveRuns: () =>
        queryCli(
          `SELECT DISTINCT thread_id FROM orchestration_v2_projection_runs
           WHERE status IN ('queued','preparing','starting','running','waiting')`
        ),
      allProjectRoots: async () => {
        try {
          return await queryCli("SELECT workspace_root FROM projection_projects WHERE deleted_at IS NULL");
        } catch {
          return [];
        }
      },
    };
    return dbHandle;
  }
  return null;
}

const SUBAGENT_TERMINAL = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back"]);

function buildStateIndex(rows, runRows, lookupSubs) {
  const byWt = new Map();
  const add = (key, t) => {
    const arr = byWt.get(key) ?? [];
    arr.push(t);
    byWt.set(key, arr);
  };
  for (const t of rows) {
    let p = {};
    try {
      p = JSON.parse(t.payload_json);
    } catch {}
    const wp = typeof p.worktreePath === "string" ? norm(p.worktreePath) : null;
    if (!wp) continue;
    const baseSettled =
      p.settledOverride === "settled" ||
      t.archived_at != null ||
      p.archivedAt != null ||
      t.deleted_at != null ||
      p.deletedAt != null;
    const rec = {
      id: t.thread_id,
      title: String(t.title ?? "").replace(/\s+/g, " ").slice(0, 60),
      delegated: t.thread_id.startsWith("thread:delegated-task:"),
      settled: baseSettled,
      subChecked: baseSettled, // 已由 threads 字段终结的线程无需再查 subagents
    };
    add(wp, rec);
    const rp = fastTryReal(wp);
    if (rp && rp !== wp) add(rp, rec);
  }
  const sortedKeys = [...byWt.keys()].sort();
  const activeRuns = new Set(runRows.map((r) => r.thread_id));
  const subCache = new Map(); // thread_id → { total, terminal } | null
  return { byWt, sortedKeys, activeRuns, lookupSubs, subCache };
}

// 仅对命中候选工作树且尚未在 threads 表终结的线程按索引查 subagents 表（~2ms vs 全表扫描 470ms）。
async function resolveSubagentsForThreads(state, threads) {
  const pending = threads.filter((t) => !t.subChecked);
  if (!pending.length) return;
  const needQuery = [];
  for (const t of pending) {
    if (!state.subCache.has(t.id)) needQuery.push(t.id);
  }
  if (needQuery.length) {
    const uniqueIds = [...new Set(needQuery)];
    const subRows = await state.lookupSubs(uniqueIds);
    const byId = new Map();
    for (const r of subRows) {
      for (const id of [r.child_thread_id, r.provider_thread_id]) {
        if (typeof id !== "string" || !id) continue;
        const a = byId.get(id) ?? { total: 0, terminal: 0 };
        a.total += 1;
        if (SUBAGENT_TERMINAL.has(String(r.status))) a.terminal += 1;
        byId.set(id, a);
      }
    }
    for (const id of uniqueIds) state.subCache.set(id, byId.get(id) ?? null);
  }
  for (const t of pending) {
    const sub = state.subCache.get(t.id);
    if (sub != null) {
      t.delegated = true;
      if (sub.terminal === sub.total) t.settled = true;
    }
    t.subChecked = true;
  }
}

async function snapshotDb() {
  const h = await openDbHandle();
  if (!h) return { state: null, note: null };
  try {
    if (h.kind === "node") {
      const ver = h.version();
      if (h.cachedSnap && ver !== null && ver === h.dataVersion) return h.cachedSnap;
      parentDirEntsCache.clear();
      const state = buildStateIndex(h.allThreads(), h.allActiveRuns(), h.lookupSubs);
      h.dataVersion = ver;
      h.cachedSnap = { state, note: null };
      return h.cachedSnap;
    }
    const sig = statDbSig();
    if (h.cachedSnap && sig && sig === h.fileSig) return h.cachedSnap;
    parentDirEntsCache.clear();
    const [rows, runRows] = await Promise.all([h.allThreads(), h.allActiveRuns()]);
    const state = buildStateIndex(rows, runRows, h.lookupSubs);
    h.fileSig = sig;
    h.cachedSnap = { state, note: null };
    return h.cachedSnap;
  } catch (e) {
    return { state: null, note: `数据库查询失败，按缺席处理：${e.message}` };
  }
}

// 二分查找所有以 prefix + sep 开头的后代键：O(log N + K) 替代全表 O(N) 扫描。
function lowerBound(arr, target) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function boundThreads(state, dir, wtReal, includeDescendants = true) {
  const { byWt, sortedKeys } = state;
  const m = new Map();
  const keys = [...new Set([norm(dir), wtReal].filter(Boolean))];
  for (const key of keys) {
    for (const t of byWt.get(key) ?? []) m.set(t.id, t);
  }
  if (includeDescendants) {
    for (const base of keys) {
      const prefix = base + sep;
      for (let i = lowerBound(sortedKeys, prefix); i < sortedKeys.length; i++) {
        const k = sortedKeys[i];
        if (!k.startsWith(prefix)) break;
        for (const t of byWt.get(k)) m.set(t.id, t);
      }
    }
  }
  return [...m.values()];
}

// ---------- 候选目录收集 ----------
function subdirs(d) {
  try {
    return readdirSync(d, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(d, e.name))
      .sort();
  } catch {
    return [];
  }
}

async function candidates(root) {
  const out = [];
  for (const d of subdirs(root)) {
    const gitInfo = await inspectGitDir(d);
    if (gitInfo !== null) {
      out.push(d);
      continue;
    }
    const subs = existsSync(join(d, ".git")) ? [] : subdirs(d);
    if (subs.length === 0) out.push(d);
    else out.push(...subs);
  }
  return out;
}

async function projectRoots() {
  const h = await openDbHandle();
  if (!h) return [];
  try {
    const rows = await h.allProjectRoots();
    return rows.map((r) => r.workspace_root).filter(Boolean);
  } catch {
    return [];
  }
}

// 纯 FS 读取各仓库 <gitCommon>/worktrees/*/gitdir 与 HEAD，免 20+ 次 git worktree list 启动。
async function externalCandidates(rootDirs, root) {
  const commons = new Set();
  const allDirs = [...rootDirs, ...(await projectRoots())];
  for (const d of allDirs) {
    if (!existsSync(join(d, ".git"))) continue;
    const info = await inspectGitDir(d, { allowUpward: false });
    if (info?.gitCommon) commons.add(info.gitCommon);
  }
  const rootReal = tryReal(root) ?? norm(root);
  const out = new Map();
  for (const c of commons) {
    const wtMetaRoot = join(c, "worktrees");
    if (!existsSync(wtMetaRoot)) continue;
    let ents;
    try {
      ents = readdirSync(wtMetaRoot, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const metaDir = join(wtMetaRoot, e.name);
      let gitfilePath;
      try {
        gitfilePath = readFileSync(join(metaDir, "gitdir"), "utf8").trim();
      } catch {
        continue;
      }
      if (!gitfilePath) continue;
      const resolvedGitfile = resolve(metaDir, gitfilePath);
      const wtPath = dirname(resolvedGitfile);
      if (!existsSync(wtPath)) continue;
      const real = tryReal(wtPath) ?? norm(wtPath);
      if (inside(real, rootReal)) continue;
      let detached = false;
      try {
        const headRaw = readFileSync(join(metaDir, "HEAD"), "utf8").trim();
        detached = !headRaw.startsWith("ref: ");
      } catch {}
      out.set(real, { dir: wtPath, detached });
    }
  }
  return [...out.values()];
}

// ---------- 进程占用（POSIX，预解析 realpath 索引） ----------
// macOS 自检版 libproc：直接通过系统 libSystem.B.dylib 查全部进程 cwd，比 lsof 快 ~15x；
// 自检确认自身 PID 的 cwd 匹配当前工作目录，任何不符/缺失立即退回 lsof。
const DARWIN_LIBPROC_PY = [
  "import ctypes, os, sys",
  "lib = ctypes.CDLL('/usr/lib/libSystem.B.dylib')",
  "n = lib.proc_listallpids(None, 0)",
  "if n <= 0: sys.exit(1)",
  "buf = (ctypes.c_int * (n + 128))()",
  "cnt = lib.proc_listallpids(buf, ctypes.sizeof(buf))",
  "info = ctypes.create_string_buffer(2352)",
  "mypid = os.getpid()",
  "mycwd = os.path.realpath(os.getcwd())",
  "verified = False",
  "out = []",
  "for i in range(cnt):",
  "    pid = buf[i]",
  "    if pid <= 0: continue",
  "    if lib.proc_pidinfo(pid, 9, 0, info, 2352) == 2352:",
  "        p = info.raw[152:1176].split(b'\\x00', 1)[0].decode('utf-8', 'surrogateescape')",
  "        if p:",
  "            if pid == mypid and os.path.realpath(p) == mycwd: verified = True",
  "            out.append(f'{pid}\\t{p}')",
  "if not verified: sys.exit(2)",
  "sys.stdout.write('\\n'.join(out))",
].join("\n");

function buildOccupantIndex(rawMap) {
  const entries = [];
  for (const [p, pids] of rawMap) {
    const raw = norm(p);
    const real = fastTryReal(raw) ?? raw;
    entries.push({ raw, real, pids });
  }
  return entries;
}

async function computeOccupants() {
  if (platform() === "win32") return null;
  const map = new Map();
  const push = (p, pid) => {
    const a = map.get(p) ?? [];
    a.push(pid);
    map.set(p, a);
  };

  // Linux 优先直读 /proc（~3ms，零子进程）；失败再回退 lsof
  if (platform() === "linux") {
    try {
      const ents = readdirSync("/proc");
      let sawSelf = false;
      const myPid = String(process.pid);
      for (const e of ents) {
        if (!/^\d+$/.test(e)) continue;
        try {
          const cwd = readlinkSync(`/proc/${e}/cwd`);
          push(cwd, e);
          if (e === myPid) sawSelf = true;
        } catch {}
      }
      if (sawSelf) return buildOccupantIndex(map);
      map.clear();
    } catch {}
  }

  // macOS 优先自检版 libproc（~20ms）；失败或被测试 mock 时无缝回退 lsof
  if (platform() === "darwin") {
    const py = await shErr("python3", ["-S", "-c", DARWIN_LIBPROC_PY], { timeout: 5000, label: "libproc cwd" });
    if (py.ok && py.out) {
      for (const line of py.out.split("\n")) {
        const tab = line.indexOf("\t");
        if (tab > 0) push(line.slice(tab + 1), line.slice(0, tab));
      }
      if (map.size > 0) return buildOccupantIndex(map);
    }
  }

  const out = await sh("lsof", ["-n", "-P", "-w", "-d", "cwd", "-Fn"], { timeout: 60000 });
  if (out !== null) {
    let pid = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = line.slice(1);
      else if (line.startsWith("n") && pid) push(line.slice(1), pid);
    }
    return buildOccupantIndex(map);
  }
  return null;
}

// ---------- 依赖快照的判定 ----------
async function snapshotReasons(dir, wtReal, snap, occ, notes, { skipOccIfBoundSettled = false } = {}) {
  const reasons = [];
  let inUse = false;
  let bound = [];
  let directBound = [];
  let boundAllSettled = false;
  if (!snap.state) {
    reasons.push(snap.note ?? "数据库缺席，不做删除");
  } else {
    bound = boundThreads(snap.state, dir, wtReal);
    directBound = boundThreads(snap.state, dir, wtReal, false);
    await resolveSubagentsForThreads(snap.state, bound);
    if (bound.length === 0) notes.push("unbound");
    const unsettled = bound.filter((t) => !t.settled);
    if (unsettled.length) {
      inUse = true;
      const mains = unsettled.filter((t) => !t.delegated);
      const dels = unsettled.filter((t) => t.delegated);
      const fmt = (list, label) =>
        `${label} ${list.length} 个未终结（${list.map((t) => t.title).join("；")}）`;
      const parts = [];
      if (mains.length) parts.push(fmt(mains, "主线程"));
      if (dels.length) parts.push(fmt(dels, "委派线程"));
      reasons.push(parts.join("、"));
    }
    const running = bound.filter((t) => !t.settled && snap.state.activeRuns.has(t.id));
    if (running.length) {
      inUse = true;
      reasons.push(`${running.length} 个绑定线程有进行中的 run（${running.map((t) => t.title).join("；")}）`);
    }
    const stale = bound.filter((t) => t.settled && snap.state.activeRuns.has(t.id));
    if (stale.length) notes.push(`${stale.length} 个已终结线程残留 running 状态的 run 投影`);
    boundAllSettled = directBound.length > 0 && directBound.every((t) => t.settled) && bound.every((t) => t.settled);
  }

  if (skipOccIfBoundSettled && boundAllSettled) {
    return { reasons, inUse, boundAllSettled };
  }

  if (occ === null) {
    if (platform() !== "win32") reasons.push("进程占用检查不可用（lsof 缺席且非 Linux /proc）");
  } else {
    const dirNorm = norm(dir);
    const pids = [];
    for (const e of occ) {
      if (inside(e.real, wtReal) || inside(e.raw, dirNorm)) pids.push(...e.pids);
    }
    if (pids.length) {
      const msg = `进程占用：pid ${[...new Set(pids)].join(", ")}`;
      if (boundAllSettled) notes.push(`${msg}（绑定线程已全部终结，判为残留进程）`);
      else reasons.push(msg);
    }
  }
  return { reasons, inUse, boundAllSettled };
}

// ---------- 交付验证预算与并发共享 fetch ----------
class VerificationStopped extends Error {}
let verifyDeadline = null;
const treeVerifyDeadlines = new Map();
function verifier(dir) {
  const now = performance.now();
  verifyDeadline ??= now + verifyBudgetMs;
  const key = norm(dir);
  if (!treeVerifyDeadlines.has(key)) treeVerifyDeadlines.set(key, now + 5000);
  const deadline = Math.min(verifyDeadline, treeVerifyDeadlines.get(key));
  const check = () => {
    const left = Math.floor(deadline - performance.now());
    if (left <= 0) throw new VerificationStopped("交付验证预算耗尽，保留工作树");
    return left;
  };
  return {
    check,
    async out(argv, opts = {}, optional = false) {
      const timeout = Math.min(check(), opts.timeout ?? 5000);
      const r = await shErr("git", argv, { ...opts, timeout });
      if (r.timedOut) throw new VerificationStopped("交付验证命令超时，停止后续比较并保留工作树");
      check();
      if (!r.ok && !optional) throw new VerificationStopped("交付验证命令失败，停止后续比较并保留工作树");
      return r.ok ? r.out : null;
    },
  };
}

const fetchState = new Map(); // gitCommon → { promise, fetchedAt, ok, originTips }
const originExistsCache = new Map(); // gitCommon → boolean
const forceDelOk = new Set();

async function hasOriginRemote(gitCommon, verify) {
  if (originExistsCache.has(gitCommon)) {
    verify.check();
    return originExistsCache.get(gitCommon);
  }
  const cfg = parseLocalGitConfig(gitCommon);
  if (cfg && !cfg.hasInclude && cfg.hasOrigin) {
    verify.check();
    originExistsCache.set(gitCommon, true);
    return true;
  }
  const url = await verify.out(["--git-dir", gitCommon, "remote", "get-url", "origin"], {}, true);
  const ok = url !== null;
  originExistsCache.set(gitCommon, ok);
  return ok;
}

async function hasCustomSshCommand(gitCommon, verify) {
  if (process.env.GIT_SSH_COMMAND || process.env.GIT_SSH) return true;
  const localCfg = parseLocalGitConfig(gitCommon);
  const globalCfg = readGlobalGitConfigInfo();
  if (localCfg && globalCfg && !localCfg.hasInclude && !globalCfg.hasInclude && !localCfg.hasSshCmd && !globalCfg.hasSshCmd) {
    return false;
  }
  return Boolean(await verify.out(["--git-dir", gitCommon, "config", "--get", "core.sshCommand"], {}, true));
}

async function refreshRemote(gitCommon, verify, fresh = false) {
  const existing = fetchState.get(gitCommon);
  // 同一轮扫描/批量复查不重复联网：仅当距离上次成功 fetch 已超 2000ms 时才刷新
  const stale = fresh && existing && (!existing.ok ? false : performance.now() - existing.fetchedAt > 2000);
  if (existing && !stale) {
    const res = await existing.promise;
    verify.check();
    return res;
  }
  const entry = { fetchedAt: 0, ok: false, originTips: null, promise: null };
  entry.promise = (async () => {
    const env = { GIT_TERMINAL_PROMPT: "0" };
    if (!(await hasCustomSshCommand(gitCommon, verify))) env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    const ok = (await verify.out(["--git-dir", gitCommon, "fetch", "origin", "--prune", "--no-tags", "--no-recurse-submodules"], { env })) !== null;
    entry.ok = ok;
    entry.fetchedAt = performance.now();
    entry.originTips = ok ? readOriginTipShas(gitCommon) : null;
    return ok;
  })().catch((err) => {
    entry.ok = false;
    entry.fetchedAt = performance.now();
    throw err;
  });
  // 预启动（fire-and-forget）场景下挂空 catch 防 UnhandledPromiseRejection，await entry.promise 仍会抛出原错
  entry.promise.catch(() => {});
  fetchState.set(gitCommon, entry);
  return await entry.promise;
}

async function patchIdsOf(diffText, verify) {
  const r = await verify.out(["patch-id", "--stable"], { input: diffText, maxBuffer: 256 * 1024 * 1024 });
  return new Set(r.split("\n").map((l) => l.split(/\s/)[0]).filter(Boolean));
}

async function headShipped(dir, gitDir, gitCommon, verify) {
  verify.check();
  // 快速路径：HEAD 精确命中 refs/remotes/origin/* 某远端 tip（覆盖绝大多数已推送分支，免启动 git）
  const entry = fetchState.get(gitCommon);
  if (entry?.originTips?.size) {
    const headSha = await resolveHeadSha(dir, gitDir, gitCommon);
    if (headSha && entry.originTips.has(headSha)) {
      verify.check();
      return "HEAD 已推送";
    }
  }

  const contains = await verify.out(["--no-optional-locks", "-C", dir, "for-each-ref", "--contains=HEAD", "--count=1", "--format=%(refname)", "refs/remotes/origin"]);
  if (contains) return "HEAD 已推送";

  const [upstream, defaultRef, refsRaw] = await Promise.all([
    verify.out(["--no-optional-locks", "-C", dir, "rev-parse", "--symbolic-full-name", "@{upstream}"], {}, true),
    verify.out(["--no-optional-locks", "-C", dir, "symbolic-ref", "-q", "refs/remotes/origin/HEAD"], {}, true),
    verify.out(["--no-optional-locks", "-C", dir, "for-each-ref", "--format=%(refname)", "refs/remotes/origin"]),
  ]);
  const refs = refsRaw.split("\n").filter(Boolean);
  if (!refs.length) return "";
  const primary = defaultRef || ["refs/remotes/origin/main", "refs/remotes/origin/master"].find((r) => refs.includes(r));
  const candidatesList = [...new Set([upstream, primary].filter((r) => r?.startsWith("refs/remotes/origin/") && refs.includes(r)))];
  const diffCache = new Map();
  for (const ref of candidatesList) {
    const c = await verify.out(["--no-optional-locks", "-C", dir, "cherry", ref, "HEAD"]);
    if (!c.split("\n").some((l) => l.startsWith("+")))
      return `HEAD 各提交 patch 等价于 ${ref} 上的提交（rebase/squash 合并）`;
    const base = await verify.out(["--no-optional-locks", "-C", dir, "merge-base", "HEAD", ref], {}, true);
    if (!base) continue;
    if (!diffCache.has(base)) {
      const diff = await verify.out(["--no-optional-locks", "-C", dir, "diff", "--no-ext-diff", "--no-textconv", base, "HEAD"], { maxBuffer: 256 * 1024 * 1024 });
      if (!diff.trim()) return `相对 ${ref} 无净改动`;
      diffCache.set(base, (await patchIdsOf(diff, verify)).values().next().value);
    }
    const bp = diffCache.get(base);
    if (!bp) continue;
    const up = await verify.out(["--no-optional-locks", "-C", dir, "log", "--no-ext-diff", "--no-textconv", "--no-merges", "-n", "400", "-p", `${base}..${ref}`], { maxBuffer: 256 * 1024 * 1024 });
    if ((await patchIdsOf(up, verify)).has(bp)) return `HEAD 整支改动等价于 ${ref} 上的提交（squash 合并）`;
  }
  return null;
}

// 纯 JS 遍历非良性 ignored 目录：检出嵌套仓库（普通 .git / bare / 不可读）与珍贵文件，
// 遇到内层良性目录段（如 apps/web/node_modules）立即剪枝，不浪费 I/O。
function walkNonBenignIgnoredDir(rootDir, startRel, { nested, precious, propExempt, tops }) {
  let count = 0;
  const stack = [startRel];
  while (stack.length) {
    const rel = stack.pop();
    const abs = join(rootDir, rel);
    let ents;
    try {
      ents = readdirSync(abs, { withFileTypes: true });
    } catch {
      nested.add(rel);
      continue;
    }
    ents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let hasDotGit = false;
    let hasHead = false;
    let hasBareCompanion = false;
    for (const e of ents) {
      if (e.name === ".git") {
        hasDotGit = true;
        break;
      }
      if (e.name === "HEAD" && e.isFile()) hasHead = true;
      else if ((e.name === "objects" || e.name === "refs") && e.isDirectory()) hasBareCompanion = true;
      else if (e.name === "config" && e.isFile()) hasBareCompanion = true;
    }
    if (hasDotGit || (hasHead && hasBareCompanion)) {
      nested.add(rel);
      continue;
    }
    for (const e of ents) {
      const childRel = `${rel}${e.name}`;
      if (e.isDirectory()) {
        if (hasBenignSegment(childRel)) {
          count++;
          tops.add(`${childRel.split("/")[0]}/`);
          continue;
        }
        stack.push(`${childRel}/`);
      } else {
        count++;
        tops.add(childRel.includes("/") ? `${childRel.split("/")[0]}/` : childRel);
        if (isPrecious(childRel)) {
          if (propertiesBenign(join(rootDir, childRel))) propExempt.push(childRel);
          else precious.push(childRel);
        }
      }
    }
  }
  return count;
}

// ---------- f/g. git 侧判定（拆分为纯本地阶段与远端验证阶段，避免慢 fetch 占满本地扫描槽位） ----------
const NF = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false"];

async function gitLocalStateReasons(dir, notes, gitDir, gitCommon) {
  const reasons = [];
  // 单次 status 同时拿到脏源码与折叠后的 ignored 条目（保守模式加 --ignored=matching）；
  // -unormal 覆盖 status.showUntrackedFiles=no 且避免无谓展开数万未跟踪文件。
  const statusArgs = [
    ...NF,
    "-C",
    dir,
    "status",
    "--porcelain=v1",
    "-z",
    "-unormal",
    "--no-renames",
    ...(disposable ? [] : ["--ignored=matching"]),
  ];
  const st = await sh("git", statusArgs, { maxBuffer: 256 * 1024 * 1024, timeout: 60000 });
  const ignoredEntries = [];
  let dirtyCount = 0;
  if (st === null) {
    reasons.push("git status 执行失败");
  } else if (st) {
    const tokens = st.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) continue;
      const xy = tok.slice(0, 2);
      if (xy === "!!") {
        ignoredEntries.push(tok.slice(3));
      } else {
        dirtyCount++;
        if (xy[0] === "R" || xy[0] === "C" || xy[1] === "R" || xy[1] === "C") i++;
      }
    }
    if (dirtyCount) reasons.push(`${dirtyCount} 个未提交文件`);
  }

  if (reasons.length && !diagnose) return { reasons, needsRemote: false };

  if (disposable) {
    notes.push("临时树：ignored 数据可丢弃，未扫描");
  } else if (st !== null && ignoredEntries.length) {
    const nested = new Set();
    const precious = [];
    const propExempt = [];
    const tops = new Set();
    let ignoredCount = 0;
    for (const p of ignoredEntries) {
      if (p.endsWith("/")) {
        if (hasBenignSegment(p)) {
          ignoredCount++;
          tops.add(`${p.split("/")[0]}/`);
          continue;
        }
        ignoredCount += walkNonBenignIgnoredDir(dir, p, { nested, precious, propExempt, tops });
      } else {
        ignoredCount++;
        tops.add(p.includes("/") ? `${p.split("/")[0]}/` : p);
        if (!hasBenignSegment(p) && isPrecious(p)) {
          if (propertiesBenign(join(dir, p))) propExempt.push(p);
          else precious.push(p);
        }
      }
    }
    if (nested.size) reasons.push(`含嵌套仓库/不可枚举目录：${[...nested].sort().join("、")}`);
    if (propExempt.length) {
      propExempt.sort();
      notes.push(`${propExempt.length} 个 properties 仅含 SDK 路径键已豁免（${propExempt.join("、")}）`);
    }
    if (precious.length) {
      precious.sort();
      reasons.push(`含珍贵忽略文件：${precious.join("、")}`);
    } else if (ignoredCount > 0) {
      const topList = [...tops].sort();
      notes.push(`忽略文件 ${ignoredCount} 个（${topList.slice(0, 8).join("、")}${topList.length > 8 ? "、…" : ""}）`);
    }
  }

  // assume-unchanged / skip-worktree / gitlink 子模块：优先纯 JS 二进制解析 index，失败回退 ls-files -s -v
  const idx = parseGitIndexFast(gitDir, gitCommon);
  if (idx !== null) {
    if (idx.flagged.length)
      reasons.push(`含 assume-unchanged/skip-worktree 标记文件 ${idx.flagged.length} 个（${idx.flagged.slice(0, 8).join("、")}${idx.flagged.length > 8 ? "、…" : ""}）`);
    if (idx.subs.length) reasons.push(`含 git 子模块（其内部本地状态不可评估）：${idx.subs.length} 个`);
  } else {
    const lv = await sh("git", [...NF, "-C", dir, "ls-files", "-s", "-v", "-z"]);
    if (lv === null) reasons.push("git ls-files -s -v 执行失败");
    else {
      const entries = lv.split("\0").filter(Boolean).map((l) => {
        const tab = l.indexOf("\t");
        return { tag: l[0], mode: l.slice(2, l.indexOf(" ", 2)), path: l.slice(tab + 1) };
      });
      const flagged = entries.filter((e) => /^[a-zS]$/.test(e.tag)).map((e) => e.path);
      if (flagged.length)
        reasons.push(`含 assume-unchanged/skip-worktree 标记文件 ${flagged.length} 个（${flagged.slice(0, 8).join("、")}${flagged.length > 8 ? "、…" : ""}）`);
      const subs = new Set(entries.filter((e) => e.mode === "160000").map((e) => e.path));
      if (subs.size) reasons.push(`含 git 子模块（其内部本地状态不可评估）：${subs.size} 个`);
    }
  }

  if (reasons.length && !diagnose) return { reasons, needsRemote: false };

  if (deliveredHead) {
    const head = await resolveHeadSha(dir, gitDir, gitCommon);
    if (head?.toLowerCase() !== deliveredHead.toLowerCase()) reasons.push("HEAD 与已交付提交不一致");
    else {
      notes.push(`已交付 HEAD ${head}`);
      forceDelOk.add(norm(dir));
    }
    return { reasons, needsRemote: false };
  }

  return { reasons, needsRemote: true };
}

async function gitRemoteVerifyReasons(dir, notes, gitDir, gitCommon, refetch = false) {
  const reasons = [];
  try {
    const verify = verifier(dir);
    if (!(await hasOriginRemote(gitCommon, verify)))
      reasons.push("无 origin 远端配置");
    else if (!(await refreshRemote(gitCommon, verify, refetch && !disposable)))
      reasons.push("远端刷新未完成，无法验证推送状态（本轮不重试失败的 fetch）");
    else {
      const shipped = await headShipped(dir, gitDir, gitCommon, verify);
      if (shipped === "") reasons.push("无 refs/remotes/origin/* 远端引用");
      else if (!shipped) reasons.push("HEAD 未确认交付（可能本地提交未推送；未遍历其他 topic 分支做 patch 比较）");
      else {
        notes.push(shipped);
        forceDelOk.add(norm(dir));
      }
    }
  } catch (e) {
    if (!(e instanceof VerificationStopped)) throw e;
    reasons.push(e.message);
  }
  return reasons;
}

async function gitStateReasons(dir, notes, gitDir, gitCommon, refetch = false) {
  const { reasons, needsRemote } = await gitLocalStateReasons(dir, notes, gitDir, gitCommon);
  if (needsRemote) reasons.push(...(await gitRemoteVerifyReasons(dir, notes, gitDir, gitCommon, refetch)));
  return reasons;
}

// ---------- 构建产物清理（--purge-build） ----------
function isPurgeTarget(abs, name) {
  const has = (...p) => existsSync(join(abs, ...p));
  switch (name.toLowerCase()) {
    case "target":
      return has(".rustc_info.json") || has("CACHEDIR.TAG") || ["debug", "release"].some((d) => has(d, ".cargo-lock") || has(d, ".cargo-artifact-lock") || has(d, ".fingerprint"));
    case ".build":
    case "deriveddata":
    case "node_modules":
    case ".gradle":
      return true;
    default:
      return has("ModuleCache.noindex") || has("Build", "Intermediates.noindex");
  }
}

async function purgeTargets(dir) {
  const out = await sh("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "-C", dir, "ls-files", "-o", "-i", "--exclude-standard", "--directory", "-z"], { timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (out === null) return null;
  const found = [];
  const walk = (rel, depth) => {
    if (purgePathReason(dir, rel)) return;
    const abs = join(dir, rel);
    const name = rel.replace(/\/$/, "").split("/").pop();
    if (isPurgeTarget(abs, name)) return found.push(rel.replace(/\/$/, ""));
    if (depth >= 2) return;
    let ents = [];
    try {
      ents = readdirSync(abs, { withFileTypes: true });
    } catch {}
    for (const e of ents) if (e.isDirectory()) walk(`${rel}${e.name}/`, depth + 1);
  };
  for (const p of out.split("\0")) if (p.endsWith("/")) walk(p, 0);
  return found;
}

function purgePathReason(dir, rel) {
  const abs = resolve(dir, rel);
  const r = relative(dir, abs);
  if (!r || r === ".." || r.startsWith(`..${sep}`) || resolve(dir, r) !== abs || !inside(abs, dir))
    return "目标不在工作树内";
  let p = dir;
  try {
    if (lstatSync(p).isSymbolicLink()) return "工作树是符号链接/junction";
    for (const part of r.split(sep)) {
      p = join(p, part);
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isDirectory()) return "目标或祖先不是普通目录（符号链接/junction）";
    }
    if (!inside(realpathSync(abs), realpathSync(dir))) return "目标 realpath 越界";
  } catch {
    return "目标目录不可读取";
  }
  return null;
}

async function purgeTargetReason(dir, rel) {
  const pathReason = purgePathReason(dir, rel);
  if (pathReason) return pathReason;
  const abs = join(dir, rel);
  if (!isPurgeTarget(abs, rel.split("/").pop())) return "不再符合构建产物规则";
  const spec = `:(literal)${rel}`;
  const [tracked, untracked, ignoredRes] = await Promise.all([
    sh("git", [...NF, "-C", dir, "ls-files", "--cached", "-z", "--", spec]),
    sh("git", [...NF, "-C", dir, "ls-files", "-o", "--exclude-standard", "-z", "--", spec]),
    shErr("git", [...NF, "-C", dir, "check-ignore", "-q", "--", `${rel}/`]),
  ]);
  let gitReason = null;
  if (tracked === null || tracked) gitReason = "目标含跟踪文件或跟踪检查失败";
  else if (untracked === null || untracked) gitReason = "目标含非 ignored 文件或检查失败";
  else if (!ignoredRes.ok) gitReason = "目标不再是 ignored 目录";
  return purgePathReason(dir, rel) || gitReason || (!isPurgeTarget(abs, rel.split("/").pop()) ? "不再符合构建产物规则" : null);
}

async function duBytes(abs) {
  const o = await sh("du", ["-sk", abs], { timeout: 120000 });
  const kb = o && /^\d+(?:\s|$)/.test(o) ? Number(o.split(/\s/)[0]) : NaN;
  return Number.isFinite(kb) ? kb * 1024 : null;
}
const fmtBytes = (b) => (b === null ? "未知" : b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);

// ---------- 删除动作：原子移入回收站 + 后台清扫，或同步分片并行删除 ----------
let trashSeq = 0;
let trashDirReady = false;
const trashedItems = [];

async function removeWorktreeDir(dir, { isPlaceholder = false } = {}) {
  const useAtomicTrash = !purgeBuild && !syncDelete && !isPlaceholder;
  if (useAtomicTrash) {
    try {
      if (!trashDirReady) {
        mkdirSync(trashRoot, { recursive: true });
        trashDirReady = true;
      }
      const target = join(trashRoot, `${process.pid}-${Date.now()}-${++trashSeq}`);
      renameSync(dir, target);
      trashedItems.push(target);
      return true;
    } catch (e) {
      // 跨盘符/挂载点（EXDEV）或回收站不可写：回退同步并行删除；
      // 占用/权限失败（EPERM/EBUSY/EACCES）直接原子失败，不留半删残留。
      if (e?.code !== "EXDEV" && e?.code !== "ENOENT") {
        return !existsSync(dir);
      }
    }
  }
  try {
    await parallelRm(dir);
  } catch {}
  return !existsSync(dir);
}

function spawnTrashReaper() {
  if (!trashedItems.length) return;
  try {
    const child = spawn(process.execPath, [SELF_PATH, "--reap-trash", trashRoot], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch {}
}

// 定期维护只复用占用探测。交付、归属和删除策略由维护入口单独收紧。
if (args.length === 1 && args[0] === "--occupants") {
  const entries = await computeOccupants();
  console.log(JSON.stringify(entries && [...new Set(entries.flatMap(e => [e.raw, e.real]))]));
  process.exitCode = entries ? 0 : 1;
  await new Promise(resolve => process.stdout.write("", resolve));
  process.exit(process.exitCode ?? 0);
}

// ---------- 主流程 ----------
const rows = [];
const removedTreeDirs = new Set();
const counts = { delete: 0, deleted: 0, skip: 0, "not-a-worktree": 0, failed: 0, purge: 0, purged: 0 };
let purgeTotal = 0;
let purgeUnknown = false;
const addPurgeBytes = (sized) => {
  for (const [, b] of sized) {
    if (b === null) purgeUnknown = true;
    else purgeTotal += b;
  }
};
const report = (verdict, rel, detail, branch) => {
  rows.push({ verdict, rel, detail, branch });
  counts[verdict]++;
  console.log(`${verdict.padEnd(14)} ${rel}${branch ? `  branch=${branch}` : ""}${detail ? `  ${detail}` : ""}`);
};

if (!existsSync(scanRoot)) {
  console.log(`扫描根目录不存在：${scanRoot}`);
  process.exit(0);
}

function managedPath(dir) {
  const rootReal = tryReal(managedRoot) ?? norm(managedRoot);
  const real = tryReal(dir);
  return inside(norm(dir), norm(managedRoot)) && norm(dir) !== norm(managedRoot) &&
    real && !lstatSync(dir).isSymbolicLink() && inside(real, rootReal) && real !== rootReal;
}
if (disposable && ((!managedPath(scanRoot) && norm(scanRoot) !== norm(managedRoot)) || targetPaths.some((p) => !managedPath(p)))) {
  console.error("--disposable 只允许 T3 worktrees 管理根内的目录（含真实路径）");
  process.exit(2);
}
if (targetPaths.some((p) => !inside(norm(p), norm(scanRoot)) || norm(p) === norm(scanRoot))) {
  console.error("--path 必须是扫描根内的具体工作树，不能是扫描根本身");
  process.exit(2);
}

// 先输出扫描根再发起任何子进程（保证流式进度与测试顺序）
console.log(`扫描根：${scanRoot}${apply ? "（--apply）" : "（dry-run）"}${disposable ? "（临时树快清理）" : ""}`);
progress("读取线程绑定与进程占用快照");
const cwdReal = tryReal(process.cwd()) ?? norm(process.cwd());
const relOf = (p) => (relative(scanRoot, p) || p).replaceAll(sep, "/");

// 进程占用（异步子进程）先启动，与同步 SQLite 查询及候选目录收集重叠执行
const [occSnap, dbSnap, rootDirs] = await Promise.all([
  computeOccupants(),
  snapshotDb(),
  (async () => {
    progress("收集候选工作树");
    return targetPaths.length ? [...new Set(targetPaths)] : await candidates(scanRoot);
  })(),
]);
const externals = external && !rootOverride && !targetPaths.length && !disposable ? await externalCandidates(rootDirs, scanRoot) : [];
const extOf = new Map(externals.map((e) => [e.dir, e]));
const allTargets = [...rootDirs, ...externals.map((e) => e.dir)];

// 阶段 1A：并发执行全部本地检查（纯 FS + git status + 索引解析），绝不让慢联网阻塞本地池
const scanResults = await runPool(allTargets, WORKER_CONCURRENCY, async (dir) => {
  const ext = extOf.get(dir);
  const rel = ext ? `外部 ${dir.replaceAll(sep, "/")}` : relOf(dir);
  progress(`扫描 ${rel}`);
  const reasons = [];
  const notes = [];
  const wtReal = tryReal(dir) ?? norm(dir);

  if (disposable && !managedPath(dir)) {
    return { kind: "report", verdict: "skip", rel, detail: "临时树路径越出 T3 管理根", branch: null, inUse: false };
  }
  if (targetPaths.length && !existsSync(join(dir, ".git")) && !placeholderOnly(dir)) {
    return { kind: "report", verdict: "not-a-worktree", rel, detail: "目标不是工作树根或占位目录", branch: null, inUse: false };
  }

  const gitInfo = targetPaths.length && !existsSync(join(dir, ".git"))
    ? null
    : await inspectGitDir(dir, { allowUpward: Boolean(ext) });

  if (gitInfo === null) {
    if (!placeholderOnly(dir)) {
      return { kind: "report", verdict: "not-a-worktree", rel, detail: "非 git 目录或 gitfile 失效的残留", branch: null, inUse: false };
    }
    if (inside(cwdReal, wtReal)) reasons.push("调用者 cwd 位于此目录内（self）");
    const sn = await snapshotReasons(dir, wtReal, dbSnap, occSnap, notes);
    reasons.push(...sn.reasons);
    if (reasons.length) {
      return { kind: "report", verdict: "skip", rel, detail: [...reasons, ...notes].join("；"), branch: null, inUse: sn.inUse };
    }
    notes.push("占位目录");
    return { kind: "delete-placeholder", dir, wtReal, rel, notes, inUse: sn.inUse, boundAllSettled: sn.boundAllSettled };
  }

  const { gitDir, gitCommon, branch, isLinked } = gitInfo;
  if (ext && !ext.detached) {
    return { kind: "report", verdict: "skip", rel, detail: "扫描根之外的分支工作树（可能是手开的长期工作树），只报告", branch, inUse: false };
  }
  if (inside(cwdReal, wtReal)) reasons.push("调用者 cwd 位于此工作树内（self）");
  if (!isLinked) {
    reasons.push("独立 clone，非链接工作树");
    return { kind: "report", verdict: "skip", rel, detail: [...reasons, ...notes].join("；"), branch, inUse: false };
  }

  const sn = await snapshotReasons(dir, wtReal, dbSnap, occSnap, notes);
  reasons.push(...sn.reasons);
  if (reasons.length && !diagnose) {
    return { kind: "report", verdict: "skip", rel, detail: [...reasons, ...notes].join("；"), branch, inUse: sn.inUse };
  }

  const local = await gitLocalStateReasons(dir, notes, gitDir, gitCommon);
  reasons.push(...local.reasons);
  if (!local.needsRemote) {
    if (reasons.length) {
      const canPurge = purgeBuild && !inside(cwdReal, wtReal) && sn.reasons.length === 0;
      return { kind: "skip-git", dir, wtReal, rel, detail: [...reasons, ...notes].join("；"), branch, inUse: sn.inUse, canPurge };
    }
    notes.push("干净");
    return { kind: "delete-worktree", dir, wtReal, rel, gitDir, gitCommon, branch, notes, inUse: sn.inUse, boundAllSettled: sn.boundAllSettled };
  }

  // 该仓库首棵干净树就绪即后台预启动 fetch（不占用本地扫描池，与其余树的 git status 重叠）
  if (!fetchState.has(gitCommon)) {
    const cfg = parseLocalGitConfig(gitCommon);
    if (cfg && !cfg.hasInclude && cfg.hasOrigin) {
      const preVerify = verifier(dir);
      refreshRemote(gitCommon, preVerify, false).catch(() => {});
    }
  }
  return { kind: "pending-remote", dir, wtReal, rel, gitDir, gitCommon, branch, reasons, notes, sn };
});

// 阶段 1B：按仓库并发发起 fetch，完成后再并发做提交图/patch 验证（跨仓库绝不互相阻塞）
const pendingRemoteIndices = [];
for (let i = 0; i < scanResults.length; i++) {
  if (scanResults[i].kind === "pending-remote") pendingRemoteIndices.push(i);
}
if (pendingRemoteIndices.length) {
  await Promise.all(
    pendingRemoteIndices.map(async (idx) => {
      const r = scanResults[idx];
      r.reasons.push(...(await gitRemoteVerifyReasons(r.dir, r.notes, r.gitDir, r.gitCommon)));
      if (r.reasons.length) {
        const canPurge = purgeBuild && !inside(cwdReal, r.wtReal) && r.sn.reasons.length === 0;
        scanResults[idx] = { kind: "skip-git", dir: r.dir, wtReal: r.wtReal, rel: r.rel, detail: [...r.reasons, ...r.notes].join("；"), branch: r.branch, inUse: r.sn.inUse, canPurge };
      } else {
        r.notes.push("干净");
        scanResults[idx] = { kind: "delete-worktree", dir: r.dir, wtReal: r.wtReal, rel: r.rel, gitDir: r.gitDir, gitCommon: r.gitCommon, branch: r.branch, notes: r.notes, inUse: r.sn.inUse, boundAllSettled: r.sn.boundAllSettled };
      }
    })
  );
}

let inUseDirs = 0;
for (const r of scanResults) if (r.inUse) inUseDirs++;

// 阶段 2：按扫描顺序执行 dry-run 报告 / --purge-build / --apply 复查与删除
if (!apply) {
  for (const r of scanResults) {
    if (r.kind === "report") {
      report(r.verdict, r.rel, r.detail, r.branch);
    } else if (r.kind === "skip-git") {
      report("skip", r.rel, r.detail, r.branch);
      if (r.canPurge) {
        const targets = await purgeTargets(r.dir);
        if (targets?.length) {
          const sized = await Promise.all(targets.map(async (t) => [t, measureSize ? await duBytes(join(r.dir, t)) : null]));
          const sum = sized.some(([, b]) => b === null) ? null : sized.reduce((a, [, b]) => a + b, 0);
          const sizeLabel = measureSize ? fmtBytes(sum) : "未统计（--measure-size 可统计）";
          const list = sized.map(([t, b]) => (measureSize ? `${t}(${fmtBytes(b)})` : t)).join("、");
          addPurgeBytes(sized);
          report("purge", r.rel, `可清构建产物 ${sizeLabel}：${list}`, r.branch);
        }
      }
    } else {
      report("delete", r.rel, r.notes.join("；"), r.branch ?? null);
    }
  }
} else {
  // 批量 --apply：先收集所有待删项，按需拍一次新鲜快照，再并发复查与删除
  const deletables = scanResults.filter((r) => r.kind === "delete-placeholder" || r.kind === "delete-worktree");
  let batchOccPromise = null;
  const getBatchOcc = () => {
    if (!batchOccPromise) batchOccPromise = computeOccupants();
    return batchOccPromise;
  };
  // 只有存在未直接绑定已终结线程的目标（如 unbound）时才需要重扫进程占用
  if (deletables.some((r) => !r.boundAllSettled)) getBatchOcc();

  const applyOutcomes = new Map();
  const prunedCommons = new Set();

  await runPool(deletables, WORKER_CONCURRENCY, async (r) => {
    const freshDb = await snapshotDb();
    // 复查时先不查占用看直接绑定是否全终结；若非全终结再等待批级新鲜占用快照
    const preSn = await snapshotReasons(r.dir, r.wtReal, freshDb, null, [], { skipOccIfBoundSettled: true });
    let snReasons;
    if (preSn.boundAllSettled) {
      snReasons = preSn.reasons;
    } else {
      const freshOcc = await getBatchOcc();
      snReasons = (await snapshotReasons(r.dir, r.wtReal, freshDb, freshOcc, [])).reasons;
    }

    if (r.kind === "delete-placeholder") {
      const rePh = [...snReasons];
      if (disposable && (!managedPath(r.dir) || tryReal(r.dir) !== r.wtReal)) rePh.push("删除前占位目录路径改变或越界");
      if (rePh.length) {
        applyOutcomes.set(r, { verdict: "skip", detail: `删除前复查发现阻断：${rePh.join("；")}` });
        return;
      }
      const ok = await removeWorktreeDir(r.dir, { isPlaceholder: true });
      if (!ok) {
        applyOutcomes.set(r, { verdict: "failed", detail: "占位目录删除失败" });
      } else {
        removedTreeDirs.add(r.dir);
        applyOutcomes.set(r, { verdict: "deleted", detail: r.notes.join("；") });
      }
      return;
    }

    // delete-worktree
    const reReasons = [
      ...(disposable && (!managedPath(r.dir) || (tryReal(r.dir) ?? norm(r.dir)) !== r.wtReal) ? ["删除前工作树路径改变或越界"] : []),
      ...snReasons,
      ...(await gitStateReasons(r.dir, [], r.gitDir, r.gitCommon, true)),
    ];
    if (reReasons.length) {
      applyOutcomes.set(r, { verdict: "skip", detail: `删除前复查发现阻断：${reReasons.join("；")}` });
      return;
    }

    progress(`删除工作树 ${r.rel}`);
    const deleteStarted = performance.now();
    const ok = await removeWorktreeDir(r.dir, { isPlaceholder: false });
    if (!ok) {
      applyOutcomes.set(r, { verdict: "failed", detail: "目录删除失败（占用或权限）" });
      return;
    }
    progress(`删除工作树完成 ${r.rel}（${Math.round(performance.now() - deleteStarted)}ms）`);
    prunedCommons.add(r.gitCommon);
    removedTreeDirs.add(r.dir);
    applyOutcomes.set(r, { verdict: "deleted", needsBranchCleanup: true });
  });

  // 按仓库合并 worktree prune（每仓库一次），再按仓库批量删除本地分支（免 N 次 git 启动与 packed-refs 锁竞争）
  await runPool([...prunedCommons], WORKER_CONCURRENCY, async (c) => {
    await shErr("git", ["--git-dir", c, "worktree", "prune"]);
  });

  const branchTargets = deletables.filter((r) => applyOutcomes.get(r)?.needsBranchCleanup && r.branch);
  const branchesByCommon = new Map();
  for (const r of branchTargets) {
    const arr = branchesByCommon.get(r.gitCommon) ?? [];
    arr.push(r);
    branchesByCommon.set(r.gitCommon, arr);
  }
  await runPool([...branchesByCommon.entries()], WORKER_CONCURRENCY, async ([gitCommon, list]) => {
    const parseDeleted = (out) => {
      const done = new Set();
      for (const line of String(out || "").split(/\r?\n/)) {
        const m = /^Deleted branch (.+?) \(was /.exec(line.trim());
        if (m) done.add(m[1]);
      }
      return done;
    };
    const bd = await shErr("git", ["--git-dir", gitCommon, "branch", "-d", "--", ...list.map((r) => r.branch)], { env: { LC_ALL: "C" } });
    const deletedSoft = bd.ok ? new Set(list.map((r) => r.branch)) : parseDeleted(bd.out);
    const remainingForce = [];
    const remainingOther = [];
    for (const r of list) {
      if (deletedSoft.has(r.branch)) r.notes.push(`分支 ${r.branch} 已删`);
      else if (forceDelOk.has(norm(r.dir))) remainingForce.push(r);
      else remainingOther.push(r);
    }
    if (remainingForce.length) {
      const bf = await shErr("git", ["--git-dir", gitCommon, "branch", "-D", "--", ...remainingForce.map((r) => r.branch)], { env: { LC_ALL: "C" } });
      const deletedForce = bf.ok ? new Set(remainingForce.map((r) => r.branch)) : parseDeleted(bf.out);
      for (const r of remainingForce) {
        if (deletedForce.has(r.branch)) r.notes.push(`分支 ${r.branch} 已删（-D，改动已在远端）`);
        else r.notes.push(`分支 ${r.branch} 保留（${bf.err || "branch -D 失败"}）`);
      }
    }
    for (const r of remainingOther) {
      r.notes.push(`分支 ${r.branch} 保留（${bd.err || "branch -d 失败"}）`);
    }
  });

  // 按扫描顺序输出结论，并处理 --purge-build 的产物删除
  for (const r of scanResults) {
    if (r.kind === "report") {
      report(r.verdict, r.rel, r.detail, r.branch);
    } else if (r.kind === "skip-git") {
      report("skip", r.rel, r.detail, r.branch);
      if (r.canPurge) {
        const targets = await purgeTargets(r.dir);
        if (targets?.length) {
          const sized = await Promise.all(targets.map(async (t) => [t, measureSize ? await duBytes(join(r.dir, t)) : null]));
          const purgeOccupants = await computeOccupants();
          const failed = [];
          const removed = [];
          for (const entry of sized) {
            const [t] = entry;
            const blocked = (await snapshotReasons(r.dir, r.wtReal, await snapshotDb(), purgeOccupants, [])).reasons;
            const targetReason = await purgeTargetReason(r.dir, t);
            if (blocked.length || targetReason) {
              report("skip", r.rel, `删除产物前复查发现阻断：${t}（${[...blocked, targetReason].filter(Boolean).join("；")}）`, r.branch);
              continue;
            }
            progress(`删除产物 ${r.rel}/${t}`);
            const started = performance.now();
            try {
              await parallelRm(join(r.dir, t));
            } catch {}
            progress(`删除产物结束 ${r.rel}/${t}（${Math.round(performance.now() - started)}ms）`);
            if (existsSync(join(r.dir, t))) failed.push(t);
            else removed.push(entry);
          }
          addPurgeBytes(removed);
          if (failed.length) report("failed", r.rel, `产物删除失败：${failed.join("、")}`, r.branch);
          if (removed.length) report("purged", r.rel, `已清构建产物${measureSize ? "" : "（未统计）"}：${removed.map(([t, b]) => (measureSize ? `${t}(${fmtBytes(b)})` : t)).join("、")}`, r.branch);
        }
      }
    } else {
      const outcome = applyOutcomes.get(r);
      report(outcome.verdict, r.rel, outcome.detail ?? r.notes.join("；"), r.branch ?? null);
    }
  }

  // 仅清理本轮删除子树后留下的一级分组，不枚举/删除其他空目录。
  const groups = [...new Set([...removedTreeDirs].map(dirname).filter((g) => dirname(g) === scanRoot))];
  if (groups.length) {
    const gDb = await snapshotDb();
    let gOcc = null;
    for (const g of groups) {
      const gr = tryReal(g) ?? norm(g);
      if (!existsSync(g) || inside(cwdReal, gr)) continue;
      if (gOcc === null && platform() !== "win32") gOcc = await getBatchOcc();
      if ((await snapshotReasons(g, gr, gDb, gOcc, [])).reasons.length) continue;
      try {
        rmdirSync(g);
        report("deleted", relOf(g), "删空的分组目录", null);
      } catch {}
    }
  }

  // --purge-build --apply 同步清空历史回收站，确保磁盘空间立即释放；
  // 常规 --apply 由分离后台进程异步清扫回收站。
  if (purgeBuild) await drainTrashDir(trashRoot);
  else spawnTrashReaper();
}

// ---------- 输出 ----------
const total = rows.length;
console.log(
  `汇总：共 ${total} 个目录 — 可删 ${counts.delete} / 已删 ${counts.deleted} / skip ${counts.skip} / not-a-worktree ${counts["not-a-worktree"]} / failed ${counts.failed}`
);
if (purgeBuild) console.log(`构建产物：可清 ${counts.purge} / 已清 ${counts.purged}，${!measureSize ? "空间未统计" : purgeUnknown ? `已知 ${fmtBytes(purgeTotal)}，另有未知大小` : `共 ${fmtBytes(purgeTotal)}`}`);
console.log(`在用工作树（绑定线程未终结或有进行中 run）：${inUseDirs} 个`);
if (!apply && counts.delete + counts.purge > 0) console.log("（dry-run：加 --apply 执行删除）");
if (dbHandle?.db) try { dbHandle.db.close(); } catch {}
process.exit(counts.failed > 0 ? 1 : 0);
