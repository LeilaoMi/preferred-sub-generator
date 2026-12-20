import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { checkRateLimit, resetRateLimit } from "../src/security/rate-limit.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { KV_ADMIN_TOKEN_KEY } from "../src/security/auth.js";
import { handleSpeedtestFeedbackPost } from "../src/api/speedtest-feedback.js";
import {
  KV_HASH_SALT_KEY,
  insertFeedback,
  pruneSpeedFeedback,
  resetHashSaltCache,
  resolveHashSalt,
} from "../src/api/speedtest-db.js";
import { edgeCacheKey, handleSub } from "../src/api/sub.js";
import { bootstrap, renderWrangler } from "../scripts/cf-bootstrap.js";
import { listFakeKv } from "./helpers/fakes.js";

function fakeRequest(ip) {
  return { headers: { get: () => ip } };
}

function createMapKv(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    _data: data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
    async list(options) { return listFakeKv(data, options); },
  };
}

function setupPost(ip, setupCode, token = "this-is-a-long-test-token") {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ token, setupCode }),
  });
}

function createFakeD1(seedRows = []) {
  const rows = [...seedRows];
  const calls = [];
  let seq = rows.reduce((max, r) => Math.max(max, r.id || 0), 0);
  const db = {
    prepare(sql) {
      const applyCap = () => {
        const match = /LIMIT\s+(\d+)/.exec(sql);
        const cap = match ? Number(match[1]) : 5000;
        if (rows.length > cap) rows.splice(0, rows.length - cap);
      };
      return {
        bind: (...args) => ({
          async run() {
            calls.push({ sql, args });
            if (sql.startsWith("INSERT INTO speed_feedback")) {
              const maxRows = args[6];
              if (Number.isInteger(maxRows) && rows.length >= maxRows) return { success: true, meta: { changes: 0 } };
              rows.push({ id: ++seq, created_at: args[0], colo: args[1], ip_country: args[2], isp: args[3], speed_mbps: args[4], client_hash: args[5] });
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith("DELETE FROM speed_feedback WHERE created_at <")) {
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                if (rows[i].created_at < args[0]) rows.splice(i, 1);
              }
              return { success: true };
            }
            throw new Error(`Unexpected run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          calls.push({ sql, args: [] });
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql.startsWith("DELETE FROM speed_feedback")) {
            if (sql.includes("ORDER BY id ASC LIMIT")) {
              const batch = Number(/LIMIT\s+(\d+)/.exec(sql)[1]);
              rows.splice(0, Math.min(batch, rows.length));
            } else {
              applyCap();
            }
            return { success: true };
          }
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  return { SPEED_DB: db, _rows: rows, _calls: calls };
}

test("P-09/P-11: checkRateLimit supports per-purpose buckets and thresholds without touching the default bucket", () => {
  resetRateLimit();
  for (let i = 0; i < 3; i += 1) {
    assert.equal(checkRateLimit(fakeRequest("198.51.100.1"), { keyPrefix: "speedtest-anon", maxAttempts: 3 }).allowed, true);
  }
  const blocked = checkRateLimit(fakeRequest("198.51.100.1"), { keyPrefix: "speedtest-anon", maxAttempts: 3 });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.status, 429);
  // 同 IP 的默认桶不受影响
  assert.equal(checkRateLimit(fakeRequest("198.51.100.1")).allowed, true);
});

test("P-12: wrong setup codes lock the setup window in KV (cross-isolate), correct code is refused while locked and works after expiry", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const ip = "198.51.100.77";
  for (let i = 0; i < 5; i += 1) {
    const res = await handleAdminSetupPost(setupPost(ip, "wrong-" + i), env);
    // 第 5 次错误写后复查即触发锁定，回 429（此前在第 6 次才回 429）
    assert.equal(res.status, i < 4 ? 403 : 429, `wrong attempt ${i + 1}`);
  }
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  const locked = await handleAdminSetupPost(setupPost(ip, "correct-setup-code-9"), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  // 锁过期后正确设置码可用，并清掉尝试状态
  const state = JSON.parse(kv._data.get("SETUP_ATTEMPTS"));
  state.blockedUntil = Date.now() - 1000;
  state.windowStart = Date.now() - 16 * 60 * 1000;
  kv._data.set("SETUP_ATTEMPTS", JSON.stringify(state));
  for (const key of [...kv._data.keys()]) if (key.startsWith("SETUP_ATTEMPT_LOG/")) kv._data.delete(key);
  const ok = await handleAdminSetupPost(setupPost(ip, "correct-setup-code-9"), env);
  assert.equal(ok.status, 200);
  assert.match(kv._data.get(KV_ADMIN_TOKEN_KEY), /^[0-9a-f]{64}$/);
  assert.equal(kv._data.has("SETUP_ATTEMPTS"), false);
});

test("P-11 all: D1 insert at capacity batch-prunes the oldest 500-row prefix and lands under the cap", async () => {
  const seed = [{ id: 1, created_at: "2025-01-01T00:00:00.000Z", colo: "OLD", ip_country: "", isp: "", speed_mbps: 1, client_hash: "x" }];
  for (let i = 0; i < 5002; i += 1) {
    seed.push({ id: 100 + i, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN", ip_country: "SG", isp: "", speed_mbps: 10, client_hash: "y" });
  }
  const env = createFakeD1(seed);
  const storage = await insertFeedback(env, {
    at: "2026-12-20T00:00:00.000Z", colo: "SIN", ipCountry: "SG", isp: "", speedMbps: 42, clientHash: "z",
  });
  assert.equal(storage, "d1");
  assert.equal(env._rows.some((r) => r.colo === "OLD"), false, "the oldest row is in the pruned prefix");
  assert.ok(env._rows.length <= 5000, "table never exceeds the cap");
  assert.equal(env._rows.length, 4504, "5003 seeded - 500 pruned + 1 inserted");
});

test("P-11: pruneSpeedFeedback (manual helper) deletes rows older than 90 days and caps rows", async () => {
  const seed = [{ id: 1, created_at: "2025-01-01T00:00:00.000Z", colo: "OLD", ip_country: "", isp: "", speed_mbps: 1, client_hash: "x" }];
  for (let i = 0; i < 5002; i += 1) {
    seed.push({ id: 100 + i, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN", ip_country: "SG", isp: "", speed_mbps: 10, client_hash: "y" });
  }
  const env = createFakeD1(seed);
  await pruneSpeedFeedback(env.SPEED_DB, "2026-12-20T00:00:00.000Z");
  assert.equal(env._rows.some((r) => r.colo === "OLD"), false, "rows older than 90 days are deleted");
  assert.equal(env._rows.length, 5000, "manual prune caps total rows at 5000");
  const cutoffCall = env._calls.find((c) => c.sql.startsWith("DELETE FROM speed_feedback WHERE created_at <"));
  assert.equal(cutoffCall.args[0], "2026-09-21T00:00:00.000Z");
  const empty = createFakeD1([]);
  await pruneSpeedFeedback(empty.SPEED_DB, "2026-12-20T00:00:00.000Z");
  assert.equal(empty._rows.length, 0);
});

function speedPost(ip, token) {
  return new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip, ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  });
}

test("P-11: anonymous D1 speedtest writes get the strict 3/min limit, admin writes do not", async () => {
  resetRateLimit();
  const env = { ...createFakeD1([]), SUB_KV: createMapKv(), IP_HASH_SALT: "test-salt-0123456789abcdef" };
  const ip = "203.0.113.44";
  for (let i = 0; i < 3; i += 1) {
    assert.equal((await handleSpeedtestFeedbackPost(speedPost(ip), env)).status, 200);
  }
  assert.equal((await handleSpeedtestFeedbackPost(speedPost(ip), env)).status, 429);
  assert.equal(env._rows.length, 3);

  resetRateLimit();
  const adminEnv = { ...createFakeD1([]), SUB_TOKEN: "admin-token-123" };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await handleSpeedtestFeedbackPost(speedPost("203.0.113.45", "admin-token-123"), adminEnv)).status, 200);
  }
  assert.equal(adminEnv._rows.length, 4);
});

test("P-33 all: resolveHashSalt prefers configured salt; KV path reads the provisioned shared salt and never mints", async () => {
  resetHashSaltCache();
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "configured-salt" }), "configured-salt");
  assert.equal(await resolveHashSalt({ SUB_TOKEN: "token-salt" }), "token-salt");

  resetHashSaltCache();
  const kv = createMapKv();
  // KV 无预置盐：拒绝且不缓存、不回写——运行时绝不自铸盐
  await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
  await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
  assert.equal(kv._data.has(KV_HASH_SALT_KEY), false, "runtime never writes a salt");
  // bootstrap 预置后：读到同一把；本地缓存命中同一把；清缓存后从 KV 读回同一把
  kv._data.set(KV_HASH_SALT_KEY, "provisioned-salt-0123456789");
  assert.equal(await resolveHashSalt({ SUB_KV: kv }), "provisioned-salt-0123456789");
  assert.equal(await resolveHashSalt({ SUB_KV: kv }), "provisioned-salt-0123456789");
  resetHashSaltCache();
  assert.equal(await resolveHashSalt({ SUB_KV: kv }), "provisioned-salt-0123456789");
  resetHashSaltCache();
});

test("P-18: edge cache key includes n/mode/colo/rank/isp so unlike requests never share a cached body", () => {
  const base = "https://example.com/sub?uuid=00000000-0000-4000-8000-000000000000&host=example.com";
  const k1 = edgeCacheKey(new URL(base + "&n=2"), "CT").url;
  const k2 = edgeCacheKey(new URL(base + "&n=2"), "CT").url;
  const kN = edgeCacheKey(new URL(base + "&n=5"), "CT").url;
  const kColo = edgeCacheKey(new URL(base + "&n=2&colo=SIN"), "CT").url;
  const kRank = edgeCacheKey(new URL(base + "&n=2&rank=off"), "CT").url;
  const kMode = edgeCacheKey(new URL(base + "&n=2&mode=sample"), "CT").url;
  const kIsp = edgeCacheKey(new URL(base + "&n=2"), "CU").url;
  assert.equal(k1, k2);
  for (const other of [kN, kColo, kRank, kMode, kIsp]) assert.notEqual(k1, other);
});

function subEnv(extra = {}) {
  const kv = createMapKv({
    BEST_IPS: JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "SIN", name: "seed-node" }]),
  });
  return { SUB_KV: kv, ...extra };
}

const SUB_URL = "https://example.com/sub?type=vless&n=1&uuid=22222222-2222-4222-8222-222222222222&host=a.example.org&sni=a.example.org&path=%2F";

test("P-09: anonymous public /sub is edge-cacheable, token-authenticated /sub stays private", async () => {
  resetRateLimit();
  const pub = await handleSub(new Request(SUB_URL, { headers: { "cf-connecting-ip": "203.0.113.60" } }), subEnv());
  assert.equal(pub.status, 200);
  assert.equal(pub.headers.get("Cache-Control"), "public, max-age=600");
  assert.match(await pub.text(), /22222222-2222-4222-8222-222222222222/);

  const authed = await handleSub(
    new Request(SUB_URL, { headers: { "cf-connecting-ip": "203.0.113.61", Authorization: "Bearer read-token" } }),
    subEnv({ SUB_READ_TOKEN: "read-token" }),
  );
  assert.equal(authed.status, 200);
  assert.equal(authed.headers.get("Cache-Control"), "private, no-store");
});

test("P-10: renderWrangler persists non-secret vars and bootstrap carries SUB_PUBLIC into the rendered config", async () => {
  const withVars = renderWrangler({ project: "p", kvId: "k", d1Id: "d", d1Name: "speed-feedback", vars: { SUB_PUBLIC: "0" } });
  assert.match(withVars, /\[vars\]\nSUB_PUBLIC = "0"/);
  const withoutVars = renderWrangler({ project: "p", kvId: "k", d1Id: "d", d1Name: "speed-feedback" });
  assert.doesNotMatch(withoutVars, /\[vars\]/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "boot-pr2-"));
  const file = path.join(dir, "wrangler.toml");
  await fs.writeFile(file, 'name = "p"\n');
  const fetchImpl = async (url) => {
    const pathOnly = String(url).split("?")[0];
    if (pathOnly.endsWith("/d1/database")) {
      return new Response(JSON.stringify({ success: true, result: [{ name: "speed-feedback", uuid: "d1x" }] }), { status: 200 });
    }
    return new Response(JSON.stringify({ success: false }), { status: 404 });
  };
  const r = await bootstrap({
    env: { CLOUDFLARE_ACCOUNT_ID: "acc", CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_NAMESPACE_ID: "kv1", SUB_PUBLIC: "0" },
    fetchImpl,
    wranglerPath: file,
  });
  assert.equal(r.vars.SUB_PUBLIC, "0");
  assert.match(await fs.readFile(file, "utf8"), /\[vars\]\nSUB_PUBLIC = "0"/);
});
