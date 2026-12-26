import test from "node:test";
import assert from "node:assert/strict";
import { openBridge } from "./opencode-bridge.mjs";

async function fixture(t, mode = "read") {
  const b = await openBridge(mode);
  t.after(b.close);
  const post = (path, body, key = b.key) => fetch(b.url + "/" + path, {
    method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body),
  });
  return { ...b, post, next: async () => (await (await post("next")).json()).jobs };
}

test("只读拒绝越权和错误密钥，乱序回填只接受一次", async t => {
  const { call, post, next } = await fixture(t);
  assert.equal((await post("next", {}, "wrong")).status, 403);
  await assert.rejects(call("t3_thread_launch", {}));
  await assert.rejects(call("t3_queue", { action: "delete" }));
  const pending = Promise.all([call("t3_environment_links", {}), call("t3_thread_list", { limit: 1 })]);
  const [a, b] = await next();
  assert.equal(b.args.limit, 1);
  for (const [job, value] of [[b, 2], [a, 1]]) {
    assert.equal((await post("result", { id: job.id, value })).status, 200);
    assert.equal((await post("result", { id: job.id, value })).status, 409);
  }
  assert.deepEqual(await pending, [1, 2]);
});

test("写请求不重发，超时后拒绝迟到回执", async t => {
  const { call, post, next } = await fixture(t, "write");
  await assert.rejects(call("delete_scheduled_task", {}));
  const failure = assert.rejects(call("t3_thread_send", {}, { timeoutMs: 200 }), { transportUnknown: true });
  const [a] = await next();
  const second = call("t3_queue", { action: "read" });
  const jobs = await next();
  assert.deepEqual(jobs.map(j => j.name), ["t3_queue"]);
  await post("result", { id: jobs[0].id, value: false });
  assert.equal(await second, false);
  await failure;
  assert.equal((await post("result", { id: a.id, value: true })).status, 409);
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

test("容量快照 CLI 经桥接读取四端并退出，监听随命令销毁", { timeout: 10000 }, async t => {
  const child = spawn(process.execPath, [fileURLToPath(new URL("patrol-snapshot.mjs", import.meta.url)), "--capacity-only"], {
    env: { ...process.env, BSTACK_OPENCODE_BRIDGE: "read" },
  });
  t.after(() => child.kill());
  const exit = once(child, "close");
  let output = "";
  child.stdout.on("data", chunk => output += chunk);
  const { url, key } = JSON.parse(String((await once(child.stderr, "data"))[0]));
  const post = async (path, body) => (await fetch(url + "/" + path, {
    method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body),
  })).json();
  const values = {
    t3_environment_links: { environmentId: "local", links: ["x","y","z"].map(environmentId => ({ environmentId, status: "reachable" })) },
    t3_thread_list: { threads: [] }, t3_project_list: { projects: [] },
  };
  while (true) {
    const packet = await Promise.race([exit.then(() => null), post("next").catch(() => null)]);
    if (!packet || packet.done) break;
    await Promise.all(packet.jobs.map(async ({ id, name }) => {
      assert.ok(Object.hasOwn(values, name));
      await post("result", { id, value: values[name] });
    }));
  }
  assert.equal((await exit)[0], 0);
  const snap = JSON.parse(output);
  assert.equal(snap.environments.length, 4);
  assert.ok(snap.environments.every(e => e.capacity && !e.error));
  await assert.rejects(post("next"));
});

test("按文档执行 Code Mode 示例，兼容原始对象与 MCP 文本回执", async t => {
  const { readFileSync } = await import("node:fs");
  const doc = readFileSync(new URL("../references/opencode-bridge.md", import.meta.url), "utf8");
  const { url, key, call, finishSession } = await fixture(t);
  const source = doc.split("```js\n")[1].split("```")[0].replace("LOCAL_URL", url).replace("TEMP_KEY", key);
  const AsyncFunction = (async () => {}).constructor;
  const run = new AsyncFunction("tools", source);
  const work = Promise.all([call("t3_environment_links", {}), call("t3_thread_list", { limit: 1 })]);
  const client = run({ T3_NAMESPACE: {
    t3_environment_links: async () => ({ links: [] }),
    t3_thread_list: async ({ limit }) => ({ content: [{ text: JSON.stringify({ limit }) }] }),
  } });
  assert.deepEqual(await work, [{ links: [] }, { limit: 1 }]);
  finishSession();
  assert.equal(await client, 2);
});
