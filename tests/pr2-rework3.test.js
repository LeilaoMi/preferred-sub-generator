import test from "node:test";
import assert from "node:assert/strict";
import { resetRateLimit } from "../src/security/rate-limit.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../src/security/auth.js";
import {
  HASH_SALT_CACHE_TTL_MS,
  KV_HASH_SALT_KEY,
  resetHashSaltCache,
  resolveHashSalt,
} from "../src/api/speedtest-db.js";
import { handleSpeedtestFeedbackPost } from "../src/api/speedtest-feedback.js";
import { handleIpFeedbackPost } from "../src/api/ip-feedback.js";
import { listFakeKv } from "./helpers/fakes.js";

function createMapKv(seed = {}, { staleList = false } = {}) {
  const data = new Map(Object.entries(seed));
  return {
    _data: data,
    async get(key) { return data.has(key) ? data.get(key) : null; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
    async list(options) {
      if (staleList) return { keys: [], list_complete: true };
      return listFakeKv(data, options);
    },
  };
}

let ipSeq = 0;
function uniqueIp() {
  ipSeq += 1;
  return `198.51.150.${ipSeq}`;
}

function setupPost(code, ip) {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip || uniqueIp() },
    body: JSON.stringify({ token: "this-is-a-long-test-token", setupCode: code }),
  });
}

const CODE = "correct-setup-code-9";

test("P-12 rework3: contradictory state {failures:5, blockedUntil:0} locks instead of admitting the correct code", async () => {
  resetRateLimit();
  const now = Date.now();
  const kv = createMapKv({ SETUP_ATTEMPTS: JSON.stringify({ failures: 5, windowStart: now, blockedUntil: 0 }) });
  const env = { SUB_KV: kv, SETUP_CODE: CODE };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 429, "failures at the cap must lock even when blockedUntil was never written");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "no token is written while the reconstructed lock is active");
  const wrong = await handleAdminSetupPost(setupPost("wrong-code"), env);
  assert.equal(wrong.status, 429);
});

test("P-12 rework3: expired contradictory state self-heals after window plus lock", async () => {
  resetRateLimit();
  const windowStart = Date.now() - 31 * 60 * 1000;
  const kv = createMapKv({ SETUP_ATTEMPTS: JSON.stringify({ failures: 5, windowStart, blockedUntil: 0 }) });
  const env = { SUB_KV: kv, SETUP_CODE: CODE };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 200, "reconstructed lock expires with window+lock, setup is not permanently deadlocked");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
});

test("P-12 rework3: semantically impossible attempt states fail closed", async () => {
  const cases = [
    { failures: -1, windowStart: 1000, blockedUntil: 0 },
    { failures: 1.5, windowStart: 1000, blockedUntil: 0 },
    { failures: 2, windowStart: -5, blockedUntil: 0 },
    { failures: 2, windowStart: 1000, blockedUntil: -1 },
  ];
  for (const seed of cases) {
    resetRateLimit();
    const kv = createMapKv({ SETUP_ATTEMPTS: JSON.stringify(seed) });
    const env = { SUB_KV: kv, SETUP_CODE: CODE };
    const res = await handleAdminSetupPost(setupPost(CODE), env);
    assert.equal(res.status, 503, `seed ${JSON.stringify(seed)} must fail closed`);
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  }
});

test("P-12 rework3: cross-isolate sequential wrong codes lock at five even when KV list lags (stale snapshot)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?rework3=seq-a");
  const isoB = await import("../src/api/admin-setup.js?rework3=seq-b");
  const kv = createMapKv({}, { staleList: true });
  const env = { SUB_KV: kv, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const statuses = [];
  for (let i = 0; i  < 6; i += 1) {
    const res = await mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env);
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [403, 403, 403, 403, 429, 429], "counter signal locks at five without any visible log list");
  const locked = await isoA.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-12 rework3: concurrent cross-isolate wrong codes engage the lock mid-batch and consolidate it", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?rework3=conc-a");
  const isoB = await import("../src/api/admin-setup.js?rework3=conc-b");
  const kv = createMapKv();
  const env = { SUB_KV: kv, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env)),
  );
  const statuses = results.map((r) => r.status);
  assert.ok(statuses.includes(429), `lock must engage during the batch, got ${statuses.join(",")}`);
  const logKeys = [...kv._data.keys()].filter((k) => k.startsWith("SETUP_ATTEMPT_LOG/"));
  assert.equal(logKeys.length, 6, "every concurrent failure still appends its log");
  const state = JSON.parse(kv._data.get("SETUP_ATTEMPTS"));
  assert.ok(state.failures >= 5, `post-write recheck consolidates failures to at least the threshold, got ${state.failures}`);
  assert.ok(state.blockedUntil > Date.now(), "consolidated lock is visible on the single key");
  const locked = await isoB.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-33 rework3: missing KV binding rejects salt resolution instead of minting a divergent local salt", async () => {
  resetHashSaltCache();
  try {
    await assert.rejects(() => resolveHashSalt({}), /hash salt unavailable/);
    await assert.rejects(() => resolveHashSalt({ SPEED_DB: {} }), /hash salt unavailable/);
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: KV put failure rejects and caches nothing, later success generates normally", async () => {
  resetHashSaltCache();
  const flags = { putThrows: true };
  const data = new Map();
  const kv = {
    async get(key) { return data.get(key) ?? null; },
    async put(key, value) {
      if (flags.putThrows) throw new Error("kv put boom");
      data.set(key, value);
    },
  };
  try {
    await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
    await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
    assert.equal(data.has(KV_HASH_SALT_KEY), false);
    flags.putThrows = false;
    const generated = await resolveHashSalt({ SUB_KV: kv });
    assert.ok(generated.length >= 16);
    assert.equal(data.get(KV_HASH_SALT_KEY), generated);
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: cached salt revalidates from KV after the TTL and converges to the stored salt", async () => {
  resetHashSaltCache();
  const kv = createMapKv({ [KV_HASH_SALT_KEY]: "salt-one-1234567890" });
  const env = { SUB_KV: kv };
  const t0 = 1_700_000_000_000;
  try {
    assert.equal(await resolveHashSalt(env, t0), "salt-one-1234567890");
    kv._data.set(KV_HASH_SALT_KEY, "salt-two-1234567890");
    assert.equal(await resolveHashSalt(env, t0 + 1000), "salt-one-1234567890", "within TTL the cached salt is served");
    assert.equal(
      await resolveHashSalt(env, t0 + HASH_SALT_CACHE_TTL_MS + 1),
      "salt-two-1234567890",
      "after TTL the isolate re-reads KV and adopts the stored salt",
    );
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: revalidation read failure serves the cached salt instead of rejecting", async () => {
  resetHashSaltCache();
  const flags = { getThrows: false };
  const data = new Map([[KV_HASH_SALT_KEY, "salt-one-1234567890"]]);
  const kv = {
    async get(key) {
      if (flags.getThrows) throw new Error("kv get boom");
      return data.get(key) ?? null;
    },
    async put(key, value) { data.set(key, value); },
  };
  const t0 = 1_700_000_000_000;
  try {
    assert.equal(await resolveHashSalt({ SUB_KV: kv }, t0), "salt-one-1234567890");
    flags.getThrows = true;
    assert.equal(await resolveHashSalt({ SUB_KV: kv }, t0 + HASH_SALT_CACHE_TTL_MS + 1), "salt-one-1234567890");
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: speedtest handler returns 503 and stores nothing when no shared salt can be established", async () => {
  resetHashSaltCache();
  resetRateLimit();
  let prepareCalls = 0;
  const kv = {
    async get(key) {
      if (key === KV_HASH_SALT_KEY) throw new Error("kv salt read boom");
      return null;
    },
    async put() {},
  };
  const env = {
    SUB_KV: kv,
    SPEED_DB: { prepare() { prepareCalls += 1; throw new Error("db should not be touched"); } },
  };
  try {
    const res = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
      method: "POST",
      headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.200" },
      body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
    }), env);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).ok, false);
    assert.equal(prepareCalls, 0, "nothing is stored under a divergent salt");
  } finally {
    resetHashSaltCache();
  }
});

test("P-33 rework3: ip-feedback handler returns 503 and stores nothing when no shared salt can be established", async () => {
  resetHashSaltCache();
  resetRateLimit();
  const tokenHash = await sha256Hex("kv-admin-token-xyz");
  const data = new Map([[KV_ADMIN_TOKEN_KEY, tokenHash]]);
  const kv = {
    async get(key) {
      if (key === KV_HASH_SALT_KEY) throw new Error("kv salt read boom");
      return data.get(key) ?? null;
    },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
  };
  try {
    const res = await handleIpFeedbackPost(new Request("https://example.com/api/ip-feedback", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer kv-admin-token-xyz",
        "cf-connecting-ip": "203.0.113.210",
      },
      body: JSON.stringify({ results: [{ address: "1.2.3.4", port: 443, colo: "SIN", rtt: 23 }] }),
    }), { SUB_KV: kv });
    assert.equal(res.status, 503);
    assert.equal(data.has("IP_FEEDBACK"), false, "no entry is stored under a divergent salt");
  } finally {
    resetHashSaltCache();
  }
});
