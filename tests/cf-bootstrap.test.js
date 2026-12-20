import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { bootstrap, ensureHashSalt, renderWrangler } from "../scripts/cf-bootstrap.js";

function mockCf(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const key = `${opts.method || "GET"} ${String(url).replace("https://api.cloudflare.com/client/v4", "").split("?")[0]}`;
    calls.push(key);
    const hit = routes[key];
    if (!hit) return new Response(JSON.stringify({ success: false }), { status: 404 });
    return new Response(JSON.stringify({ success: true, result: hit }), { status: 200 });
  };
  return { fetchImpl, calls };
}

async function tmpToml(content) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boot-"));
  const file = path.join(dir, "wrangler.toml");
  await fs.writeFile(file, content);
  return file;
}

test("复刻者：KV / D1 / Pages 全部自动新建", async () => {
  const { fetchImpl, calls } = mockCf({
    "GET /accounts/acc/storage/kv/namespaces": [],
    "POST /accounts/acc/storage/kv/namespaces": { id: "newkv" },
    "GET /accounts/acc/d1/database": [],
    "POST /accounts/acc/d1/database": { uuid: "newd1" },
    "POST /accounts/acc/pages/projects": { name: "preferred-sub-generator" },
  });
  const file = await tmpToml(renderWrangler({ project: "preferred-sub-generator", kvId: "oldkv", d1Id: "oldd1", d1Name: "speed-feedback" }));
  const r = await bootstrap({ env: { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "t", BOOTSTRAP_PAGES: "1" }, fetchImpl, wranglerPath: file });
  assert.equal(r.kv.id, "newkv");
  assert.equal(r.d1.id, "newd1");
  assert.equal(r.pages.created, true);
  const toml = await fs.readFile(file, "utf8");
  assert.match(toml, /id = "newkv"/);
  assert.match(toml, /database_id = "newd1"/);
  assert.ok(calls.includes("POST /accounts/acc/pages/projects"));
});

test("原部署：已有 NAMESPACE secret 不新建，D1 查询无权限时沿用仓库里的 id", async () => {
  const { fetchImpl, calls } = mockCf({});
  const file = await tmpToml(renderWrangler({ project: "preferred-sub-generator", kvId: "kv1", d1Id: "d1-keep", d1Name: "speed-feedback" }));
  const r = await bootstrap({ env: { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_NAMESPACE_ID: "kv1" }, fetchImpl, wranglerPath: file });
  assert.equal(r.kv.id, "kv1");
  assert.equal(r.d1.id, "d1-keep");
  assert.ok(!calls.some((c) => c.startsWith("POST /accounts/acc/storage")));
});

test("D1 建不了时去掉绑定，回传降级为 KV", async () => {
  const { fetchImpl } = mockCf({ "GET /accounts/acc/storage/kv/namespaces": [{ id: "k", title: "preferred-sub-generator-kv" }] });
  const file = await tmpToml("");
  const r = await bootstrap({ env: { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "t" }, fetchImpl, wranglerPath: file });
  assert.equal(r.kv.id, "k");
  assert.equal(r.d1.skipped, true);
  assert.doesNotMatch(await fs.readFile(file, "utf8"), /d1_databases/);
});

test("ensureHashSalt：id 非 32 位十六进制时拒绝且不发请求；合法 id 走固定 Cloudflare host", async () => {
  const account = "a".repeat(32);
  const kvId = "b".repeat(32);
  let stored = "";
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    calls.push(String(url));
    if (opts.method === "PUT") { stored = opts.body; return new Response("", { status: 200 }); }
    return new Response(stored, { status: stored ? 200 : 404 });
  };
  const made = await ensureHashSalt({ account, token: "t", kvId, fetchImpl });
  assert.deepEqual(made, { provisioned: true, created: true, confirmed: true });
  assert.ok(calls.every((u) => u.startsWith(`https://api.cloudflare.com/client/v4/accounts/${account}/storage/kv/namespaces/${kvId}/values/`)));

  let badCalls = 0;
  await assert.rejects(
    ensureHashSalt({ account: "../../evil", token: "t", kvId, fetchImpl: async () => { badCalls += 1; return new Response("", { status: 200 }); } }),
    /格式无效/
  );
  assert.equal(badCalls, 0, "格式无效不得发请求");
});

test("ensureHashSalt：回读到并发预置的另一把可用盐时采纳（不误报未确认）", async () => {
  const winner = "12345678-1234-4234-8234-123456789abc";
  let reads = 0;
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "PUT") return new Response("", { status: 200 });
    reads += 1;
    return reads === 1 ? new Response("", { status: 404 }) : new Response(winner, { status: 200 });
  };
  const out = await ensureHashSalt({ account: "a".repeat(32), token: "t", kvId: "b".repeat(32), fetchImpl });
  assert.equal(out.provisioned, true);
  assert.equal(out.confirmed, true);
  assert.equal(out.adopted, true);
});

test("ensureHashSalt：两个并发 bootstrap 都先读到空、后写者胜出时双读确认收敛到同一把盐", async () => {
  let stored = "";
  let putsArrived = 0;
  let releasePuts;
  const putGate = new Promise((resolve) => { releasePuts = resolve; });
  const fetchImpl = async (url, opts = {}) => {
    if (opts.method === "PUT") {
      putsArrived += 1;
      if (putsArrived === 2) releasePuts();
      await putGate;
      stored = opts.body;
      return new Response("", { status: 200 });
    }
    return stored ? new Response(stored, { status: 200 }) : new Response("", { status: 404 });
  };
  const args = { account: "a".repeat(32), token: "t", kvId: "b".repeat(32), fetchImpl };
  const [one, two] = await Promise.all([ensureHashSalt(args), ensureHashSalt(args)]);
  assert.equal(one.provisioned, true);
  assert.equal(two.provisioned, true);
  assert.equal(one.confirmed, true, "both concurrent bootstraps confirm the settled salt");
  assert.equal(two.confirmed, true);
  assert.equal([one, two].filter((r) => r.adopted).length, 1, "exactly the loser adopts the winner salt; the winner keeps its own");
  assert.ok(stored.length >= 16, "the shared KV holds one settled salt both observed twice");
});
