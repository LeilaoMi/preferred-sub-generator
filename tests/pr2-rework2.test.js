import test from "node:test";
import assert from "node:assert/strict";
import { resetRateLimit } from "../src/security/rate-limit.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { KV_ADMIN_TOKEN_KEY } from "../src/security/auth.js";
import { insertFeedback, resetHashSaltCache, resolveHashSalt } from "../src/api/speedtest-db.js";
import { handleSub } from "../src/api/sub.js";
import { publicCacheKey } from "../src/utils/response.js";

function createMapKv(seed = {}) {
  const data = new Map(Object.entries(seed));
  return {
    _data: data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
    async list({ prefix = "", limit = 1000, cursor } = {}) {
      const names = [...data.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const slice = names.slice(start, start + limit);
      const next = start + slice.length;
      return { keys: slice.map((name) => ({ name })), list_complete: next >= names.length, cursor: String(next) };
    },
  };
}

function setupPost(ip, setupCode, token = "this-is-a-long-test-token") {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ token, setupCode }),
  });
}

// 语句级原子 D1 mock：每条语句执行瞬间原子生效（与真实 D1/SQLite 单语句原子性一致），
// 语句之间可任意交错——守卫 INSERT 的 COUNT 检查在执行瞬间求值。
function createAtomicGuardD1(seedRows) {
  const rows = [...seedRows];
  let seq = rows.reduce((max, r) => Math.max(max, r.id || 0), 0);
  let maxObserved = rows.length;
  const observe = () => { maxObserved = Math.max(maxObserved, rows.length); };
  const db = {
    prepare(sql) {
      return {
        bind: (...args) => ({
          async run() {
            if (sql.startsWith("INSERT INTO speed_feedback")) {
              const maxRows = args[6];
              if (Number.isInteger(maxRows) && rows.length >= maxRows) return { success: true, meta: { changes: 0 } };
              rows.push({ id: ++seq, created_at: args[0], colo: args[1], ip_country: args[2], isp: args[3], speed_mbps: args[4], client_hash: args[5] });
              observe();
              return { success: true, meta: { changes: 1 } };
            }
            if (sql.startsWith("DELETE FROM speed_feedback WHERE created_at <")) {
              for (let i = rows.length - 1; i >= 0; i -= 1) {
                if (rows[i].created_at < args[0]) rows.splice(i, 1);
              }
              observe();
              return { success: true, meta: { changes: 1 } };
            }
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql.startsWith("DELETE FROM speed_feedback")) {
            const match = /LIMIT\s+(\d+)/.exec(sql);
            const cap = match ? Number(match[1]) : 5000;
            if (rows.length > cap) rows.splice(0, rows.length - cap);
            observe();
            return { success: true, meta: { changes: 1 } };
          }
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  return { SPEED_DB: db, _rows: rows, _maxObserved: () => maxObserved };
}

function seedRows(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN", ip_country: "SG", isp: "", speed_mbps: 10, client_hash: "y",
  }));
}

test("P-11 rework2: concurrent inserts at capacity never exceed 5000 rows (guarded single statement)", async () => {
  const env = createAtomicGuardD1(seedRows(5000));
  const entry = (colo) => ({ at: "2026-12-20T00:00:00.000Z", colo, ipCountry: "SG", isp: "", speedMbps: 5, clientHash: "z" });
  const results = await Promise.all(Array.from({ length: 10 }, (_, i) => insertFeedback(env, entry(`C${i}`))));
  assert.deepEqual(results, Array(10).fill("d1"));
  assert.equal(env._rows.length, 5000, "table stays at the 5000-row cap under concurrency");
  assert.ok(env._maxObserved() <= 5000, `row count never exceeded the cap (observed max ${env._maxObserved()})`);
});

test("P-11 rework2: sequential insert at capacity prunes oldest and lands exactly at the cap", async () => {
  const env = createAtomicGuardD1(seedRows(5000));
  const storage = await insertFeedback(env, { at: "2026-12-20T00:00:00.000Z", colo: "NEW", ipCountry: "SG", isp: "", speedMbps: 5, clientHash: "z" });
  assert.equal(storage, "d1");
  assert.equal(env._rows.length, 5000);
  assert.equal(env._rows.some((r) => r.colo === "NEW"), true);
});

test("P-12 rework2: malformed SETUP_ATTEMPTS states fail closed instead of resetting the lock", async () => {
  const cases = [
    "",
    "{}",
    "null",
    "[]",
    JSON.stringify({ failures: 5 }),
    JSON.stringify({ failures: "5", windowStart: 0, blockedUntil: 0 }),
    JSON.stringify({ failures: 1, windowStart: "x", blockedUntil: 0 }),
    JSON.stringify({ failures: 1, windowStart: 0 }),
  ];
  let n = 0;
  for (const seed of cases) {
    resetRateLimit();
    n += 1;
    const kv = createMapKv({ SETUP_ATTEMPTS: seed });
    const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
    const res = await handleAdminSetupPost(setupPost(`198.51.101.${n}`, "correct-setup-code-9"), env);
    assert.equal(res.status, 503, `seed ${JSON.stringify(seed)} must fail closed`);
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, `seed ${JSON.stringify(seed)} must not write a token`);
  }
});

test("P-12 rework2: attempt log locks even when the single-key counter was overwritten down", async () => {
  resetRateLimit();
  const now = Date.now();
  const seed = { SETUP_ATTEMPTS: JSON.stringify({ failures: 1, windowStart: now, blockedUntil: 0 }) };
  for (let i = 0; i < 5; i += 1) {
    seed[`SETUP_ATTEMPT_LOG/${now - i * 1000}-seed-${i}`] = JSON.stringify({ at: now - i * 1000 });
  }
  const kv = createMapKv(seed);
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const res = await handleAdminSetupPost(setupPost("198.51.101.50", "correct-setup-code-9"), env);
  assert.equal(res.status, 429, "log-derived lock refuses even the correct code");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  const wrong = await handleAdminSetupPost(setupPost("198.51.101.51", "wrong-whatever"), env);
  assert.equal(wrong.status, 429, "already locked: wrong code is refused without recording");
  const logKeys = [...kv._data.keys()].filter((k) => k.startsWith("SETUP_ATTEMPT_LOG/"));
  assert.equal(logKeys.length, 5, "locked requests do not append new attempts");
});

test("P-12 rework2: failures append attempt-log keys and a successful setup clears them", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const ip = "198.51.101.60";
  assert.equal((await handleAdminSetupPost(setupPost(ip, "wrong-1"), env)).status, 403);
  assert.equal((await handleAdminSetupPost(setupPost(ip, "wrong-2"), env)).status, 403);
  const logKeys = () => [...kv._data.keys()].filter((k) => k.startsWith("SETUP_ATTEMPT_LOG/"));
  assert.equal(logKeys().length, 2, "each failure appends one immutable attempt log key");
  const ok = await handleAdminSetupPost(setupPost(ip, "correct-setup-code-9"), env);
  assert.equal(ok.status, 200);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
  assert.equal(logKeys().length, 0, "successful setup clears the attempt log");
});

test("P-12 rework2: attempt logs older than the window do not lock", async () => {
  resetRateLimit();
  const now = Date.now();
  const seed = {};
  for (let i = 0; i < 5; i += 1) {
    const at = now - 16 * 60 * 1000 - i * 1000;
    seed[`SETUP_ATTEMPT_LOG/${at}-old-${i}`] = JSON.stringify({ at });
  }
  const kv = createMapKv(seed);
  const env = { SUB_KV: kv, SETUP_CODE: "correct-setup-code-9" };
  const res = await handleAdminSetupPost(setupPost("198.51.101.70", "correct-setup-code-9"), env);
  assert.equal(res.status, 200);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
});

test("P-09 rework2: cache key preserves duplicate-parameter order but normalizes distinct names", () => {
  const key = (url) => publicCacheKey(new Request(url)).url;
  assert.notEqual(key("https://example.com/sub?n=1&n=2"), key("https://example.com/sub?n=2&n=1"), "duplicate order changes semantics (get returns first)");
  assert.equal(key("https://example.com/sub?n=1&n=2"), key("https://example.com/sub?n=1&n=2"));
  assert.equal(key("https://example.com/sub?a=1&b=2"), key("https://example.com/sub?b=2&a=1"), "distinct names still normalize");
  assert.equal(key("https://example.com/sub?n=1&n=2&t=aaa"), key("https://example.com/sub?n=1&n=2&token=bbb"), "credentials still stripped");
});

function installFakeCaches() {
  const store = new Map();
  const original = globalThis.caches;
  globalThis.caches = {
    default: {
      async match(key) {
        const hit = store.get(key.url);
        return hit ? hit.clone() : null;
      },
      async put(key, response) { store.set(key.url, response.clone()); },
    },
  };
  return {
    store,
    restore() {
      if (original === undefined) delete globalThis.caches;
      else globalThis.caches = original;
    },
  };
}

test("P-09 rework2: /sub?n=1&n=2 and ?n=2&n=1 get different bodies, never a shared cached body", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const kv = createMapKv({
      BEST_IPS: JSON.stringify([
        { address: "1.1.1.1", port: 443, colo: "SIN", name: "node-one" },
        { address: "1.1.1.2", port: 443, colo: "SIN", name: "node-two" },
      ]),
    });
    const env = { SUB_KV: kv };
    const base = "https://example.com/sub?uuid=22222222-2222-4222-8222-222222222222&host=a.example.org&sni=a.example.org&path=%2F";
    const headers = { "cf-connecting-ip": "203.0.113.90", "user-agent": "Clash/1.9" };
    const first = await handleSub(new Request(`${base}&n=1&n=2`, { headers }), env);
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    const second = await handleSub(new Request(`${base}&n=2&n=1`, { headers }), env);
    assert.equal(second.status, 200);
    const secondBody = await second.text();
    assert.notEqual(secondBody, firstBody, "reversed duplicate params must not hit the first cached body");
    assert.equal(fake.store.size, 2, "each duplicate ordering caches under its own key");
  } finally {
    fake.restore();
  }
});

test("P-33 rework2: env-configured salt is identical across independent isolate resolutions", async () => {
  resetHashSaltCache();
  try {
    const env = { SUB_TOKEN: "env-token-for-salt" };
    const first = await resolveHashSalt(env);
    resetHashSaltCache();
    const second = await resolveHashSalt({ SUB_TOKEN: "env-token-for-salt" });
    assert.equal(first, "env-token-for-salt");
    assert.equal(second, first);
    const preferred = await resolveHashSalt({ SUB_TOKEN: "env-token-for-salt", IP_HASH_SALT: "configured-salt-value" });
    assert.equal(preferred, "configured-salt-value");
  } finally {
    resetHashSaltCache();
  }
});
