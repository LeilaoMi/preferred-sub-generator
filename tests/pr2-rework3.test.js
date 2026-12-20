import test from "node:test";
import assert from "node:assert/strict";
import { resetRateLimit } from "../src/security/rate-limit.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../src/security/auth.js";
import { resolveHashSalt } from "../src/api/speedtest-db.js";
import { handleSpeedtestFeedbackPost } from "../src/api/speedtest-feedback.js";
import { handleIpFeedbackPost } from "../src/api/ip-feedback.js";
import { createSetupD1, listFakeKv } from "./helpers/fakes.js";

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

test("P-12 cue1946: contradictory KV state {failures:5, blockedUntil:0} cannot lock D1-gated setup", async () => {
  resetRateLimit();
  const now = Date.now();
  const kv = createMapKv({ SETUP_ATTEMPTS: JSON.stringify({ failures: 5, windowStart: now, blockedUntil: 0 }) });
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 200, "KV state is never read for counting anymore");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
});

test("P-12 cue1946: expired D1 failure rows self-heal — the correct code works after window plus lock", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const old = Date.now() - 31 * 60 * 1000;
  for (let i = 0; i < 5; i += 1) fake._rows.push({ at: old + i * 1000 });
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 200, "rows older than the window do not lock, setup is not permanently deadlocked");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
});

test("P-12 cue1946: semantically impossible KV attempt states are ignored (no KV counting backend left to corrupt)", async () => {
  const cases = [
    { failures: -1, windowStart: 1000, blockedUntil: 0 },
    { failures: 1.5, windowStart: 1000, blockedUntil: 0 },
    { failures: 2, windowStart: -5, blockedUntil: 0 },
    { failures: 2, windowStart: 1000, blockedUntil: -1 },
  ];
  for (const seed of cases) {
    resetRateLimit();
    const kv = createMapKv({ SETUP_ATTEMPTS: JSON.stringify(seed) });
    const fake = createSetupD1();
    const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
    const res = await handleAdminSetupPost(setupPost(CODE), env);
    assert.equal(res.status, 200, `seed ${JSON.stringify(seed)} must not affect D1-gated setup`);
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
  }
});

test("P-12 cue1946: cross-isolate sequential wrong codes lock at five in D1 even when KV list lags (stale snapshot)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?rework3=seq-a2");
  const isoB = await import("../src/api/admin-setup.js?rework3=seq-b2");
  const kv = createMapKv({}, { staleList: true });
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env);
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [403, 403, 403, 403, 429, 429], "D1 rows lock at five regardless of KV visibility");
  const locked = await isoA.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-12 cue1946: concurrent cross-isolate wrong codes engage the D1 lock mid-batch, exactly five rows land", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?rework3=conc-a2");
  const isoB = await import("../src/api/admin-setup.js?rework3=conc-b2");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env)),
  );
  const statuses = results.map((r) => r.status);
  assert.ok(statuses.includes(429), `lock must engage during the batch, got ${statuses.join(",")}`);
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 5, "the conditional gate admits exactly five failure rows, never a sixth");
  const locked = await isoB.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-33 cue1946: missing env salt rejects resolution instead of minting a divergent local salt or reading KV", async () => {
  await assert.rejects(() => resolveHashSalt({}), /hash salt unavailable/);
  await assert.rejects(() => resolveHashSalt({ SPEED_DB: {} }), /hash salt unavailable/);
  const kv = createMapKv({ SPEEDTEST_CLIENT_HASH_SALT: "seeded-salt-0123456789" });
  await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
  await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
  assert.equal(kv._data.get("SPEEDTEST_CLIENT_HASH_SALT"), "seeded-salt-0123456789", "runtime never mints, writes or trusts a KV salt");
});

test("P-33 cue1946: env salt changes take effect on the very next resolution (no isolate cache to go stale across PoPs)", async () => {
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "salt-one-0123456789x" }), "salt-one-0123456789x");
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "salt-two-0123456789x" }), "salt-two-0123456789x");
});

test("P-33 cue1946: KV read failure serves nothing — with env salt resolution succeeds without KV, without it still rejects", async () => {
  const kv = {
    async get() { throw new Error("kv get boom"); },
    async put() {},
    async delete() {},
  };
  assert.equal(await resolveHashSalt({ SUB_KV: kv, IP_HASH_SALT: "env-salt-0123456789x" }), "env-salt-0123456789x");
  await assert.rejects(() => resolveHashSalt({ SUB_KV: kv }), /hash salt unavailable/);
});

test("P-33 cue1946: speedtest handler returns 503 and stores nothing when no env salt is configured (seeded KV salt is ignored)", async () => {
  resetRateLimit();
  let prepareCalls = 0;
  const kv = {
    async get(key) {
      if (key === "SPEEDTEST_CLIENT_HASH_SALT") return "seeded-salt-0123456789";
      return null;
    },
    async put() {},
  };
  const env = {
    SUB_KV: kv,
    SPEED_DB: { prepare() { prepareCalls += 1; throw new Error("db should not be touched"); } },
  };
  const res = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.200" },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  }), env);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).ok, false);
  assert.equal(prepareCalls, 0, "nothing is stored without the deployment env salt");
});

test("P-33 cue1946: ip-feedback handler returns 503 and stores nothing when no env salt is configured (seeded KV salt is ignored)", async () => {
  resetRateLimit();
  const tokenHash = await sha256Hex("kv-admin-token-xyz");
  const data = new Map([[KV_ADMIN_TOKEN_KEY, tokenHash], ["SPEEDTEST_CLIENT_HASH_SALT", "seeded-salt-0123456789"]]);
  const kv = {
    async get(key) { return data.get(key) ?? null; },
    async put(key, value) { data.set(key, value); },
    async delete(key) { data.delete(key); },
  };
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
  assert.equal(data.has("IP_FEEDBACK"), false, "no entry is stored without the deployment env salt");
});
