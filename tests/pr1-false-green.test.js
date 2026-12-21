import test from "node:test";
import assert from "node:assert/strict";
import { buildUpdatePayload, numberEnv } from "../scripts/update-kv.js";
import { classifyStatus } from "../scripts/lib/alert.js";
import { collectCandidatesWithHealth } from "../scripts/lib/candidates.js";
import { runChinaProbe } from "../scripts/china-probe.js";
import { hostAlertDecision, runHostCheck } from "../scripts/china-host-check.js";
import { handleStatus } from "../src/api/status.js";
import { SCRIPT_KV as KV, makeScriptKvFetch } from "./helpers/script-fakes.js";
import { handleHealth } from "../src/api/health.js";

// PR1 假绿簇回归（Issue #7）：P-01/02/03/04/05/06/07/16/37
// 全部用假 KV / 假 Globalping / 假上游，不碰生产接口。

function withEnv(values, fn) {
  const saved = new Map();
  for (const key of Object.keys(values)) {
    saved.set(key, process.env[key]);
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  try {
    return fn();
  } finally {
    for (const [key, v] of saved) {
      if (v === undefined) delete process.env[key];
      else process.env[key] = v;
    }
  }
}

test("P-05: numberEnv 空串/空白/未设当作未设，不变成 0", () => {
  withEnv({ PR1_TEST_NUM: "" }, () => assert.equal(numberEnv("PR1_TEST_NUM"), undefined));
  withEnv({ PR1_TEST_NUM: "   " }, () => assert.equal(numberEnv("PR1_TEST_NUM"), undefined));
  withEnv({ PR1_TEST_NUM: undefined }, () => assert.equal(numberEnv("PR1_TEST_NUM"), undefined));
  withEnv({ PR1_TEST_NUM: "0" }, () => assert.equal(numberEnv("PR1_TEST_NUM"), 0), "显式 0 是操作者本意，保留");
  withEnv({ PR1_TEST_NUM: "2.5" }, () => assert.equal(numberEnv("PR1_TEST_NUM"), 2.5));
  withEnv({ PR1_TEST_NUM: "abc" }, () => assert.equal(numberEnv("PR1_TEST_NUM"), undefined));
});

test("P-05: classifyStatus 空串选项走默认阈值，健康输入不误报 warn", () => {
  const healthy = classifyStatus(
    { available: 50, consecutiveFallbacks: 0 },
    { available: 50 },
    { fallbackThreshold: "", minAvailable: "", dropRatio: "" },
  );
  assert.equal(healthy.level, "ok");
  assert.deepEqual(healthy.reasons, []);
  // 显式 0 仍然生效：fallbackThreshold=0 时 0>=0 触发 warn，证明没把所有 0 都吞掉
  const explicitZero = classifyStatus(
    { available: 50, consecutiveFallbacks: 0 },
    { available: 50 },
    { fallbackThreshold: 0 },
  );
  assert.equal(explicitZero.level, "warn");
  assert.ok(explicitZero.reasons.includes("consecutive-fallbacks"));
});

test("P-16: HTTP 源 200 但 0 候选记 ok:false，健康源 ok:true，500 源 ok:false", async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes("/empty.txt")) return new Response("", { status: 200 });
    if (u.includes("/good.txt")) return new Response("1.1.1.1\n1.1.1.2\n", { status: 200 });
    return new Response("server error", { status: 500 });
  };
  const { sourceHealth } = await collectCandidatesWithHealth({
    manualText: "",
    remoteSources: [
      { name: "empty-source", url: "https://source.example/empty.txt" },
      { name: "good-source", url: "https://source.example/good.txt" },
      { name: "bad-source", url: "https://source.example/bad.txt" },
    ],
    fetchImpl,
  });
  const byName = new Map(sourceHealth.map((s) => [s.name, s]));
  assert.equal(byName.get("empty-source").ok, false);
  assert.equal(byName.get("empty-source").candidates, 0);
  assert.equal(byName.get("empty-source").error, "0 candidates");
  assert.equal(byName.get("good-source").ok, true);
  assert.ok(byName.get("good-source").candidates >= 1);
  assert.equal(byName.get("bad-source").ok, false);
});

test("P-01/P-07: 未过审手动条目凑数不顶替旧池，回退不刷 updatedAt/版本/趋势，LAST_RUN_OK=false", async () => {
  const manualText = Array.from({ length: 25 }, (_, i) => `1.1.1.${i + 1}`).join("\n");
  const previousBestIps = [{ address: "9.9.9.9", port: 443, name: "旧节点" }];
  const previousVersionIndex = ["BEST_IPS_20260602T000000Z", "BEST_IPS_20260601T000000Z"];
  const previousTrend = [
    { date: "2026-06-02T00:00:00.000Z", available: 1, newAvailable: 1, averageLatency: 10, fallbackActive: false },
  ];
  const payload = await buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText,
    remoteSources: [],
    previousBestIps,
    previousStatus: {
      consecutiveFallbacks: 2,
      lastSuccessfulRefreshAt: "2026-06-02T00:00:00.000Z",
      updatedAt: "2026-06-02T00:00:00.000Z",
      available: 1,
    },
    previousVersionIndex,
    previousTrend,
    // 全部过不了美国初审（requireCfRay 默认开）：只剩手动未过审条目进聚合
    checkOne: async () => null,
    downloadSpeedImpl: async () => null,
    now: new Date("2026-06-03T00:00:00.000Z"),
  });
  const status = JSON.parse(payload.STATUS);
  assert.equal(status.protectedByPrevious, true, "25 个未过审条目不得让 verifiedAvailable 达标、顶替旧池");
  assert.equal(status.verifiedAvailable, 0);
  assert.equal(status.newAvailable, 25);
  assert.deepEqual(JSON.parse(payload.BEST_IPS), previousBestIps);
  assert.equal(payload.LAST_RUN_OK, "false", "回退保留旧池不算本轮成功");
  assert.equal(status.updatedAt, "2026-06-02T00:00:00.000Z", "回退不刷新 updatedAt");
  assert.equal(status.consecutiveFallbacks, 3);
  assert.equal(status.lastSuccessfulRefreshAt, "2026-06-02T00:00:00.000Z");
  assert.equal(payload.BEST_IPS_LATEST_VERSION, "BEST_IPS_20260602T000000Z", "回退不新建版本键");
  assert.deepEqual(JSON.parse(payload.BEST_IPS_VERSION_INDEX), previousVersionIndex);
  assert.deepEqual(JSON.parse(payload.BEST_IPS_EXPIRED_VERSIONS), []);
  assert.equal(payload.BEST_IPS_20260603T000000Z, undefined);
  assert.deepEqual(JSON.parse(payload.BEST_IPS_TREND), previousTrend, "回退不追加趋势");
});

test("P-01 复审: 旧池回退但旧 STATUS 无可解析成功时间戳时 updatedAt 留 null，不冒充新鲜", async () => {
  const previousBestIps = [{ address: "9.9.9.9", port: 443, name: "旧节点" }];
  for (const previousStatus of [null, { updatedAt: "不是时间", lastSuccessfulRefreshAt: "also-bad", consecutiveFallbacks: 1 }]) {
    const payload = await buildUpdatePayload({
      nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
      manualText: "1.1.1.1",
      remoteSources: [],
      previousBestIps,
      previousStatus,
      previousVersionIndex: ["BEST_IPS_20260602T000000Z"],
      previousTrend: [],
      checkOne: async () => null,
      downloadSpeedImpl: async () => null,
      now: new Date("2026-06-03T00:00:00.000Z"),
    });
    const status = JSON.parse(payload.STATUS);
    assert.equal(status.protectedByPrevious, true);
    assert.equal(status.updatedAt, null, "无既往成功时间时不得拿本轮时间冒充新鲜（/health 应 503、/status 应 missing）");
    assert.equal(status.lastSuccessfulRefreshAt, null);
    assert.equal(payload.LAST_RUN_OK, "false");
    assert.deepEqual(JSON.parse(payload.BEST_IPS), previousBestIps);
  }
});

test("P-01 复审: 回退且无有效旧版本索引时不造今日新版本键，索引与 latest 清空", async () => {
  const previousBestIps = [{ address: "9.9.9.9", port: 443, name: "旧节点" }];
  for (const previousVersionIndex of [null, [123, null, ""]]) {
    const payload = await buildUpdatePayload({
      nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
      manualText: "1.1.1.1",
      remoteSources: [],
      previousBestIps,
      previousStatus: {
        consecutiveFallbacks: 0,
        lastSuccessfulRefreshAt: "2026-06-02T00:00:00.000Z",
        updatedAt: "2026-06-02T00:00:00.000Z",
        available: 1,
      },
      previousVersionIndex,
      previousTrend: [],
      checkOne: async () => null,
      downloadSpeedImpl: async () => null,
      now: new Date("2026-06-03T00:00:00.000Z"),
    });
    const status = JSON.parse(payload.STATUS);
    assert.equal(status.protectedByPrevious, true);
    assert.equal(status.updatedAt, "2026-06-02T00:00:00.000Z");
    assert.equal(payload.BEST_IPS_LATEST_VERSION, "", "无有效版本索引、没有写新版本键时 latest 不得指向假新版");
    assert.deepEqual(JSON.parse(payload.BEST_IPS_VERSION_INDEX), []);
    assert.deepEqual(JSON.parse(payload.BEST_IPS_EXPIRED_VERSIONS), []);
    assert.equal(payload.BEST_IPS_20260603T000000Z, undefined, "不得把降级旧池写成今日新版本");
    assert.deepEqual(JSON.parse(payload.BEST_IPS), previousBestIps);
    assert.deepEqual(JSON.parse(payload.BEST_IPS_LAST), previousBestIps, "LAST 别名仍是旧池（非时间戳版本）");
  }
});


const TRACE = "fl=1\nh=example.com\ncolo=LAX\n";
function finishedMeasurement() {
  const mk = (network, asn) => ({
    probe: { network, asn, city: "X" },
    result: { status: "finished", statusCode: 200, rawBody: TRACE, timings: { total: 500, tcp: 120 } },
  });
  return {
    status: "finished",
    results: [mk("Chinanet", 4134), mk("China Unicom", 4837), mk("China Mobile", 9808)],
  };
}

test("P-02/P-06: china-probe 整轮创建全失败判 failed，不推进游标/lastRunAt，不覆盖反馈", async () => {
  const oldLastRunAt = "2026-12-07T10:00:00.000Z";
  const kvData = new Map([
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.1", port: 443 },
      { address: "1.1.1.2", port: 443 },
      { address: "1.1.1.3", port: 443 },
    ])],
    ["CN_PROBE_STATE", JSON.stringify({ cursor: 1, lastRunAt: oldLastRunAt, verified: { all: 1, CT: 1, CU: 1, CM: 1 } })],
  ]);
  const fetchImpl = makeScriptKvFetch(kvData, async () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }));
  const result = await runChinaProbe({
    kv: KV,
    fetchImpl,
    now: new Date("2026-12-07T12:00:00.000Z"),
    budget: 60,
    minGapMs: 0,
  });
  assert.equal(result.failed, true);
  assert.equal(result.failureReason, "all-create-failed");
  assert.ok(result.tested > 0);
  assert.ok(result.createFailures > 0);
  assert.equal(result.results, 0);
  const state = JSON.parse(kvData.get("CN_PROBE_STATE"));
  assert.equal(state.cursor, 1, "失败轮游标不推进");
  assert.equal(state.lastRunAt, oldLastRunAt, "失败轮不刷 lastRunAt");
  assert.equal(state.failed, true);
  assert.equal(state.failureReason, "all-create-failed");
  assert.equal(kvData.has("CN_PROBE_FEEDBACK"), false, "零结果轮不写反馈（旧反馈不被空覆盖）");
});

test("P-02: china-probe 部分成功后限流，整轮仍判 failed 且游标不推进（反馈照常写入）", async () => {
  const oldLastRunAt = "2026-12-07T10:00:00.000Z";
  const kvData = new Map([
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.1", port: 443 },
      { address: "1.1.1.2", port: 443 },
      { address: "1.1.1.3", port: 443 },
    ])],
    ["CN_PROBE_STATE", JSON.stringify({ cursor: 2, lastRunAt: oldLastRunAt })],
  ]);
  let posts = 0;
  const fetchImpl = makeScriptKvFetch(kvData, async (url, init = {}) => {
    if (init.method === "POST") {
      posts += 1;
      if (posts === 1) return new Response(JSON.stringify({ id: "m1", probesCount: 3 }), { status: 202 });
      return new Response("", { status: 429 });
    }
    return new Response(JSON.stringify(finishedMeasurement()), { status: 200 });
  });
  const result = await runChinaProbe({
    kv: KV,
    fetchImpl,
    now: new Date("2026-12-07T12:00:00.000Z"),
    budget: 60,
    concurrency: 1,
    minGapMs: 0,
  });
  assert.equal(result.failed, true, "任一限流整轮判失败");
  assert.equal(result.failureReason, "rate-limited");
  assert.ok(result.results > 0, "已测结果仍计数");
  const state = JSON.parse(kvData.get("CN_PROBE_STATE"));
  assert.equal(state.cursor, 2);
  assert.equal(state.lastRunAt, oldLastRunAt);
  assert.equal(kvData.has("CN_PROBE_FEEDBACK"), true, "部分成功结果照常写入反馈");
});

test("P-02 复审: 创建/等待成功但零条有效 entry（空 results / 全被忽略）判 failed 并冻结游标", async () => {
  const scenarios = [
    { name: "empty-results", measurement: { status: "finished", results: [] } },
    {
      name: "all-ignored",
      measurement: {
        status: "finished",
        results: [4134, 4837, 9808].map((asn) => ({
          probe: { network: "?", asn, city: "X" },
          result: { status: "failed", rawOutput: "The measurement timed out while waiting for probes", statusCode: 0, timings: {} },
        })),
      },
    },
  ];
  for (const scenario of scenarios) {
    const oldLastRunAt = "2026-12-07T10:00:00.000Z";
    const kvData = new Map([
      ["BEST_IPS", JSON.stringify([
        { address: "1.1.1.1", port: 443 },
        { address: "1.1.1.2", port: 443 },
        { address: "1.1.1.3", port: 443 },
      ])],
      ["CN_PROBE_STATE", JSON.stringify({ cursor: 1, lastRunAt: oldLastRunAt })],
    ]);
    const fetchImpl = makeScriptKvFetch(kvData, async (url, init = {}) => {
      if (init.method === "POST") return new Response(JSON.stringify({ id: "m1", probesCount: 3 }), { status: 202 });
      return new Response(JSON.stringify(scenario.measurement), { status: 200 });
    });
    const result = await runChinaProbe({
      kv: KV,
      fetchImpl,
      now: new Date("2026-12-07T12:00:00.000Z"),
      budget: 60,
      minGapMs: 0,
    });
    assert.equal(result.failed, true, `${scenario.name}: 测过目标但零条有效 entry 应判失败`);
    assert.equal(result.failureReason, "zero-result", scenario.name);
    assert.equal(result.results, 0, scenario.name);
    assert.equal(result.createFailures, 0, scenario.name);
    assert.equal(result.waitFailures, 0, scenario.name);
    const state = JSON.parse(kvData.get("CN_PROBE_STATE"));
    assert.equal(state.cursor, 1, `${scenario.name}: 零有效结果轮游标不推进`);
    assert.equal(state.lastRunAt, oldLastRunAt, `${scenario.name}: 零有效结果轮不刷 lastRunAt`);
    assert.equal(kvData.has("CN_PROBE_FEEDBACK"), false, `${scenario.name}: 零有效结果轮不写反馈`);
  }
});

test("P-03: china-host 全失败时旧健康标 stale、checkedAt 不变、判 failed", async () => {
  const previousHealth = {
    checkedAt: "2026-12-19T00:00:00.000Z",
    config: { rotate: false, hosts: ["1.my.cc"] },
    hosts: { "1.my.cc": { CT: [{ at: "2026-12-19T00:00:00.000Z", ok: true, colo: "HKG", ms: 500, error: null }] } },
  };
  const kvData = new Map([
    ["CN_HOST_HEALTH", JSON.stringify(previousHealth)],
    ["CN_VERIFIED", JSON.stringify({ all: [{ address: "9.9.9.9", port: 443, rtt: 100 }], CT: [], CU: [], CM: [] })],
  ]);
  const fetchImpl = makeScriptKvFetch(kvData, async () => new Response(JSON.stringify({ error: { message: "Forbidden" } }), { status: 403 }));
  const result = await runHostCheck({
    kv: KV,
    env: { CHECK_HOSTS: "1.my.cc" },
    fetchImpl,
    now: new Date("2026-12-20T00:00:00.000Z"),
    comboTop: 5,
    pollMs: 1,
  });
  assert.equal(result.failed, true);
  assert.equal(result.failureReason, "all-measurements-failed");
  const health = JSON.parse(kvData.get("CN_HOST_HEALTH"));
  assert.equal(health.stale, true);
  assert.equal(health.checkedAt, "2026-12-19T00:00:00.000Z", "checkedAt 停在上次成功时间");
  assert.equal(health.lastAttemptAt, "2026-12-20T00:00:00.000Z");
  assert.equal(health.lastError, "all-measurements-failed");
  assert.ok(health.hosts["1.my.cc"]?.CT?.length >= 1, "旧历史保留，仅标过期");
});

test("P-03: hostAlertDecision 快照缺列表按 0 算并告警；快照充足不报问题", () => {
  const summary = [{ host: "1.my.cc", blockedIsps: [] }];
  const missing = hostAlertDecision({ summary, snapshot: null, previous: null, now: Date.now() });
  assert.equal(missing.hasProblem, true, "无快照不能静默当恢复");
  assert.match(missing.text, /不足/);
  const ten = Array.from({ length: 10 }, () => ({ address: "1.1.1.1" }));
  const healthy = hostAlertDecision({ summary, snapshot: { CT: ten, CU: ten, CM: ten }, previous: null, now: Date.now() });
  assert.equal(healthy.hasProblem, false);
});

function statusEnv(values) {
  return {
    STATUS_NOW: "2026-12-20T12:00:00.000Z",
    SUB_KV: {
      async get(key) {
        return values[key] || null;
      },
    },
  };
}

test("P-37/P-04: /status STATUS 缺失报 missing 不报 ok；probe/host 过期可见；sources 只给计数", async () => {
  const missingRes = await handleStatus(new Request("https://example.com/status"), statusEnv({}));
  const missing = await missingRes.json();
  assert.equal(missing.status, "missing");
  assert.equal(missing.missing, true);
  assert.equal(missing.stale, true);
  assert.equal(missing.updatedAt, null);
  assert.equal(missing.ageSeconds, null);

  const res = await handleStatus(new Request("https://example.com/status"), statusEnv({
    STATUS: JSON.stringify({ updatedAt: "2026-12-20T11:00:00.000Z", available: 50, newAvailable: 50, sourceCount: 3, checked: 10 }),
    CN_PROBE_STATE: JSON.stringify({
      lastRunAt: "2026-12-19T00:00:00.000Z",
      tested: 3,
      results: 0,
      ok: 0,
      rateLimited: false,
      failed: true,
      failureReason: "all-create-failed",
    }),
    CN_HOST_HEALTH: JSON.stringify({
      checkedAt: "2026-12-19T00:00:00.000Z",
      stale: true,
      lastAttemptAt: "2026-12-20T11:00:00.000Z",
      lastError: "all-measurements-failed",
      config: { hosts: ["1.my.cc"], rotate: false },
      hosts: { "1.my.cc": { CT: [{ at: "2026-12-19T00:00:00.000Z", ok: true, colo: "HKG", ms: 100, error: null }] } },
    }),
    SOURCE_HEALTH: JSON.stringify([
      { name: "https://secret-source.example/list.txt", ok: true, candidates: 5 },
      { name: "x", ok: false, candidates: 0 },
    ]),
  }));
  const text = await res.text();
  const body = JSON.parse(text);
  assert.equal(body.status, "ok");
  assert.equal(body.cnProbe.failed, true);
  assert.equal(body.cnProbe.failureReason, "all-create-failed");
  assert.equal(body.cnProbe.stale, true);
  assert.equal(body.cnProbe.unhealthy, true, "36 小时 > 24 小时 unhealthy");
  assert.equal(body.cnHosts.expired, true);
  assert.equal(body.cnHosts.unhealthy, true);
  assert.equal(body.cnHosts.dataStale, true);
  assert.equal(body.cnHosts.lastError, "all-measurements-failed");
  assert.deepEqual(body.sources, { total: 2, ok: 1, failed: 1 });
  assert.ok(!text.includes("secret-source"), "源名可能是 URL，/status 不回显源名");
});

function healthEnv(values) {
  return {
    SUB_TOKEN: "secret-token",
    SUB_KV: {
      async get(key) {
        return values[key] || null;
      },
    },
  };
}

test("P-04/P-37: /health 要求 STATUS 新鲜，缺失/13 小时前返回 503，/full 给出新旧字段", async () => {
  const best = JSON.stringify([{ address: "1.1.1.1" }]);
  const fresh = await handleHealth(new Request("https://example.com/health"), healthEnv({
    BEST_IPS: best,
    STATUS: JSON.stringify({ updatedAt: new Date().toISOString(), available: 1 }),
  }));
  assert.equal(fresh.status, 200);
  assert.deepEqual(await fresh.json(), { ok: true });

  const missing = await handleHealth(new Request("https://example.com/health"), healthEnv({ BEST_IPS: best }));
  assert.equal(missing.status, 503);
  assert.deepEqual(await missing.json(), { ok: false });

  const staleStatus = JSON.stringify({ updatedAt: new Date(Date.now() - 13 * 3600 * 1000).toISOString(), available: 1 });
  const stale = await handleHealth(new Request("https://example.com/health"), healthEnv({ BEST_IPS: best, STATUS: staleStatus }));
  assert.equal(stale.status, 503);

  const full = await handleHealth(
    new Request("https://example.com/health/full", { headers: { Authorization: "Bearer secret-token" } }),
    healthEnv({ BEST_IPS: best, STATUS: staleStatus }),
  );
  assert.equal(full.status, 503);
  const fullBody = await full.json();
  assert.equal(fullBody.ok, false);
  assert.equal(fullBody.statusStale, true);
  assert.ok(typeof fullBody.statusAgeSeconds === "number" && fullBody.statusAgeSeconds > 12 * 3600);
});

test("Instinct终审 P-02: 空池无可测目标（tested=0）判 failed=no-targets，不刷 lastRunAt/游标", async () => {
  const oldLastRunAt = "2026-12-07T10:00:00.000Z";
  const kvData = new Map([
    ["BEST_IPS", JSON.stringify([])],
    ["CN_PENDING_IPS", JSON.stringify([])],
    ["CN_PROBE_STATE", JSON.stringify({ cursor: 3, lastRunAt: oldLastRunAt })],
  ]);
  let measurementPosts = 0;
  const fetchImpl = makeScriptKvFetch(kvData, async (url, init = {}) => {
    if (init.method === "POST") measurementPosts += 1;
    return new Response(JSON.stringify({ error: { message: "should not be called" } }), { status: 403 });
  });
  const result = await runChinaProbe({
    kv: KV,
    fetchImpl,
    now: new Date("2026-12-07T12:00:00.000Z"),
    budget: 60,
    minGapMs: 0,
  });
  assert.equal(result.tested, 0, "空池没有可测目标");
  assert.equal(result.results, 0);
  assert.equal(result.failed, true, "没有可测目标不得记为成功班次（漏跑不得变新鲜记录）");
  assert.equal(result.failureReason, "no-targets");
  assert.equal(measurementPosts, 0, "无目标时不应发起测量创建");
  const state = JSON.parse(kvData.get("CN_PROBE_STATE"));
  assert.equal(state.cursor, 3, "空目标轮游标不推进");
  assert.equal(state.lastRunAt, oldLastRunAt, "空目标轮不刷 lastRunAt");
  assert.equal(state.failed, true);
  assert.equal(state.failureReason, "no-targets");
  assert.equal(state.tested, 0);
});

test("Instinct终审 冷启动空产物: 无旧池且过审 0 时不生成新版本、不刷 updatedAt，/status 不报 ok", async () => {
  for (const previousBestIps of [[], null]) {
    const payload = await buildUpdatePayload({
      nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
      manualText: "",
      remoteSources: [],
      previousBestIps,
      previousStatus: {},
      previousVersionIndex: [],
      previousTrend: [],
      checkOne: async () => null,
      downloadSpeedImpl: async () => null,
      now: new Date("2026-06-03T00:00:00.000Z"),
    });
    const status = JSON.parse(payload.STATUS);
    assert.equal(status.available, 0, "冷启动空池");
    assert.equal(status.verifiedAvailable, 0);
    assert.equal(payload.LAST_RUN_OK, "false", "空产物不是成功班次");
    assert.equal(status.updatedAt, null, "无旧池成功时间时 updatedAt 不得刷成 now");
    assert.equal(status.lastSuccessfulRefreshAt, null);
    assert.match(String(status.lastError || ""), /可用节点为 0/, "空产物须给出错误口径");
    assert.equal(payload.BEST_IPS_LATEST_VERSION, "", "空产物不得生成新版本键");
    assert.equal(payload.BEST_IPS_20260603T000000Z, undefined, "空产物不得写今日版本快照");
    assert.deepEqual(JSON.parse(payload.BEST_IPS_VERSION_INDEX), []);
    assert.deepEqual(JSON.parse(payload.BEST_IPS_TREND), [], "空产物不追加趋势");
    const res = await handleStatus(new Request("https://example.com/status"), statusEnv({ STATUS: payload.STATUS }));
    const body = await res.json();
    assert.notEqual(body.status, "ok", "LAST_RUN_OK=false + available=0 不得经 /status 报 ok");
  }
});

test("Instinct终审 /status: STATUS 新鲜但 available=0（无 lastError）也不报 ok", async () => {
  const res = await handleStatus(new Request("https://example.com/status"), statusEnv({
    STATUS: JSON.stringify({ updatedAt: "2026-12-20T11:00:00.000Z", available: 0, newAvailable: 0, sourceCount: 3, checked: 10 }),
  }));
  const body = await res.json();
  assert.equal(body.available, 0);
  assert.equal(body.status, "error", "空池不是健康态，status.js 层不得放行 ok");
});

test("final7 P-01: 失败轮旧版本快照键不进写入清单（空产物旧池缺失/旧池回退两种）", async () => {
  const oldKey = "BEST_IPS_20260602T000000Z";
  const scenarios = [
    { previousBestIps: null, manualText: "" },
    { previousBestIps: [{ address: "9.9.9.9", port: 443, name: "旧节点" }], manualText: "1.1.1.1" },
  ];
  for (const scenario of scenarios) {
    const payload = await buildUpdatePayload({
      nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
      manualText: scenario.manualText,
      remoteSources: [],
      previousBestIps: scenario.previousBestIps,
      previousStatus: {
        consecutiveFallbacks: 1,
        lastSuccessfulRefreshAt: "2026-06-02T00:00:00.000Z",
        updatedAt: "2026-06-02T00:00:00.000Z",
        available: 1,
      },
      previousVersionIndex: [oldKey],
      previousTrend: [],
      checkOne: async () => null,
      downloadSpeedImpl: async () => null,
      now: new Date("2026-06-03T00:00:00.000Z"),
    });
    assert.equal(payload.LAST_RUN_OK, "false", "失败轮不算成功");
    assert.equal(Object.hasOwn(payload, oldKey), false, "LAST_RUN_OK=false 时旧快照键不得出现在写入清单");
    assert.equal(payload.BEST_IPS_LATEST_VERSION, oldKey, "latest 仍指向未被覆写的旧快照");
    assert.deepEqual(JSON.parse(payload.BEST_IPS_VERSION_INDEX), [oldKey]);
    assert.deepEqual(JSON.parse(payload.BEST_IPS), scenario.previousBestIps ?? [], "当前池本体仍按原回退语义写入 BEST_IPS");
  }
});
