import test from "node:test";
import assert from "node:assert/strict";
import { buildUpdatePayload } from "../scripts/update-kv.js";
import { runChinaProbe } from "../scripts/china-probe.js";

// PR1 all 单回归（Issue #7）：版本索引垃圾值不得当有效键；Globalping fresh=0 有手机记录不得推进游标。

const NOW = new Date("2026-06-03T00:00:00.000Z");
const VALID_OLD = "BEST_IPS_20260602T000000Z";

async function fallbackPayload(previousVersionIndex) {
  return buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: "1.1.1.1",
    remoteSources: [],
    previousBestIps: [{ address: "9.9.9.9", port: 443, name: "旧节点" }],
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
    now: NOW,
  });
}

test("P-01 all: 版本索引垃圾值 ['oops'] 不得当有效键（回退 + 正常路径）", async () => {
  const mixed = await fallbackPayload(["oops", VALID_OLD]);
  assert.equal(mixed.BEST_IPS_LATEST_VERSION, VALID_OLD, "垃圾值排第一也不得顶替有效键");
  assert.equal(mixed.oops, undefined, "不得写出垃圾 KV 键 oops");
  assert.deepEqual(JSON.parse(mixed.BEST_IPS_VERSION_INDEX), [VALID_OLD]);

  const garbageOnly = await fallbackPayload(["oops", "BEST_IPS_20261303T000000Z", "", 42]);
  assert.equal(garbageOnly.BEST_IPS_LATEST_VERSION, "", "全垃圾索引按无索引处理，latest 清空");
  assert.equal(garbageOnly.oops, undefined);
  assert.deepEqual(JSON.parse(garbageOnly.BEST_IPS_VERSION_INDEX), [], "索引整体过滤为空");

  const normal = await buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: "1.1.1.1",
    remoteSources: [],
    previousBestIps: [],
    previousStatus: null,
    previousVersionIndex: ["oops", VALID_OLD],
    previousTrend: [],
    checkOne: async () => null,
    downloadSpeedImpl: async () => null,
    now: NOW,
  });
  const index = JSON.parse(normal.BEST_IPS_VERSION_INDEX);
  assert.equal(index[0], "BEST_IPS_20260603T000000Z");
  assert.ok(!index.includes("oops"), "正常路径建索引同样剔除垃圾值");
  assert.ok(index.includes(VALID_OLD));
  assert.equal(normal.oops, undefined);
});

const KV = { accountId: "a", namespaceId: "n", apiToken: "t" };

function makeFetch(kvData, gp) {
  return async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith("https://api.cloudflare.com")) {
      const key = decodeURIComponent(u.split("/values/")[1]);
      if (init.method === "PUT") {
        kvData.set(key, init.body);
        return new Response("", { status: 200 });
      }
      return kvData.has(key) ? new Response(kvData.get(key), { status: 200 }) : new Response("", { status: 404 });
    }
    if (u.includes("/limits")) return new Response("{}", { status: 500 });
    return gp(u, init);
  };
}

test("P-02 all: Globalping fresh=0 但手机端有新记录，仍判 failed 且不推进游标（反馈照常写入）", async () => {
  const oldLastRunAt = "2026-12-07T10:00:00.000Z";
  const kvData = new Map([
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.1", port: 443 },
      { address: "1.1.1.2", port: 443 },
      { address: "1.1.1.3", port: 443 },
    ])],
    ["CN_PROBE_STATE", JSON.stringify({ cursor: 1, lastRunAt: oldLastRunAt })],
  ]);
  const phonePayload = {
    egress_cn: true,
    carrier: "CT",
    network_type: "wifi",
    egress_hash: "phonehash123456",
    updated: "2026-12-07T11:00:00.000Z",
    ips: [{ ip: "5.5.5.5", carrier: "CT", latency_ms: 66, measured_at: "2026-12-07T11:00:00.000Z", port: 443, colo: "LAX" }],
  };
  const fetchImpl = makeFetch(kvData, async (url, init = {}) => {
    if (String(url).includes("phone.example")) return new Response(JSON.stringify(phonePayload), { status: 200 });
    if (init.method === "POST") return new Response(JSON.stringify({ id: "m1", probesCount: 3 }), { status: 202 });
    return new Response(JSON.stringify({ status: "finished", results: [] }), { status: 200 });
  });
  const result = await runChinaProbe({
    kv: KV,
    fetchImpl,
    now: new Date("2026-12-07T12:00:00.000Z"),
    budget: 60,
    minGapMs: 0,
    phoneUrl: "https://phone.example/results.json",
  });
  assert.equal(result.failed, true, "Globalping 零结果整轮判失败，手机记录不豁免");
  assert.equal(result.failureReason, "zero-result");
  assert.equal(result.results, 0);
  assert.equal(result.createFailures, 0);
  const state = JSON.parse(kvData.get("CN_PROBE_STATE"));
  assert.equal(state.cursor, 1, "游标不推进");
  assert.equal(state.lastRunAt, oldLastRunAt, "lastRunAt 不刷新");
  const feedback = JSON.parse(kvData.get("CN_PROBE_FEEDBACK"));
  assert.ok(feedback.some((e) => e.address === "5.5.5.5" && e.ok === true), "手机记录仍照常写入反馈");
});
