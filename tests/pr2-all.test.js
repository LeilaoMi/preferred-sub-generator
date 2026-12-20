import test from "node:test";
import assert from "node:assert/strict";
import { resetRateLimit } from "../src/security/rate-limit.js";
import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../src/security/auth.js";
import { handleSpeedtestFeedbackPost } from "../src/api/speedtest-feedback.js";
import { handleIpFeedbackPost } from "../src/api/ip-feedback.js";
import { handleAdminSetupPost } from "../src/api/admin-setup.js";
import { insertFeedback, resolveHashSalt } from "../src/api/speedtest-db.js";
import { handleSub } from "../src/api/sub.js";
import { handleVersions } from "../src/api/versions.js";
import { PUBLIC_CACHE_PARAMS, SUB_CACHE_PARAMS, publicCacheKey } from "../src/utils/response.js";
import { createSetupD1, installFakeCaches, createMapKv, createUniqueIp, breakMarkerInserts, breakIssuedMarkerRevert, breakClaimStateReads, breakConditionalClear, breakValuesInserts, breakKvDelete, breakKvPut, countKvPuts } from "./helpers/fakes.js";

// PR2 all 单回归（Issue #7）：P-12 D1 原子计数、P-33 盐只读不铸、P-09 缓存键白名单、
// P-11 插入守卫额度账、Pickle M40-05。全部用假 KV / 假 D1，不碰生产接口。



const uniqueIp = createUniqueIp("198.51.170");

function setupPost(code, ip) {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip || uniqueIp() },
    body: JSON.stringify({ token: "this-is-a-long-test-token", setupCode: code }),
  });
}

const CODE = "correct-setup-code-9";

// Cue 2109/2127 已发行标记编码：行 at < -ISSUED_BASE 即已发行标记，内嵌数值为本请求 claim 时刻。
const ISSUED_BASE = 4000000000000;
const issuedCount = (fake) => fake._rows.filter((r) => r.at < -ISSUED_BASE).length;
function manualDeleteIssuedMarkers(fake) {
  // 显式人工恢复的等效模拟：部署者在 D1 控制台核对后精确删掉唯一已发行标记行。
  // 这是运维动作，不是 handler 的自动分支——自动路径没有任何删标记分支（Cue 2211）。
  for (let i = fake._rows.length - 1; i >= 0; i -= 1) {
    if (fake._rows[i].at < -ISSUED_BASE) fake._rows.splice(i, 1);
  }
}
function expireIssuedMarkers(fake) {
  // marginal ageing: issued 61 minutes ago, just past the old 60-minute grace.
  // (Ageing to epoch would survive any grace-stretching mutant and could not kill it.)
  // Cue 2211 后年龄不再解锁：这里只用于证明超龄单次 KV miss 仍被挡、标记不删不换。
  const issuedAt = Date.now() - 61 * 60 * 1000;
  for (const row of fake._rows) if (row.at < -ISSUED_BASE) row.at = -(ISSUED_BASE + issuedAt);
}
function expireClaimRows(fake) {
  // Cue geometry: paused past the 15-minute claim TTL but inside the 30-minute prune
  // window, so the claim row still exists (ageing to -1/epoch would be pruned away
  // before the paused request resumes and the TTL gate could never be exercised).
  const claimAt = Date.now() - 16 * 60 * 1000;
  for (const row of fake._rows) if (row.at < 0 && row.at > -ISSUED_BASE) row.at = -claimAt;
}

test("P-12 all: D1-mode wrong codes lock atomically across isolates (four 403 max, then 429)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-seq-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-seq-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const statuses = [];
  for (let i = 0; i < 6; i += 1) {
    const res = await mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env);
    statuses.push(res.status);
  }
  assert.deepEqual(statuses, [403, 403, 403, 403, 429, 429], "the 5th wrong code locks immediately, cross-isolate");
  assert.equal(fake._rows.length, 5, "one appended row per pre-lock failure, none lost to overwrite");
  const locked = await isoA.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429, "correct code is refused while D1 lock holds");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-12 all: concurrent cross-isolate wrong codes never exceed the threshold before locking", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-conc-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-conc-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const mods = [isoA, isoB];
  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => mods[i % 2].handleAdminSetupPost(setupPost("wrong-code"), env)),
  );
  const statuses = results.map((r) => r.status);
  assert.ok(statuses.filter((s) => s === 403).length <= 4, `at most four 403 before the lock, got ${statuses.join(",")}`);
  assert.ok(statuses.includes(429), `lock engages within the batch, got ${statuses.join(",")}`);
  assert.ok(fake._rows.length >= 5, "appended rows are never lost");
  const locked = await isoB.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(locked.status, 429);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});

test("P-12 all: broken D1 fails closed with 503 (no silent KV fallback, no token)", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1({ throwOnRead: true });
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 503);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
});


test("P-12 all: D1 success path writes the token, then clears failure rows", async () => {
  resetRateLimit();
  const iso = await import("../src/api/admin-setup.js?all=d1-ok");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  assert.equal((await iso.handleAdminSetupPost(setupPost("wrong-1"), env)).status, 403);
  assert.equal((await iso.handleAdminSetupPost(setupPost("wrong-2"), env)).status, 403);
  assert.equal(fake._rows.length, 2);
  const ok = await iso.handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(ok.status, 200);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 0, "failure rows cleared on success");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim row converted, not left in flight");
  assert.equal(issuedCount(fake), 1, "one permanent issued marker remains (Cue 2030)");
});

test("M40-05: speedtest handler returns 503 when the D1 INSERT throws after salt resolution (no fake d1 success)", async () => {
  resetRateLimit();
  let insertAttempts = 0;
  const db = {
    prepare(sql) {
      return {
        bind: () => ({
          async run() {
            if (sql.startsWith("INSERT INTO speed_feedback")) {
              insertAttempts += 1;
              throw new Error("d1 insert boom");
            }
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  // IP_HASH_SALT 在场保证盐解析先过、请求真正走到 insertFeedback 的 catch（Pickle M40-05 原假绿点：
  // 此前用例 env 缺盐缺 KV，在盐解析处就 503、从未触达插入失败分支）。
  const env = { SPEED_DB: db, IP_HASH_SALT: "test-salt-0123456789abcdef" };
  const res = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.240" },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  }), env);
  assert.equal(res.status, 503);
  const parsed = await res.json();
  assert.equal(parsed.ok, false);
  assert.notEqual(parsed.storage, "d1", "a failed insert must never claim storage=d1");
  assert.equal(insertAttempts, 1, "the insert was actually attempted exactly once");
});

test("M40-05 prune: speedtest handler returns 503 when the capacity prune DELETE throws (handler-level)", async () => {
  resetRateLimit();
  let pruneAttempts = 0;
  const db = {
    prepare(sql) {
      return {
        bind: () => ({
          async run() {
            // 表已满：守卫插入 0 行，触发批量修剪路径
            if (sql.startsWith("INSERT INTO speed_feedback")) return { success: true, meta: { changes: 0 } };
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql.includes("ORDER BY id ASC LIMIT")) {
            pruneAttempts += 1;
            throw new Error("d1 prune boom");
          }
          throw new Error(`Unexpected unbound run: ${sql}`);
        },
      };
    },
  };
  const env = { SPEED_DB: db, IP_HASH_SALT: "test-salt-0123456789abcdef" };
  const res = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": "203.0.113.241" },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  }), env);
  assert.equal(res.status, 503, "prune failure must surface as 503, not a fake d1 success");
  const parsed = await res.json();
  assert.equal(parsed.ok, false);
  assert.notEqual(parsed.storage, "d1", "a failed prune must never claim storage=d1");
  assert.equal(pruneAttempts, 1, "the prune was actually attempted exactly once");
});

test("P-09 all: public cache key whitelists handler-read params; junk params cannot mint new cache entries", () => {
  const key = (url) => publicCacheKey(new Request(url)).url;
  assert.equal(key("https://example.com/sub?n=2&junk=aaa"), key("https://example.com/sub?n=2&junk=bbb"));
  assert.equal(key("https://example.com/sub?n=2&junk=aaa"), key("https://example.com/sub?n=2"));
  assert.notEqual(key("https://example.com/sub?n=2"), key("https://example.com/sub?n=3"), "whitelisted params still separate keys");
  assert.notEqual(
    key("https://example.com/best?version=20260603T000000Z"),
    key("https://example.com/best"),
    "version is whitelisted because /best reads it",
  );
  assert.equal(key("https://example.com/sub?n=2&t=secret-a"), key("https://example.com/sub?n=2&token=secret-b"));
  assert.ok(PUBLIC_CACHE_PARAMS.includes("version"));
  assert.ok(!PUBLIC_CACHE_PARAMS.includes("junk"));
});

test("P-09 all: junk-param variants of /sub hit the same edge cache entry", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const kv = createMapKv({
      BEST_IPS: JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "SIN", name: "seed-node" }]),
    });
    const env = { SUB_KV: kv };
    const req = (junk) => new Request(`https://example.com/sub?n=1&junk=${junk}&uuid=22222222-2222-4222-8222-222222222222&host=a.example.org&sni=a.example.org&path=%2F`, {
      headers: { "cf-connecting-ip": "203.0.113.241", "user-agent": "curl/8.0" },
    });
    const first = await handleSub(req("aaa"), env);
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    assert.equal(fake.store.size, 1);
    kv._data.set("BEST_IPS", JSON.stringify([]));
    const second = await handleSub(req("bbb"), env);
    assert.equal(second.status, 200, "a different junk value must still hit the cache");
    assert.equal(await second.text(), firstBody);
    assert.equal(fake.store.size, 1, "no extra cache entry was minted");
  } finally {
    fake.restore();
  }
});

test("P-33 cue1946: forked KV salts are ignored — only the deployment env salt resolves, identically across isolates", async () => {
  const isoA = await import("../src/api/speedtest-db.js?all=salt-a2");
  const isoB = await import("../src/api/speedtest-db.js?all=salt-b2");
  const kvA = createMapKv({ SPEEDTEST_CLIENT_HASH_SALT: "fork-salt-a-0123456789" });
  const kvB = createMapKv({ SPEEDTEST_CLIENT_HASH_SALT: "fork-salt-b-0123456789" });
  // 无环境盐时：两个 isolate 各自 KV 里就算种子一把可用盐也拒绝——KV 盐根本不再被运行时读取，
  // 两 PoP 读到不同陈旧值也影响不到落库哈希（这正是「新 head 前」实现闭不上的分叉面）。
  await assert.rejects(() => isoA.resolveHashSalt({ SUB_KV: kvA }), /hash salt unavailable/);
  await assert.rejects(() => isoB.resolveHashSalt({ SUB_KV: kvB }), /hash salt unavailable/);
  assert.equal(kvA.puts, 0);
  assert.equal(kvB.puts, 0, "runtime never writes a salt");
  // 同一部署环境盐在两个 isolate 解析一致，与各自 KV 的分叉值无关
  const envSalt = { IP_HASH_SALT: "deployment-salt-0123456789" };
  assert.equal(await isoA.resolveHashSalt({ ...envSalt, SUB_KV: kvA }), "deployment-salt-0123456789");
  assert.equal(await isoB.resolveHashSalt({ ...envSalt, SUB_KV: kvB }), "deployment-salt-0123456789");
  // resolveHashSalt 仍可经同一模块直接调（handler 路径同此）
  assert.equal(await resolveHashSalt({ SUB_TOKEN: "token-salt-0123456789" }), "token-salt-0123456789");
});

test("P-33 cue2008: blank/short IP_HASH_SALT never overrides a usable SUB_TOKEN; only trimmed >=16-char values resolve", async () => {
  const tokenSalt = "token-salt-0123456789";
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "x", SUB_TOKEN: tokenSalt }), tokenSalt, "a 1-char salt must not override the valid token salt");
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "   ", SUB_TOKEN: tokenSalt }), tokenSalt, "a blank salt must not override the valid token salt");
  assert.equal(await resolveHashSalt({ IP_HASH_SALT: "  deployment-salt-0123456789  " }), "deployment-salt-0123456789", "the trimmed value is the salt");
  await assert.rejects(() => resolveHashSalt({ IP_HASH_SALT: "short", SUB_TOKEN: "also-short" }), /hash salt unavailable/);
  await assert.rejects(() => resolveHashSalt({ IP_HASH_SALT: "   ", SUB_TOKEN: "   " }), /hash salt unavailable/);
});

test("P-33 cue2008: same client IP stores identical hash through speedtest and ip-feedback handlers", async () => {
  resetRateLimit();
  const salt = "shared-handler-salt-0123456789";
  const ip = "203.0.113.222";
  const speedEnv = { ...createEstimateD1([]), IP_HASH_SALT: salt };
  const speedRes = await handleSpeedtestFeedbackPost(new Request("https://example.com/api/speedtest-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({ speedMbps: 10, colo: "SIN" }),
  }), speedEnv);
  assert.equal(speedRes.status, 200);
  const speedHash = speedEnv._rows.at(-1)?.client_hash;
  assert.ok(speedHash, "speedtest handler stored a client hash");
  const ipKv = createMapKv();
  const ipToken = "ip-feedback-token-0123456789";
  const ipRes = await handleIpFeedbackPost(new Request("https://example.com/api/ip-feedback", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": ip, Authorization: `Bearer ${ipToken}` },
    body: JSON.stringify({ results: [{ address: "1.2.3.4", port: 443, colo: "SIN", rtt: 23 }] }),
  }), { SUB_KV: ipKv, SUB_TOKEN: ipToken, IP_HASH_SALT: salt });
  assert.equal(ipRes.status, 200);
  const stored = JSON.parse(ipKv._data.get("IP_FEEDBACK"));
  assert.equal(stored.length, 1);
  assert.equal(stored[0].clientHash, speedHash, "both handlers hash the same client IP with the same deployment salt");
});

// 估计守卫假 D1：守卫按 MAX(id)-MIN(id)+1 估计行数求值（args[6] 为上限，与真实 SQL 同形），
// 批量修剪按 id 升序删最旧前缀——与 insertFeedback 的两条语句逐字对应。
function createEstimateD1(seedRows) {
  const rows = [...seedRows].sort((a, b) => a.id - b.id);
  let seq = rows.reduce((max, r) => Math.max(max, r.id), 0);
  let maxObserved = rows.length;
  const observe = () => { maxObserved = Math.max(maxObserved, rows.length); };
  const db = {
    prepare(sql) {
      return {
        bind: (...args) => ({
          async run() {
            if (sql.startsWith("INSERT INTO speed_feedback")) {
              const estimate = rows.length ? rows[rows.length - 1].id - rows[0].id + 1 : 0;
              if (estimate >= args[6]) return { success: true, meta: { changes: 0 } };
              rows.push({ id: ++seq, created_at: args[0], colo: args[1], ip_country: args[2], isp: args[3], speed_mbps: args[4], client_hash: args[5] });
              observe();
              return { success: true, meta: { changes: 1 } };
            }
            throw new Error(`Unexpected bound run: ${sql}`);
          },
          async all() { return { results: [] }; },
        }),
        async run() {
          if (sql.startsWith("CREATE ")) return { success: true };
          if (sql.includes("ORDER BY id ASC LIMIT")) {
            const batch = Number(/LIMIT\s+(\d+)/.exec(sql)[1]);
            rows.splice(0, Math.min(batch, rows.length));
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

function seedIds(count, offset = 0) {
  return Array.from({ length: count }, (_, i) => ({
    id: offset + i + 1, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN", ip_country: "SG", isp: "", speed_mbps: 10, client_hash: "y",
  }));
}

const ENTRY = { at: "2026-12-20T00:00:00.000Z", colo: "NEW", ipCountry: "SG", isp: "", speedMbps: 5, clientHash: "z" };

test("P-11 all: estimate-guarded insert at capacity batch-prunes 500 and lands at 4501 rows", async () => {
  const env = createEstimateD1(seedIds(5000));
  assert.equal(await insertFeedback(env, ENTRY), "d1");
  assert.equal(env._rows.length, 4501);
  assert.equal(env._rows.some((r) => r.colo === "NEW"), true);
});

test("P-11 all: a legacy id gap overcounts safely and still lands within the retry budget", async () => {
  // 4991 行但 id 跨到 6000：估计 6000 ≥ 上限，每轮删 500 行前缀，3 轮后估计 4501 落地。
  const env = createEstimateD1([...seedIds(4990), { id: 6000, created_at: "2026-12-19T00:00:00.000Z", colo: "SIN", ip_country: "SG", isp: "", speed_mbps: 10, client_hash: "y" }]);
  assert.equal(await insertFeedback(env, ENTRY), "d1");
  assert.equal(env._rows.length, 3492, "4991 seeded - 1500 pruned across retries + 1 inserted");
  assert.ok(env._rows.length <= 5000);
});

test("P-11 all: concurrent estimate-guarded inserts never exceed the cap", async () => {
  const env = createEstimateD1(seedIds(5000));
  const results = await Promise.all(Array.from({ length: 8 }, () => insertFeedback(env, ENTRY)));
  assert.deepEqual(results, Array(8).fill("d1"));
  assert.ok(env._rows.length <= 5000);
  assert.ok(env._maxObserved() <= 5000, `never exceeded the cap (observed max ${env._maxObserved()})`);
});

test("P-12 r4: correct code holding a stale pre-lock snapshot is refused at the atomic gate (Cue repro)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-gate-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-gate-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await isoA.handleAdminSetupPost(setupPost("wrong-code"), env)).status, 403);
  }
  assert.equal(fake._rows.length, 4);
  // 拦下正确码请求的那次锁定判定 SELECT：快照按 4 行截获后冻结，等第 5 行落库后才放行返回。
  let releaseSelect;
  let selectHeld = false;
  let consumed = false;
  const hold = new Promise((resolve) => { releaseSelect = resolve; });
  const origPrepare = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (!sql.startsWith("SELECT at FROM setup_failures")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: bound.run,
          all: async () => {
            const snap = await bound.all();
            if (!consumed) {
              consumed = true;
              selectHeld = true;
              await hold;
            }
            return snap;
          },
        };
      },
    };
  };
  const correctPromise = isoB.handleAdminSetupPost(setupPost(CODE), env);
  for (let i = 0; i < 100 && !selectHeld; i += 1) await new Promise((r) => setTimeout(r, 1));
  try {
    assert.ok(selectHeld, "the correct-code request should be holding its pre-lock snapshot");
    const fifth = await isoA.handleAdminSetupPost(setupPost("wrong-code"), env);
    assert.equal(fifth.status, 429, "the 5th wrong code lands and locks while the correct code is in flight");
  } finally {
    releaseSelect();
  }
  const correctRes = await correctPromise;
  assert.equal(correctRes.status, 429, "correct code must be refused once the lock landed before its gate");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "no token may be written");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 5);
});

test("P-12 r4b: 5th wrong code landing between correct-code claim and the issuance marker blocks token issuance (conditional marker insert, Cue 2054 linearization)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-clear-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-clear-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await isoA.handleAdminSetupPost(setupPost("wrong-code"), env)).status, 403);
  }
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 4);
  // 拦下正确码请求的那次条件标记 INSERT：占位已落、标记未执行时放第 5 条错误落行，再放行标记插入。
  let releaseMarker;
  let markerHeld = false;
  let consumed = false;
  const hold = new Promise((resolve) => { releaseMarker = resolve; });
  const origPrepare = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (!sql.includes("setup-issued-marker")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: async () => {
            if (!consumed) {
              consumed = true;
              markerHeld = true;
              await hold;
            }
            return bound.run();
          },
          all: bound.all,
        };
      },
    };
  };
  const correctPromise = isoB.handleAdminSetupPost(setupPost(CODE), env);
  for (let i = 0; i < 200 && !markerHeld; i += 1) await new Promise((r) => setTimeout(r, 1));
  try {
    assert.ok(markerHeld, "the correct-code request should be holding at the conditional marker insert");
    // token 写在标记之后（Cue 2054 顺序）：标记被拦下时 token 还没写，另一 isolate 的
    // 第 5 次错误直接落进共享 D1 模拟那一笔，标记插入须当场拒。
    fake._rows.push({ at: Date.now() });
  } finally {
    releaseMarker();
  }
  const correctRes = await correctPromise;
  assert.equal(correctRes.status, 429, "conditional marker insert must refuse once the lock landed before it");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "no token is written when the marker refuses (the put is after the marker)");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 5, "the 5 failure rows must survive the refused marker");
  assert.equal(issuedCount(fake), 0, "no issued marker leaked when the gate refuses");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released on the refused path");
});

test("P-12 cue1946: without a SPEED_DB binding setup fails closed (503) for wrong and correct codes, no KV counting fallback", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const env = { SUB_KV: kv, SETUP_CODE: CODE };
  assert.equal((await handleAdminSetupPost(setupPost("wrong-code"), env)).status, 503);
  assert.equal((await handleAdminSetupPost(setupPost(CODE), env)).status, 503);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  assert.equal(kv._data.has("SETUP_ATTEMPTS"), false, "no KV attempts state is written as a counting fallback");
});

test("P-12 cue2008/2211: token KV put failure keeps failure rows and marker; aged marker still blocks, explicit manual deletion recovers", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  assert.equal((await handleAdminSetupPost(setupPost("wrong-1"), env)).status, 403);
  assert.equal((await handleAdminSetupPost(setupPost("wrong-2"), env)).status, 403);
  const restorePut = breakKvPut(kv, KV_ADMIN_TOKEN_KEY);
  // Cue 2008/2054 故障注入：回滚删除若被调用会抛错——现顺序下根本不存在写后回滚删除路径。
  const deleteState = breakKvDelete(kv);
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 503);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  assert.equal(deleteState.attempts, 0, "no rollback delete is needed on the token-put failure path");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 2, "failure rows were never cleared before the put, so they survive a token-put failure intact (no snapshot restore)");
  assert.equal(issuedCount(fake), 1, "uncertain put outcome retains the marker (Instinct终审)");
  restorePut();
  const blocked = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(blocked.status, 403, "the retained marker blocks even though this fake never landed the put — the handler cannot distinguish that from landed-but-response-lost");
  expireIssuedMarkers(fake);
  const aged = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(aged.status, 403, "61 minutes past issuance a single KV miss still does not unlock re-issuance (Cue 2211: KV has no 1-hour propagation bound)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "aged retry wrote no token");
  assert.equal(issuedCount(fake), 1, "marker neither deleted nor replaced by ageing + KV miss");
  manualDeleteIssuedMarkers(fake);
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "explicit manual recovery (operator deletes the sole marker row) is the only path back");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 0, "successful retry clears the failure rows");
  assert.equal(issuedCount(fake), 1, "successful retry leaves the issued marker");
  assert.equal(deleteState.attempts, 0, "the success path never deletes the token either");
});

test("P-12 cue2008/2054: 5th wrong code landing during the token put loses at the marker linearization point (200 stands)", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await handleAdminSetupPost(setupPost("wrong-code"), env)).status, 403);
  }
  const origPut = kv.put.bind(kv);
  let injected = false;
  kv.put = async (key, value) => {
    if (key === KV_ADMIN_TOKEN_KEY && !injected) {
      injected = true;
      fake._rows.push({ at: Date.now() });
    }
    return origPut(key, value);
  };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 200, "the marker insert linearized issuance before the put; a lock forming after it cannot retroactively refuse");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true, "the token stands: issuance was decided at the marker insert, before the put");
  assert.equal(issuedCount(fake), 1, "the issued marker stands");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 5, "post-issuance cleanup refuses at 5 rows (harmless: the marker already blocks re-issuance; rows expire via prune)");
});

test("P-12 cue2054: post-issuance clear failure does not un-issue the token (200 stands, KV delete never attempted)", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  assert.equal((await handleAdminSetupPost(setupPost("wrong-1"), env)).status, 403);
  breakConditionalClear(fake);
  const deleteState = breakKvDelete(kv);
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  // Cue 2054 起清表降级为发行成功后的清理（门控在条件标记插入）：清理抛错不再回滚已成立的
  // 发行——标记与 token 已落，只是失败行留待 prune。
  assert.equal(res.status, 200, "issuance stands when only the post-issuance cleanup fails");
  assert.equal(deleteState.attempts, 0, "no rollback delete is attempted on any path");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true, "the token was written after the marker confirmed");
  assert.equal(issuedCount(fake), 1, "the issued marker stands");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 1, "the pre-existing failure row survives for prune (cleanup deferred)");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim row deleted after the put");
});

test("P-12 cue2054: refused marker gate stays 429 with no token even when the lock re-read throws", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await handleAdminSetupPost(setupPost("wrong-code"), env)).status, 403);
  }
  let throwReads = false;
  let markerSeen = false;
  const origPrepare = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (sql.startsWith("SELECT at FROM setup_failures")) {
      return {
        run: stmt.run,
        bind: (...args) => {
          const bound = stmt.bind(...args);
          return {
            run: bound.run,
            all: async () => {
              if (throwReads) throw new Error("d1 re-read boom");
              return bound.all();
            },
          };
        },
      };
    }
    if (sql.includes("setup-issued-marker")) {
      return {
        run: stmt.run,
        bind: (...args) => {
          const bound = stmt.bind(...args);
          return {
            run: async () => {
              // 第 5 条错误在 claim 与标记插入执行之间落库（另一 isolate 的并发错码），标记须拒
              fake._rows.push({ at: Date.now() });
              const result = await bound.run();
              markerSeen = true;
              throwReads = true;
              return result;
            },
            all: bound.all,
          };
        },
      };
    }
    return stmt;
  };
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(markerSeen, true, "the conditional marker insert ran and refused");
  assert.equal(res.status, 429, "a throwing lock re-read must not turn the refusal into a 503 or a token");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "token was never written: the put is after the marker");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 5, "the locked window survives");
  assert.equal(issuedCount(fake), 0, "no marker leaked on the refused path");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released on the refused path");
});

test("P-12 cue2030: two concurrent correct-code requests issue at most one token (claim linearization, Cue repro)", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-two-correct-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-two-correct-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const tokenA = "first-correct-token-2030";
  const tokenB = "second-correct-token-2030";
  const postToken = (token) => new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": uniqueIp() },
    body: JSON.stringify({ token, setupCode: CODE }),
  });
  // Cue 复现条件：第一个正确请求标记已落、卡在 SUB_KV.put 时，第二个正确请求进来。
  const origPut = kv.put.bind(kv);
  let releasePut;
  let putHeld = false;
  let consumed = false;
  const hold = new Promise((resolve) => { releasePut = resolve; });
  kv.put = async (key, value) => {
    if (key === KV_ADMIN_TOKEN_KEY && !consumed) {
      consumed = true;
      putHeld = true;
      await hold;
    }
    return origPut(key, value);
  };
  const firstPromise = isoA.handleAdminSetupPost(postToken(tokenA), env);
  for (let i = 0; i < 200 && !putHeld; i += 1) await new Promise((r) => setTimeout(r, 1));
  try {
    assert.ok(putHeld, "the first correct request should be holding at the KV put");
    const second = await isoB.handleAdminSetupPost(postToken(tokenB), env);
    assert.equal(second.status, 409, "the second correct request must lose at the claim gate while the first is in flight");
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "the winner token is not written yet");
  } finally {
    releasePut();
  }
  const first = await firstPromise;
  assert.equal(first.status, 200, "exactly one correct request succeeds");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex(tokenA), "the stored token is the winner's and was never overwritten");
  // 已发行标记的硬保证：模拟败者 PoP 读不到新 KV token（手动删掉也等价），再发正确请求仍被挡。
  kv._data.delete(KV_ADMIN_TOKEN_KEY);
  const third = await isoB.handleAdminSetupPost(postToken(tokenB), env);
  assert.equal(third.status, 403, "the permanent issued marker blocks re-issuance even when KV reads stale");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  assert.equal(issuedCount(fake), 1);
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 0);
});

test("P-12 cue2044/2054: marker INSERT failures retry to a persisted at=0 marker; after claim expiry + KV stale miss a second correct code still cannot re-issue", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  breakMarkerInserts(fake, { failAttempts: 2 });
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 200, "retried marker insert persists, so issuance succeeds exactly once");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1, "the conditional at=0 marker row is persisted");
  // 请求收尾：claim 负行已删（若有残留一并推到过期），再模拟 KV 陈旧读 miss → 不得再发。
  expireClaimRows(fake);
  kv._data.delete(KV_ADMIN_TOKEN_KEY);
  const second = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(second.status, 403, "the persisted marker blocks re-issuance without relying on KV visibility");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "the second request wrote no token");
  assert.equal(issuedCount(fake), 1);
});

test("P-12 cue2044/2054: marker persistence ultimately failing never writes the KV token, returns 503 never 200, and the same code can retry", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const restorePrepare = breakMarkerInserts(fake);
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 503, "marker not persisted means never 200");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "the token was never written: the put is after the marker");
  assert.equal(issuedCount(fake), 0, "no marker leaked into D1");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released after the failed marker attempt");
  restorePrepare();
  const second = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(second.status, 200, "the same setup code can retry once D1 writes work");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1);
});

test("P-12 cue2054 blocker1: marker ultimate failure + KV delete failure leaves no token to overwrite; after TTL expiry + stale miss + recovery the first-ever issuance succeeds", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const restorePrepare = breakMarkerInserts(fake);
  // Cue 复现条件：KV.delete 也抛错。现顺序下不存在写后回滚删除，注入不应有任何效果。
  const putState = countKvPuts(kv, KV_ADMIN_TOKEN_KEY);
  const deleteState = breakKvDelete(kv);
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 503, "double fault still never returns 200");
  assert.equal(putState.attempts, 0, "the KV token was never attempted: the marker gate is before the put");
  assert.equal(deleteState.attempts, 0, "no rollback delete path exists to fail");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "no token A exists in KV to be overwritten later");
  assert.equal(issuedCount(fake), 0, "no marker persisted");
  // Cue 复现后半：TTL 到期（残留负行推过期）+ KV stale miss（键本就不存在）+ D1 恢复写入。
  expireClaimRows(fake);
  kv._data.delete(KV_ADMIN_TOKEN_KEY);
  restorePrepare();
  const second = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(second.status, 200, "the first-ever issuance succeeds after recovery instead of overwriting an undisclosed token");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"), "KV holds the second (first disclosed) token");
  assert.equal(putState.attempts, 1, "exactly one KV put ever happened, for the successful issuance");
  assert.equal(issuedCount(fake), 1);
});

test("P-12 cue2054 blocker2: marker INSERT commits (changes=1) while at<=0 rereads keep throwing — issuance still succeeds, no permanent brick", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  assert.equal((await handleAdminSetupPost(setupPost("wrong-1"), env)).status, 403);
  // 拦下 at<=0 诊断回读：持续抛错。条件插入 changes=1 即确定提交，不再回读，故不应误判未落。
  const restoreReads = breakClaimStateReads(fake);
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 200, "changes=1 confirms the marker without rereading; throwing rereads cannot turn success into a brick");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1, "marker persisted");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 0, "failure rows cleared after issuance");
  restoreReads();
  const third = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(third.status, 403, "already issued: setupLocked sees the KV token");
});

test("P-12 cue2054 blocker2b: marker INSERT applies then throws and rereads keep throwing — unknown state reverts the marker and the same code retries cleanly", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  assert.equal((await handleAdminSetupPost(setupPost("wrong-1"), env)).status, 403);
  const restoreReads = breakClaimStateReads(fake);
  const restoreMarker = breakMarkerInserts(fake, { applyFirst: true });
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 503, "unknown marker state fails closed");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "KV token was never written (put is after the marker)");
  assert.equal(issuedCount(fake), 0, "the possibly-applied marker was reverted, not left as a permanent lock");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released");
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 1, "failure rows untouched (never cleared before the put)");
  restoreMarker();
  restoreReads();
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "the same correct code recovers once reads/writes are healthy");
  assert.equal(issuedCount(fake), 1);
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), true);
});

test("P-12 cue2054 blocker3: KV put failure with restore-style INSERTs blocked loses no failure count — the next wrong code locks (429)", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  for (let i = 0; i < 4; i += 1) {
    assert.equal((await handleAdminSetupPost(setupPost("wrong-" + i), env)).status, 403);
  }
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 4);
  // Cue 复现条件：KV.put 失败 + 恢复式 INSERT 再失败。现顺序失败行在 put 成功前从不删，
  // 根本没有快照恢复这一步；注入只用来证明它不再被需要。
  const restorePut = breakKvPut(kv, KV_ADMIN_TOKEN_KEY);
  const valuesState = breakValuesInserts(fake);
  const deleteState = breakKvDelete(kv);
  const res = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(res.status, 503, "put failure still fails closed");
  assert.equal(valuesState.attempts, 0, "no snapshot-restore insert exists on this path to fail");
  assert.equal(deleteState.attempts, 0, "no rollback delete exists on this path");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  assert.equal(fake._rows.filter((r) => r.at > 0).length, 4, "the 4 failure rows survive intact (never cleared before the put)");
  assert.equal(issuedCount(fake), 1, "marker retained after uncertain put failure (Instinct终审: revert would drop the only cross-instance issuance proof)");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released after the put failure");
  valuesState.restore();
  restorePut();
  const fifth = await handleAdminSetupPost(setupPost("wrong-final"), env);
  assert.equal(fifth.status, 429, "the 5th wrong code locks: the failure count was preserved");
});

test("P-09 r4: SUB cache params carry template fields; the global list does not (best stays junk-proof)", () => {
  for (const name of ["uuid", "sni", "host", "path", "port", "security"]) {
    assert.ok(SUB_CACHE_PARAMS.includes(name), `${name} must separate /sub cache keys`);
    assert.ok(!PUBLIC_CACHE_PARAMS.includes(name), `${name} must stay out of the global list`);
  }
  const key = (url, opts) => publicCacheKey(new Request(url), opts).url;
  assert.equal(key("https://example.com/best?uuid=a"), key("https://example.com/best?uuid=b"));
  assert.notEqual(
    key("https://example.com/sub?uuid=a&host=h1", { keepParams: SUB_CACHE_PARAMS }),
    key("https://example.com/sub?uuid=a&host=h2", { keepParams: SUB_CACHE_PARAMS }),
  );
});

test("P-09 r4: /sub responses with different uuid/host templates never share a cached body", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const kv = createMapKv({
      BEST_IPS: JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "SIN", name: "seed-node" }]),
    });
    const env = { SUB_KV: kv };
    const uuidA = "11111111-1111-4111-8111-111111111111";
    const uuidB = "22222222-2222-4222-8222-222222222222";
    const plain = (body) => (body.includes("vless://") ? body : Buffer.from(body, "base64").toString("utf8"));
    const req = (uuid, host) => new Request(`https://example.com/sub?n=1&uuid=${uuid}&host=${host}&sni=${host}&path=%2Fwp`, {
      headers: { "cf-connecting-ip": uniqueIp("203.0.113"), "user-agent": "curl/8.0" },
    });
    const resA = await handleSub(req(uuidA, "a.example.org"), env);
    assert.equal(resA.status, 200);
    const bodyA = plain(await resA.text());
    const resB = await handleSub(req(uuidB, "b.example.org"), env);
    assert.equal(resB.status, 200);
    const bodyB = plain(await resB.text());
    assert.ok(bodyA.includes(uuidA) && !bodyA.includes(uuidB), "A gets its own template");
    assert.ok(bodyB.includes(uuidB) && !bodyB.includes(uuidA), "B must never receive A's cached body");
    assert.equal(fake.store.size, 2);
    const resA2 = await handleSub(new Request(`https://example.com/sub?n=1&junk=zzz&uuid=${uuidA}&host=a.example.org&sni=a.example.org&path=%2Fwp`, {
      headers: { "cf-connecting-ip": uniqueIp("203.0.113"), "user-agent": "curl/8.0" },
    }), env);
    assert.equal(plain(await resA2.text()), bodyA, "same template plus junk still hits the same entry");
    assert.equal(fake.store.size, 2, "junk params mint no extra entry");
  } finally {
    fake.restore();
  }
});

test("P-09 r4: /versions cache key uses the resolved limit; invalid n variants share one entry", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const kv = createMapKv({
      BEST_IPS_VERSION_INDEX: JSON.stringify(["BEST_IPS_20261220T000000Z", "BEST_IPS_20261219T000000Z"]),
    });
    const env = { SUB_KV: kv };
    const req = (n) => new Request(`https://example.com/versions?n=${n}`, {
      headers: { "cf-connecting-ip": uniqueIp("203.0.113"), "user-agent": "curl/8.0" },
    });
    const first = await handleVersions(req("abc"), env);
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    assert.equal(fake.store.size, 1);
    kv._data.set("BEST_IPS_VERSION_INDEX", JSON.stringify(["BEST_IPS_CHANGED"]));
    const second = await handleVersions(req("-5"), env);
    assert.equal(second.status, 200);
    assert.equal(await second.text(), firstBody, "invalid n variants resolve to the same limit and share the entry");
    assert.equal(fake.store.size, 1);
    const third = await handleVersions(req("1"), env);
    assert.equal(third.status, 200);
    assert.notEqual(await third.text(), firstBody, "a different resolved limit must miss the cache");
    assert.equal(fake.store.size, 2);
  } finally {
    fake.restore();
  }
});

test("P-09 r5: /versions junk params do not mint cache entries or repeat KV reads", async () => {
  resetRateLimit();
  const fake = installFakeCaches();
  try {
    const kv = createMapKv({
      BEST_IPS_VERSION_INDEX: JSON.stringify(["BEST_IPS_20261220T000000Z", "BEST_IPS_20261219T000000Z"]),
    });
    let indexGets = 0;
    const origGet = kv.get.bind(kv);
    kv.get = async (key) => {
      if (key === "BEST_IPS_VERSION_INDEX") indexGets += 1;
      return origGet(key);
    };
    const env = { SUB_KV: kv };
    const first = await handleVersions(new Request("https://example.com/versions?n=abc", {
      headers: { "cf-connecting-ip": uniqueIp("203.0.113"), "user-agent": "curl/8.0" },
    }), env);
    assert.equal(first.status, 200);
    const firstBody = await first.text();
    assert.equal(fake.store.size, 1);
    assert.equal(indexGets, 1);
    const second = await handleVersions(new Request("https://example.com/versions?n=abc&version=ignored&type=x&net=y&junk=1", {
      headers: { "cf-connecting-ip": uniqueIp("203.0.113"), "user-agent": "curl/8.0" },
    }), env);
    assert.equal(second.status, 200);
    assert.equal(await second.text(), firstBody, "junk params must share the resolved-limit entry");
    assert.equal(fake.store.size, 1, "junk params mint no extra cache entry");
    assert.equal(indexGets, 1, "junk params must not repeat the KV index read");
  } finally {
    fake.restore();
  }
});

function holdMarkerInserts(fake, count) {
  const releases = [];
  const holds = [];
  for (let i = 0; i < count; i += 1) holds.push(new Promise((resolve) => { releases[i] = resolve; }));
  let heldCount = 0;
  const origPrepare = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (!sql.includes("setup-issued-marker")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: async () => {
            const idx = heldCount;
            if (idx < count) { heldCount += 1; await holds[idx]; }
            return bound.run();
          },
          all: bound.all,
        };
      },
    };
  };
  return {
    release: (i) => releases[i](),
    held: () => heldCount,
    restore: () => { fake.SPEED_DB.prepare = origPrepare; },
  };
}

async function waitMarkerHeld(hold, n) {
  for (let i = 0; i < 300 && hold.held() < n; i += 1) await new Promise((r) => setTimeout(r, 1));
  assert.ok(hold.held() >= n, "the conditional marker insert should be held");
}

function holdFirstMarkerInsertThenThrow(fake) {
  let releaseGate;
  let heldCount = 0;
  let consumed = false;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  const origPrepare = fake.SPEED_DB.prepare.bind(fake.SPEED_DB);
  fake.SPEED_DB.prepare = (sql) => {
    const stmt = origPrepare(sql);
    if (!sql.includes("setup-issued-marker")) return stmt;
    return {
      run: stmt.run,
      bind: (...args) => {
        const bound = stmt.bind(...args);
        return {
          run: async () => {
            if (!consumed) {
              consumed = true;
              heldCount += 1;
              await gate;
              throw new Error("marker insert transient boom");
            }
            return bound.run();
          },
          all: bound.all,
        };
      },
    };
  };
  return {
    release: () => releaseGate(),
    held: () => heldCount,
    restore: () => { fake.SPEED_DB.prepare = origPrepare; },
  };
}

function setupPostToken(token) {
  return new Request("https://example.com/api/admin-setup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "cf-connecting-ip": uniqueIp() },
    body: JSON.stringify({ token, setupCode: CODE }),
  });
}

test("P-12 cue2109 blocker1: request paused at the marker insert, clock advances past claim TTL, B issues first — paused A cannot double-issue", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-2109-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-2109-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  // Faithful clock advance (Cue repro geometry): mock Date.now instead of mutating the
  // claim row value. A's handler captured now=T0 and its marker binds are frozen at T0;
  // advancing the clock makes B (now=T0+16m, past the 15m claim TTL, inside the 30m
  // prune window) the live claimant while A's claim row keeps its original value.
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  try {
    const hold = holdMarkerInserts(fake, 1);
    const promiseA = isoA.handleAdminSetupPost(setupPostToken("paused-a-token-2109"), env);
    await waitMarkerHeld(hold, 1);
    Date.now = () => t0 + 16 * 60 * 1000;
    const resB = await isoB.handleAdminSetupPost(setupPostToken("winner-b-token-2109"), env);
    assert.equal(resB.status, 200, "B claims and issues while A is paused past its claim TTL");
    assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("winner-b-token-2109"));
    hold.release(0);
    const resA = await promiseA;
    assert.equal(resA.status, 403, "paused A loses to the already-issued marker instead of double-issuing");
    assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("winner-b-token-2109"), "A never overwrites the winner's token");
    assert.equal(issuedCount(fake), 1, "exactly one issued marker row exists");
    hold.restore();
  } finally {
    Date.now = realNow;
  }
});

test("P-12 cue2109 blocker1 variant: both paused at the marker insert — exactly one marker may win, the loser never overwrites", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-2109v-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-2109v-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  const hold = holdMarkerInserts(fake, 2);
  let promiseB;
  try {
    const promiseA = isoA.handleAdminSetupPost(setupPostToken("paused-a-token-2109"), env);
    await waitMarkerHeld(hold, 1);
    Date.now = () => t0 + 16 * 60 * 1000;
    promiseB = isoB.handleAdminSetupPost(setupPostToken("winner-b-token-2109"), env);
    await waitMarkerHeld(hold, 2);
    // Cue 2127 actual-time TTL: the D1 statement judges claim freshness with its own
    // clock at execution, so releasing A first no longer lets its expired claim win.
    // A is refused while B is in flight (409) and never writes a token; B then wins.
    hold.release(0);
    const resA = await promiseA;
    assert.equal(resA.status, 409, "expired A loses while B is in flight instead of winning on release order");
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "A wrote no token");
    hold.release(1);
    const resB = await promiseB;
    assert.equal(resB.status, 200, "B, whose claim is still fresh at execution, is the single winner");
    assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("winner-b-token-2109"), "B's token stands and is never overwritten");
    assert.equal(issuedCount(fake), 1, "exactly one marker row exists");
  } finally {
    hold.release(0);
    hold.release(1);
    hold.restore();
    Date.now = realNow;
  }
});

test("P-12 cue2109/2211 blocker2a: marker insert applied-then-threw + rereads failing + revert DELETE failing leaves a marker that blocks until explicit manual recovery", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const restoreReads = breakClaimStateReads(fake);
  const restoreMarker = breakMarkerInserts(fake, { applyFirst: true });
  const restoreRevert = breakIssuedMarkerRevert(fake);
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 503, "unknown marker state fails closed");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "token was never written (put is after the marker)");
  assert.equal(issuedCount(fake), 1, "the marker remains because its revert DELETE failed");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released");
  restoreRevert();
  restoreMarker();
  restoreReads();
  const immediate = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(immediate.status, 403, "the marker still blocks re-issuance (stale-KV protection)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  expireIssuedMarkers(fake);
  const aged = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(aged.status, 403, "aged marker still blocks on a KV miss alone (Cue 2211)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "aged retry wrote no token");
  assert.equal(issuedCount(fake), 1, "marker neither deleted nor replaced by ageing + KV miss");
  manualDeleteIssuedMarkers(fake);
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "only explicit manual deletion of the marker row lets the same code re-issue");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1, "manual deletion plus retry leaves exactly one fresh marker");
});

test("P-12 cue2109/2211 blocker2b: KV put ultimate failure + revert DELETE failing leaves a marker that blocks until explicit manual recovery", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const restorePut = breakKvPut(kv, KV_ADMIN_TOKEN_KEY);
  const restoreRevert = breakIssuedMarkerRevert(fake);
  const first = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(first.status, 503, "put failure still fails closed, never 200");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  assert.equal(issuedCount(fake), 1, "the marker remains because its revert DELETE failed after the put failure");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released");
  restorePut();
  restoreRevert();
  const immediate = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(immediate.status, 403, "the leftover marker blocks (KV-stale protection)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  expireIssuedMarkers(fake);
  const aged = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(aged.status, 403, "aged marker still blocks on a KV miss alone (Cue 2211)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "aged retry wrote no token");
  assert.equal(issuedCount(fake), 1, "marker neither deleted nor replaced by ageing + KV miss");
  manualDeleteIssuedMarkers(fake);
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "only explicit manual deletion of the marker row lets the same code re-issue");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1);
});

test("P-12 cue2109/2211 interruption: a marker left by a worker that died before writing the KV token blocks at any age until explicit manual recovery", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  // 模拟标记提交后、KV 写入前 worker 中断：场上只有一条新鲜已发行标记，无 claim、无 KV token。
  fake._rows.push({ at: -(ISSUED_BASE + Date.now()) });
  const blocked = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(blocked.status, 403, "a fresh issued marker blocks re-issuance even though KV is empty (stale-read protection)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false);
  expireIssuedMarkers(fake);
  const aged = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(aged.status, 403, "aged interrupted marker still blocks on a single KV miss (Cue 2211)");
  assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "aged retry wrote no token");
  assert.equal(issuedCount(fake), 1, "marker neither deleted nor replaced by ageing + KV miss");
  manualDeleteIssuedMarkers(fake);
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "only explicit manual deletion of the marker row lets the interrupted issuance recover");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1);
});


test("P-12 cue2127 blocker1: paused A insert throws after B issued — reread must not claim B marker as its own", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-2127-a");
  const isoB = await import("../src/api/admin-setup.js?all=d1-2127-b");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  const hold = holdFirstMarkerInsertThenThrow(fake);
  try {
    const promiseA = isoA.handleAdminSetupPost(setupPostToken("stale-a-token-2127"), env);
    await waitMarkerHeld(hold, 1);
    Date.now = () => t0 + 16 * 60 * 1000;
    const resB = await isoB.handleAdminSetupPost(setupPostToken("winner-b-token-2127"), env);
    assert.equal(resB.status, 200, "B takes over after A's claim TTL and issues first");
    assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("winner-b-token-2127"));
    hold.release();
    const resA = await promiseA;
    assert.equal(resA.status, 403, "A's INSERT error reread sees B marker but must refuse, not confirm its own");
    assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("winner-b-token-2127"), "A never overwrites B token");
    assert.equal(issuedCount(fake), 1, "exactly one issued marker row exists");
  } finally {
    hold.release();
    hold.restore();
    Date.now = realNow;
  }
});

test("P-12 cue2127 blocker2: paused A alone past claim TTL at actual marker execution must not issue", async () => {
  resetRateLimit();
  const isoA = await import("../src/api/admin-setup.js?all=d1-2127-alone-a");
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const realNow = Date.now;
  const t0 = realNow();
  Date.now = () => t0;
  const hold = holdMarkerInserts(fake, 1);
  try {
    const promiseA = isoA.handleAdminSetupPost(setupPostToken("paused-alone-token-2127"), env);
    await waitMarkerHeld(hold, 1);
    Date.now = () => t0 + 16 * 60 * 1000;
    hold.release(0);
    const resA = await promiseA;
    assert.equal(resA.status, 503, "expired claim at actual marker execution fails closed for retry, never issues");
    assert.equal(kv._data.has(KV_ADMIN_TOKEN_KEY), false, "no token was written for the paused expired request");
    assert.equal(issuedCount(fake), 0, "no marker was persisted for the paused expired request");
  } finally {
    hold.release(0);
    hold.restore();
    Date.now = realNow;
  }
  const retry = await handleAdminSetupPost(setupPost(CODE), env);
  assert.equal(retry.status, 200, "the same setup code can claim afresh and issue once the paused request has failed closed");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("this-is-a-long-test-token"));
  assert.equal(issuedCount(fake), 1);
});

test("P-12 Instinct终审: KV put 落字后响应丢失且重试全报错，不得撤标记；stale-KV 第二正确请求不得覆盖首 token", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  let tokenPutAttempts = 0;
  kv.put = async (key, value) => {
    if (key !== KV_ADMIN_TOKEN_KEY) { kv._data.set(key, value); return; }
    tokenPutAttempts += 1;
    if (tokenPutAttempts === 1) {
      kv._data.set(key, value);
      throw new Error("response lost after landing");
    }
    throw new Error("kv put boom");
  };
  const first = await handleAdminSetupPost(setupPostToken("first-token-instinct"), env);
  assert.equal(first.status, 503, "all puts reported errors: fail closed, never 200");
  assert.equal(tokenPutAttempts, 3, "same-token retries exhausted");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("first-token-instinct"), "the first put actually landed before its response was lost");
  assert.equal(issuedCount(fake), 1, "marker must NOT be reverted on uncertain put outcome: an error cannot prove the token never landed");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released");
  // 第二个正确请求落在 KV 还没传播到的 PoP（stale miss：读不到首 token），共用同一 D1。
  const staleKv = createMapKv();
  const envStale = { SUB_KV: staleKv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const second = await handleAdminSetupPost(setupPostToken("second-token-instinct"), envStale);
  assert.equal(second.status, 403, "the retained marker blocks re-issuance across instances despite the stale KV miss");
  assert.equal(staleKv._data.has(KV_ADMIN_TOKEN_KEY), false, "second request never writes a token");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("first-token-instinct"), "first token stands, never overwritten");
  assert.equal(issuedCount(fake), 1, "exactly one issuance ever");
});

test("P-12 cue2211: put landed but response lost, 61 minutes later a stale-KV PoP must not re-issue by deleting the sole marker on a single KV miss", async () => {
  resetRateLimit();
  const kv = createMapKv();
  const fake = createSetupD1();
  const env = { SUB_KV: kv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  let tokenPutAttempts = 0;
  kv.put = async (key, value) => {
    if (key !== KV_ADMIN_TOKEN_KEY) { kv._data.set(key, value); return; }
    tokenPutAttempts += 1;
    if (tokenPutAttempts === 1) {
      kv._data.set(key, value);
      throw new Error("response lost after landing");
    }
    throw new Error("kv put boom");
  };
  const first = await handleAdminSetupPost(setupPostToken("first-token-cue2211"), env);
  assert.equal(first.status, 503, "all puts reported errors: fail closed, never 200");
  assert.equal(tokenPutAttempts, 3, "same-token retries exhausted");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("first-token-cue2211"), "the first put actually landed before its response was lost");
  assert.equal(issuedCount(fake), 1, "marker retained on uncertain put outcome");
  assert.equal(fake._rows.filter((r) => r.at < 0 && r.at > -ISSUED_BASE).length, 0, "claim released");
  expireIssuedMarkers(fake);
  const agedMarkerAt = fake._rows.filter((r) => r.at < -ISSUED_BASE)[0]?.at;
  assert.ok(Number.isFinite(agedMarkerAt), "marker aged to 61 minutes past issuance");
  // 第二个正确请求落在仍读不到首 token 的 PoP（stale miss）且已过 1 小时：KV miss 不是强一致判据，
  // 不得删掉唯一已发行标记重新发行（Cloudflare KV 跨位置传播没有 1 小时硬上限）。
  const staleKv = createMapKv();
  const envStale = { SUB_KV: staleKv, SPEED_DB: fake.SPEED_DB, SETUP_CODE: CODE };
  const second = await handleAdminSetupPost(setupPostToken("second-token-cue2211"), envStale);
  assert.equal(second.status, 403, "aged marker still blocks re-issuance on a single stale KV miss");
  assert.equal(staleKv._data.has(KV_ADMIN_TOKEN_KEY), false, "second request never writes a token");
  assert.equal(kv._data.get(KV_ADMIN_TOKEN_KEY), await sha256Hex("first-token-cue2211"), "first token stands, never overwritten");
  assert.equal(issuedCount(fake), 1, "exactly one issuance ever");
  assert.equal(fake._rows.filter((r) => r.at < -ISSUED_BASE)[0]?.at, agedMarkerAt, "the sole marker was neither deleted nor replaced");
});
