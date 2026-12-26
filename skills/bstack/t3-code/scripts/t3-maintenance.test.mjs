import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

test("非默认根、独立分支、工作树、脏树、PR、并发 run 与未知归属", (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "maintenance-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const repo = join(home, "repo"),
    root = join(home, "custom"),
    remote = join(home, "bare");
  mkdirSync(repo);
  mkdirSync(join(home, "userdata"));
  const env = {
    ...process.env,
    T3CODE_HOME: home,
    BSTACK_CONFIG_DIR: home,
    GIT_COMMITTER_DATE: "2024-01-01T12:00:00Z",
    GIT_AUTHOR_DATE: "2024-01-01T12:00:00Z",
  };
  const run = (cmd, ...args) =>
    execFileSync(cmd, args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  const git = (...a) => run("git", ...a);
  git("init", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "test");
  git("commit", "--allow-empty", "-m", "base");
  git("clone", "--bare", ".", remote);
  git("remote", "add", "origin", remote);
  const db = new DatabaseSync(join(home, "userdata", "statev2.sqlite"));
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,archived_at,deleted_at);
CREATE TABLE orchestration_v2_projection_threads(thread_id,project_id,payload_json);
CREATE TABLE orchestration_v2_projection_runs(thread_id,status);`);
  const alias = join(home, "project-link");
  symlinkSync(repo, alias, process.platform === "win32" ? "junction" : "dir");
  db.prepare("INSERT INTO projection_projects VALUES(1,?,NULL,NULL)").run(alias);
  db.prepare("INSERT INTO projection_projects VALUES(2,?,NULL,NULL)").run(repo);
  mkdirSync(root);
  const rootAlias = join(home, "worktrees");
  symlinkSync(root, rootAlias, process.platform === "win32" ? "junction" : "dir");
  const outside = join(home, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(root, "escaped"), process.platform === "win32" ? "junction" : "dir");
  const path = (n) => join(root, "repo", "t3-" + n);
  for (const name of [
    "merged",
    "active",
    "otherRoot",
    "nested",
    "escape",
    "wrong",
    "open",
    "dirty",
    "tree",
    "remote",
    "new",
    "unknown",
    "unmerged",
    "pinned",
    "recent",
    "ignored",
    "marker",
  ]) {
    const branch = "t3/" + name;
    git("branch", branch);
    if (["dirty", "tree", "ignored", "nested"].includes(name)) git("worktree", "add", path(name), branch);
    if (name === "dirty") writeFileSync(join(path(name), "local"), "save");
    if (name === "ignored") {
      writeFileSync(join(repo, ".git", "info", "exclude"), "cache/\n");
      mkdirSync(join(path(name), "cache"));
      writeFileSync(join(path(name), "cache", "secret"), "save");
    }
    if (name === "remote") git("push", "origin", branch);
    if (name === "unmerged")
      git("update-ref", "refs/heads/" + branch, git("commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "local"));
    if (name === "unknown") continue;
    const ts = name === "recent" ? new Date().toISOString() : "2024-01-02T00:00:00.000Z";
    const record = {
      branch,
      worktreePath: join(
        name === "wrong" ? outside : rootAlias,
        name === "escape" ? "escaped" : "repo",
        "t3-" + name,
      ),
      settledOverride: name === "new" ? null : "settled",
      updatedAt: ts,
      settledAt: ts,
      pinnedAt: name === "pinned" ? ts : null,
      pullRequests: name === "open" ? [{ snapshot: { state: "open" } }] : [],
    };
    if (name === "nested")
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,2,?)").run(
        "other-active",
        JSON.stringify({ worktreePath: join(rootAlias, "repo", "t3-" + name, "child"), branch: null }),
      );
    if (name === "otherRoot")
      db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,2,?)").run(
        "same-repo",
        JSON.stringify({ branch, settledOverride: null }),
      );
    if (name === "active")
      db.prepare("INSERT INTO orchestration_v2_projection_runs VALUES(?,'running')").run(name);
    db.prepare("INSERT INTO orchestration_v2_projection_threads VALUES(?,1,?)").run(name, JSON.stringify(record));
  }
  db.close();
  mkdirSync(path("marker"));
  writeFileSync(join(path("marker"), ".worktree-placeholder"), "user data");
  const invoke = (...flags) =>
    JSON.parse(
      run(
        process.execPath,
        fileURLToPath(new URL("./t3-maintenance.mjs", import.meta.url)),
        "--root",
        flags.includes("--apply") ? rootAlias : root,
        "--json",
        ...flags,
      ),
    );
  // 远端主线前进，本机缺少对象。预演只补对象，不写任何引用和 FETCH_HEAD。
  const tip = git(
    "-C",
    remote,
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.org",
    "commit-tree",
    "HEAD^{tree}",
    "-p",
    "HEAD",
    "-m",
    "upstream",
  );
  git("-C", remote, "update-ref", "refs/heads/main", tip);
  const before = git("show-ref");
  assert.throws(() => git("cat-file", "-e", tip));
  const preview = invoke();
  assert.equal(git("cat-file", "-t", tip), "commit");
  assert.equal(git("show-ref"), before);
  assert.ok(!existsSync(join(repo, ".git", "FETCH_HEAD")));
  assert.ok(preview.rows.every((r) => ["branch", "worktree", "placeholder", "repo"].includes(r.type)));
  assert.equal(preview.counts.error, 0);
  assert.deepEqual(
    preview.rows.filter((r) => r.action === "candidate").map((r) => r.subject),
    process.platform === "win32" ? ["t3/marker", "t3/merged"] : ["t3/marker", "t3/merged", "t3/tree"],
  );
  assert.ok(git("branch", "--list", "t3/merged"));
  const subdir = join(alias, "inner");
  mkdirSync(subdir);
  const rejected = invoke("--repo", subdir, "--apply");
  assert.equal(rejected.counts.removed, 0);
  assert.equal(rejected.rows[0].reason, "非仓库根");
  assert.equal(preview.rows.find((r) => r.subject === "t3/otherRoot").reason, "线程未终结或仍在使用");
  assert.equal(preview.rows.find((r) => r.subject === "t3/nested").reason, "线程未终结或仍在使用");
  for (const name of ["wrong", "escape"])
    assert.equal(preview.rows.find((r) => r.subject === "t3/" + name).reason, "无对应 T3 工作树记录");
  const result = invoke("--apply", "--repo", alias, "--repo", repo);
  assert.equal(result.counts.removed, preview.counts.candidate);
  assert.equal(git("branch", "--list", "t3/merged"), "");
  assert.ok(git("branch", "--list", "t3/tree"));
  assert.equal(existsSync(path("tree")), process.platform === "win32");
  assert.ok(existsSync(join(path("dirty"), "local")));
  assert.ok(existsSync(join(path("ignored"), "cache", "secret")));
  assert.ok(existsSync(join(path("marker"), ".worktree-placeholder")));
  assert.ok(existsSync(join(home, "state", "maintenance", "latest.json")));
  writeFileSync(join(home, "PAUSE"), "");
  assert.throws(() => invoke("--apply"));
  assert.throws(() => invoke("--root", ""));
});
