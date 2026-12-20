import test from "node:test";
import assert from "node:assert/strict";
import { buildUpdatePayload } from "../scripts/update-kv.js";
import { runChinaProbe } from "../scripts/china-probe.js";
import { SCRIPT_KV as KV, makeScriptKvFetch } from "./helpers/script-fakes.js";

// PR1 all 单回归（Issue #7）：版本索引垃圾值不得当有效键；Globalping fresh=0 有手机记录不得推进游标。

const NOW = new Date("2026-06-03T00:00:00.000Z");
const VALID_OLD = "BEST_IPS_20260602T000000Z";

function basePayload(previousVersionIndex, overrides = {}) {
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
    ...overrides,
  });
}

test("P-01 all: 版本索引垃圾值 ['oops'] 不得当有效键（回退 + 正常路径）", async () => {
  const mixed = await basePayload(["oops", VALID_OLD]);
  assert.equal(mixed.BEST_IPS_LATEST_VERSION, VALID_OLD, "垃圾值排第一也不得顶替有效键");
  assert.equal(mixed.oops, undefined, "不得写出垃圾 KV 键 oops");
  assert.deepEqual(JSON.parse(mixed.BEST_IPS_VERSION_INDEX), [VALID_OLD]);

  const garbageOnly = await basePayload(["oops", "BEST_IPS_20261303T000000Z", "", 42]);
  assert.equal(garbageOnly.BEST_IPS_LATEST_VERSION, "", "全垃圾索引按无索引处理，latest 清空");
  assert.equal(garbageOnly.oops, undefined);
  assert.deepEqual(JSON.parse(garbageOnly.BEST_IPS_VERSION_INDEX), [], "索引整体过滤为空");

  const normal = await basePayload(["oops", VALID_OLD], { previousBestIps: [], previousStatus: null });
  const index = JSON.parse(normal.BEST_IPS_VERSION_INDEX);
  assert.equal(index[0], "BEST_IPS_20260603T000000Z");
  assert.ok(!index.includes("oops"), "正常路径建索引同样剔除垃圾值");
  assert.ok(index.includes(VALID_OLD));
  assert.equal(normal.oops, undefined);
});

test("P-01 calendar: Feb 31 与非闰年 Feb 29 不得当有效键，闰年 Feb 29 可用（回退 + 正常）", async () => {
  const invalid = ["BEST_IPS_20260231T000000Z", "BEST_IPS_20260229T000000Z", "BEST_IPS_20260431T000000Z"];
  const leap = "BEST_IPS_20240229T000000Z";
  const fallback = await basePayload([...invalid, leap]);
  assert.equal(fallback.BEST_IPS_LATEST_VERSION, leap, "无效日历日期不得顶替闰年 Feb 29 有效键");
  assert.deepEqual(JSON.parse(fallback.BEST_IPS_VERSION_INDEX), [leap]);
  assert.equal(fallback[leap], undefined, "回退轮闰年有效键只作 latest/索引指针，不覆写旧快照（final7 P-01）");
  for (const key of invalid) assert.equal(fallback[key], undefined, `不得写出无效版本键 ${key}`);

  const invalidOnly = await basePayload(invalid);
  assert.equal(invalidOnly.BEST_IPS_LATEST_VERSION, "", "全为无效日历日期按无索引处理，latest 清空");
  assert.deepEqual(JSON.parse(invalidOnly.BEST_IPS_VERSION_INDEX), []);
  for (const key of invalid) assert.equal(invalidOnly[key], undefined, `不得写出无效版本键 ${key}`);

  const normal = await basePayload([...invalid, leap], { previousBestIps: [], previousStatus: null });
  const index = JSON.parse(normal.BEST_IPS_VERSION_INDEX);
  assert.equal(index[0], "BEST_IPS_20260603T000000Z");
  assert.ok(index.includes(leap), "正常路径保留闰年 Feb 29");
  assert.ok(normal.BEST_IPS_20260603T000000Z, "正常轮仍写出今日新版本快照");
  for (const key of invalid) assert.ok(!index.includes(key), `正常路径剔除 ${key}`);
});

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
  const fetchImpl = makeScriptKvFetch(kvData, async (url, init = {}) => {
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
