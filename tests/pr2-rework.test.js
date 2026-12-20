import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import { resetRateLimit } from "../src/security/rate-limit.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../src/security/auth.js";
import { handleSpeedtestFeedbackPost } from "../src/api/speedtest-feedback.js";
import {
  KV_HASH_SALT_KEY,
  hashClientIp,
  insertFeedback,
  resetHashSaltCache,
  resolveHashSalt,
} from "../src/api/speedtest-db.js";
import { handleIpFeedbackPost } from "../src/api/ip-feedback.js";
import { handleSub } from "../src/api/sub.js";
import { publicCacheKey } from "../src/utils/response.js";
import { installFakeCaches, listFakeKv } from "./helpers/fakes.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function createMapKv(seed = {}, hooks = {}) {
  const data = new Map(Object.entries(seed));
  return {
    _data: data,
    async get(key) {
      if (hooks.getDelayMs) await sleep(hooks.getDelayMs);
      if (hooks.getThrowKey === key) throw new Error("kv get boom");
      if (hooks.throwAll) throw new Error("kv boom");
      return data.has(key) ? data.get(key) : null;
    },
    async put(key, value) {
      if (hooks.putThrowKey === key) throw new Error("kv put boom");
      if (hooks.throwAll) throw new Error("kv boom");
      data.set(key, value);
    },
    async delete(key) { data.delete(key); },
    async list(options) { return listFakeKv(data, options); },
  };
}

function createPruneFailD1(seedRows = [], { insertThrows = false } = {}) {
  const rows = [...seedRows];
  let seq = rows.reduce((max, r) => Math.max(max, r.id || 0), 0);
  const db = {
    prepare(sql) {
      return {
        bind: (...args) => ({
          async run() {
            if (sql.startsWith("INSERT INTO speed_feedback")) {
              if (insertThrows) throw new Error("d1 insert boom");
              if (rows.length >= 5000) return { success: true, meta: { changes: 0 } };
              rows.push({ id: ++seq, created_at: args[0], colo: args[1] });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith("DELETE FROM speed_feedback")) throw new Error("d1 delete boom");
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql.startsWith("DELETE FROM speed_feedback")) throw new Error("d1 delete boom");
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  return { SPEED_DB: db, _rows: rows };
}

test("P-11 all: batch-prune DELETE failure at capacity aborts the insert and surfaces instead of reporting storage=d1", async () => {
  const seed = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN" }));
  const env = createPruneFailD1(seed);
  await assert.rejects(insertFeedback(env, {
    at: "2026-12-20T00:00:00.000Z", colo: "SIN", ipCountry: "SG", isp: "", speedMbps: 42, clientHash: "z",
  }), /d1 delete boom/);
  assert.equal(env._rows.length, 5000, "nothing is inserted when the batch prune fails");
});

test("P-11/M40-05: handler returns 503 (not fake d1 success) when the D1 insert throws after salt resolution", async () => {
  resetRateLimit();
  // 带 IP_HASH_SALT 保证盐解析先过、真正走到 insertFeedback 的 catch（Pickle M40-05 原假绿点）
  const env = { ...createPruneFailD1([], { insertThrows: true }), IP_HASH_SALT: "test-salt-0123456789abcdef" };
  const res = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.71" },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  }), env);
  assert.equal(res.status, 503);
  const parsed = await res.json();
  assert.equal(parsed.ok, false);
  assert.notEqual(parsed.storage, "d1");
  assert.equal(env._rows.length, 0);
});

function setupPost(ip, setupCode, token = "this-is-a-long-test-token") {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ token, setupCode }),
  });
}

test("P-12 rework: SETUP_ATTEMPTS KV get/put failures fail closed (503), correct code cannot bypass", async () => {
  resetRateLimit();
  const kv = createMapKv({}, { getThrowKey: "SETUP_ATTEMPTS", putThrowKey: "SETUP_ATTEMPTS" });
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const ip = "198.51.100.88";
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await handleAdminSetupPost(setupPost(ip, "wrong-" + i), env)).status, 503);
  }
  const ok = await handleAdminSetupPost(setupPost(ip, "correct-setup-code-9"), env);
  assert.equal(ok.status, 503);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "token is never written while attempts KV is down");
});

test("P-12 rework: attempts KV put failure alone also fails closed on the correct-code path", async () => {
  resetRateLimit();
  const kv = createMapKv({}, { putThrowKey: "SETUP_ATTEMPTS" });
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const ip = "198.51.100.89";
  assert.equal((await handleAdminSetupPost(setupPost(ip, "wrong-0"), env)).status, 503);
  assert.equal((await handleAdminSetupPost(setupPost(ip, "correct-setup-code-9"), env)).status, 503);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-12 rework: concurrent wrong codes are serialized and count fully before locking", async () => {
  resetRateLimit();
  const kv = createMapKv({}, { getDelayMs: 5 });
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const results = await Promise.all(
    [0, 1, 2, 3, 4].map((i) => handleAdminSetupPost(setupPost(`198.51.100.${100 + i}`, "wrong-" + i), env)),
  );
  // 同 isolate 串行化后前 4 次回 403，第 5 次写后复查触发锁定回 429
  assert.deepEqual(results.map((r) => r.status), [403, 403, 403, 403, 429]);
  const state = JSON.parse(kv._data.get("SETUP_ATTEMPTS"));
  assert.equal(state.failures, 5, "no concurrent failure count is lost inside the isolate");
  assert.ok(state.blockedUntil > Date.now());
  const locked = await handleAdminSetupPost(setupPost("198.51.100.200", "correct-setup-code-9"), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

function subEnv(extra = {}) {
  const kv = createMapKv({
    BEST_IPS: JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "SIN", name: "seed-node" }]),
  });
  return { SUB_KV: kv, ...extra };
}

test("P-09 rework: public cache key strips credentials, normalizes order, and separates inferred formats", () => {
  const a = publicCacheKey(new Request("https://example.com/sub?b=2&t=secret-a&a=1"), { extras: { __type: "clash" } }).url;
  const b = publicCacheKey(new Request("https://example.com/sub?a=1&token=secret-b&b=2"), { extras: { __type: "clash" } }).url;
  const c = publicCacheKey(new Request("https://example.com/sub?a=1&b=2"), { extras: { __type: "vless" } }).url;
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.doesNotMatch(a, /secret/);
});

test("P-09 rework: anonymous /sub is served via Cache API with Vary and per-format keys", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const env = subEnv();
    const url = "https://example.com/sub?n=1&uuid=22222222-2222-4222-8222-222222222222&host=a.example.org&sni=a.example.org&path=%2F";
    const clashReq = () => new Request(url, { headers: { "cf-connecting-ip": "203.0.113.80", "user-agent": "Clash/1.9" } });
    const first = await handleSub(clashReq(), env);
    assert.equal(first.status, 200);
    assert.match(first.headers.get("Vary") || "", /User-Agent/);
    assert.match(first.headers.get("Content-Disposition") || "", /preferred-sub\.yaml/);
    const firstBody = await first.text();
    assert.equal(fake.store.size, 1);

    // 生成源清空后，同一 URL+同一 UA 仍命中缓存正文
    env.SUB_KV._data.set("BEST_IPS", JSON.stringify([]));
    const second = await handleSub(clashReq(), env);
    assert.equal(second.status, 200);
    assert.equal(await second.text(), firstBody);

    // 换 UA 推断出别的格式：缓存键不同，必须走生成路径（源已空 → 显式 503，而不是串到 clash 缓存）
    const plain = await handleSub(new Request(url, { headers: { "cf-connecting-ip": "203.0.113.80", "user-agent": "curl/8.0" } }), env);
    assert.equal(plain.status, 503);
  } finally {
    fake.restore();
  }
});

test("P-09 rework: edgetunnel bypass now counts in the anonymous read bucket even when params vary", async () => {
  resetRateLimit();
  const env = subEnv();
  const ip = "203.0.113.81";
  let lastStatus = null;
  for (let i = 1; i <= 61; i += 1) {
    const res = await handleSub(new Request(
      `https://example.com/sub?uuid=00000000-0000-4000-8000-000000000000&host=example.com&n=${i}`,
      { headers: { "cf-connecting-ip": ip, "user-agent": "edgetunnel/1.0" } },
    ), env);
    lastStatus = res.status;
    if (i <= 60) assert.equal(res.status, 200, `edgetunnel request ${i}`);
  }
  assert.equal(lastStatus, 429);
});

test("P-33 all: concurrent cold starts share the provisioned KV salt (runtime reads, never mints)", async () => {
  resetHashSaltCache();
  try {
    const provisioned = "provisioned-salt-0123456789";
    const kv = createMapKv({ [KV_HASH_SALT_KEY]: provisioned }, { getDelayMs: 10 });
    const env = { SUB_KV: kv };
    const salts = await Promise.all([resolveHashSalt(env), resolveHashSalt(env), resolveHashSalt(env)]);
    assert.deepEqual(salts, [provisioned, provisioned, provisioned]);
    assert.equal(kv._data.get(KV_HASH_SALT_KEY), provisioned, "KV salt value is untouched");
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: KV failure with no established salt rejects instead of caching a divergent local salt", async () => {
  resetHashSaltCache();
  try {
    const kv = createMapKv({}, { throwAll: true });
    const env = { SUB_KV: kv };
    await assert.rejects(() => resolveHashSalt(env), /hash salt unavailable/);
    // 失败不缓存：再次调用仍拒绝，而不是抱着一把只在本 isolate 成立的盐继续用。
    await assert.rejects(() => resolveHashSalt(env), /hash salt unavailable/);
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 all: /ip-feedback uses the provisioned KV salt even without env salt/token", async () => {
  resetHashSaltCache();
  resetRateLimit();
  try {
    const kv = createMapKv({
      [KV_ADMIN_TOKEN_KEY]: await sha256Hex("kv-admin-token-xyz"),
      [KV_HASH_SALT_KEY]: "provisioned-salt-0123456789",
    });
    const env = { SUB_KV: kv };
    const res = await handleIpFeedbackPost(new Request("https://example.com/api/ip-feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer kv-admin-token-xyz",
        "cf-connecting-ip": "203.0.113.210",
      },
      body: JSON.stringify({ results: [{ address: "1.2.3.4", port: 443, colo: "SIN", rtt: 23 }] }),
    }), env);
    assert.equal(res.status, 200);
    const storedSalt = kv._data.get(KV_HASH_SALT_KEY);
    assert.equal(storedSalt, "provisioned-salt-0123456789", "the provisioned KV salt is used as-is");
    const entries = JSON.parse(kv._data.get("IP_FEEDBACK"));
    assert.equal(entries[0].clientHash, await hashClientIp("203.0.113.210", storedSalt));
    assert.notEqual(entries[0].clientHash, await hashClientIp("203.0.113.210", ""));
  } finally {
    resetHashSaltCache();
  }
});

test("P-10 rework: docs agree SUB_PUBLIC lives in the repo variable, not only the Pages dashboard", async () => {
  const readme = await fs.readFile(new URL("../README.md", import.meta.url), "utf8");
  const setup = await fs.readFile(new URL("../docs/cloudflare-setup.md", import.meta.url), "utf8");
  const checklist = await fs.readFile(new URL("../docs/deploy-checklist.md", import.meta.url), "utf8");
  assert.doesNotMatch(readme, /`SUB_PUBLIC`、`SUB_VERIFIED_DAYS` 这类是 \*\*Pages 环境变量\*\*/);
  for (const doc of [readme, setup, checklist]) assert.match(doc, /vars\.SUB_PUBLIC/);
});
