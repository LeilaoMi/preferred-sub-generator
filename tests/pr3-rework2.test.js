import test from "node:test";
import assert from "node:assert/strict";
import { handleBest } from "../src/api/best.js";
import { handleSub } from "../src/api/sub.js";
import { handleCnVerified } from "../src/api/cn-verified-endpoint.js";
import { applySnapshotFallback, buildVerifiedSnapshot, snapshotList } from "../src/api/cn-verified.js";
import { scoreForIpPort, scoreForNode, summarizeIpScores } from "../src/api/ip-feedback.js";
import { fetchCommunityPool, pickTargets } from "../scripts/china-probe.js";
import { pickComboTargets } from "../scripts/china-host-check.js";

const NOW = Date.parse("2026-12-20T00:00:00Z");
const at = new Date(NOW).toISOString();

function mapKv(entries = []) {
  const data = new Map(entries);
  return { async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); } };
}
function subEnv(entries, extra = {}) {
  return {
    SUB_KV: mapKv(entries), SUB_TOKEN: "secret-token", SUB_READ_TOKEN: "read-token",
    VLESS_UUID: "11111111-1111-4111-8111-111111111111", VLESS_SNI: "example.com", VLESS_HOST: "example.com",
    VLESS_PATH: "/ws", VLESS_PORT: "443", VLESS_TYPE: "ws", VLESS_SECURITY: "tls", ...extra,
  };
}
const authReq = (path) => new Request(`https://example.com${path}`, { headers: { Authorization: "Bearer read-token" } });
const fb = (address, colo, extra = {}) => ({ at, address, port: 443, rtt: 50, ok: true, colo, region: "CN-CT", clientHash: "h", ...extra });

test("P-21 scores never mix ports for same IP; portless legacy is fallback only", () => {
  const addr = "9.9.9.9";
  const scores = summarizeIpScores([
    { at, address: addr, port: 8443, rtt: 40, ok: true, colo: "LAX" },
    { at, address: addr, port: 443, rtt: 180, ok: true, colo: "HKG" },
    { at, address: addr, port: 2053, rtt: null, ok: false },
  ], { now: NOW });
  assert.equal(scores.size, 3);
  assert.equal(scoreForIpPort(scores, addr, 8443).rtt, 40);
  assert.equal(scoreForIpPort(scores, addr, 443).rtt, 180);
  assert.equal(scoreForNode(scores, { address: addr, port: 8443 }).colo, "LAX");
  assert.equal(scoreForNode(scores, { address: addr, port: 2053 }).unreachable, true);
  assert.equal(scoreForNode(scores, { address: addr, port: 2087 }), undefined);

  const legacy = summarizeIpScores([{ at, address: addr, rtt: 55, ok: true }]);
  assert.equal(scoreForNode(legacy, { address: addr, port: 443 }).rtt, 55);
  const mixed = summarizeIpScores([
    { at, address: addr, rtt: 55, ok: true },
    { at, address: addr, port: 443, rtt: 180, ok: true },
  ]);
  assert.equal(scoreForNode(mixed, { address: addr, port: 443 }).rtt, 180);
  assert.equal(scoreForNode(mixed, { address: addr, port: 8443 }).rtt, 55);
});

test("P-21 snapshot keeps measured port; snapshot fallback treats same IP different port as different node", () => {
  const addr = "9.9.9.9";
  const entries = [{ at, address: addr, port: 8443, rtt: 40, ok: true, colo: "LAX", region: "CN-CU" }];
  const snap = buildVerifiedSnapshot(entries, [{ address: addr, port: 443 }], { now: NOW });
  assert.equal(snap.all[0].port, 8443);
  assert.equal(snap.CU[0].port, 8443);

  const fbResult = applySnapshotFallback(
    [{ address: addr, port: 443, name: addr }],
    new Map(),
    [{ address: addr, port: 8443, rtt: 40, colo: "LAX" }],
  );
  assert.deepEqual(fbResult.nodes.map((n) => n.port), [443, 8443]);
  assert.equal(scoreForNode(fbResult.scores, { address: addr, port: 443 }), undefined);
  assert.equal(scoreForNode(fbResult.scores, { address: addr, port: 8443 }).stale, true);
});

test("P-21 combo and probe targets dedup by IP+port", () => {
  const snap = {
    all: [{ address: "1.2.3.4", port: 443 }, { address: "1.2.3.4", port: 8443 }],
    CT: [{ address: "1.2.3.4", port: 443 }], CU: [], CM: [],
  };
  assert.deepEqual(pickComboTargets(snap, 2), [
    { address: "1.2.3.4", port: 443 },
    { address: "1.2.3.4", port: 8443 },
  ]);
  const { targets } = pickTargets(
    [{ address: "1.2.3.4", port: 443 }, { address: "1.2.3.4", port: 8443 }],
    [], 0, 2, { now: NOW },
  );
  assert.deepEqual(targets.map((t) => t.port), [443, 8443]);
});

test("P-21 combo feedback rebuilds snapshot on measured port and never decorates other port in /best or /sub", async () => {
  const addr = "9.9.9.9";
  const feedback = [{ at, address: addr, port: 8443, rtt: 40, ok: true, colo: "LAX", region: "CN-CU", clientHash: "globalping-https" }];
  const snap = buildVerifiedSnapshot(feedback, [{ address: addr, port: 443 }], { now: NOW });
  assert.equal(snap.all[0].address, addr);
  assert.equal(snap.all[0].port, 8443);

  const entries443 = [
    ["BEST_IPS", JSON.stringify([{ address: addr, port: 443, colo: "LAX" }])],
    ["IP_FEEDBACK", JSON.stringify(feedback)],
    ["CN_PROBE_FEEDBACK", JSON.stringify(feedback)],
  ];
  const best = await handleBest(authReq("/best?n=1"), subEnv(entries443));
  assert.equal(best.status, 200);
  const bestBody = await best.json();
  assert.equal(bestBody.measured, 0);
  assert.equal(bestBody.nodes[0].userRtt, undefined);

  const sub = await handleSub(authReq("/sub?type=vless"), subEnv(entries443));
  assert.equal(sub.status, 200);
  assert.match(await sub.text(), /9\.9\.9\.9:443/);

  const subSnap = await handleSub(authReq("/sub?type=vless"), subEnv([
    ["BEST_IPS", "[]"],
    ["CN_VERIFIED", JSON.stringify(snap)],
  ]));
  assert.equal(subSnap.status, 200);
  const snapText = await subSnap.text();
  assert.match(snapText, /9\.9\.9\.9:8443/);
  assert.match(decodeURIComponent(snapText), /快照/);
});

test("P-08 expired CT list cannot resurrect across publish -> import -> stored snapshot", async () => {
  const fresh = new Date(NOW).toISOString();
  const old = new Date(NOW - 8 * 86400000).toISOString();
  const stored = {
    updatedAt: fresh, allAt: fresh,
    all: [{ address: "1.1.1.1", port: 443, rtt: 50, colo: "LAX", successRate: 1 }],
    CTAt: old, CT: [{ address: "2.2.2.2", port: 443, rtt: 40, colo: "HKG", successRate: 1 }],
    CUAt: fresh, CU: [{ address: "3.3.3.3", port: 443, rtt: 60, colo: "NRT", successRate: 1 }],
    CMAt: fresh, CM: [],
  };
  const env = { SUB_KV: mapKv([["CN_VERIFIED", JSON.stringify(stored)], ["CN_PROBE_STATE", JSON.stringify({ publicVerified: true })]]) };
  const res = await handleCnVerified(new Request("https://x/cn-verified"), env);
  assert.equal(res.status, 200);
  const published = await res.json();
  assert.deepEqual(published.CT, []);
  assert.equal(published.CTAt, old);
  assert.equal(published.all.length, 1);
  assert.equal(published.CU.length, 1);
  assert.equal(published.CUAt, fresh);

  const pool = await fetchCommunityPool("https://publisher/cn-verified", {
    fetchImpl: async () => ({ ok: true, json: async () => published }),
  });
  assert.deepEqual(snapshotList(pool, "CT", { now: NOW }), []);
  assert.equal(snapshotList(pool, "CU", { now: NOW }).length, 1);

  // 发布方原文仍带着 8 天前的 CT 名单、updatedAt 却很新时：导入保留时间戳，存下后按名单年龄过期，不复活
  const direct = await fetchCommunityPool("https://publisher/cn-verified", {
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ updatedAt: fresh, allAt: fresh, all: stored.all, CTAt: old, CT: stored.CT, CUAt: fresh, CU: stored.CU, CMAt: fresh, CM: [] }),
    }),
  });
  assert.equal(direct.CT.length, 1);
  assert.equal(direct.CTAt, old);
  assert.deepEqual(snapshotList(direct, "CT", { now: NOW }), []);
  assert.equal(snapshotList(direct, "CU", { now: NOW }).length, 1);
});

test("P-22 landing constrains mode=sample and /sub rank=off; no landing keeps full pool", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "HKG" }, { address: "1.1.1.2", port: 443, colo: "LAX" }])],
    ["IP_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG"), fb("1.1.1.2", "LAX")])],
    ["CN_PROBE_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG"), fb("1.1.1.2", "LAX")])],
  ];
  const landed = await handleSub(authReq("/sub?type=vless&mode=sample&n=10"), subEnv(entries, { SUB_LANDING: "US" }));
  assert.equal(landed.status, 200);
  const landedText = await landed.text();
  assert.match(landedText, /1\.1\.1\.2/);
  assert.doesNotMatch(landedText, /1\.1\.1\.1/);

  const open = await handleSub(authReq("/sub?type=vless&mode=sample&n=10"), subEnv(entries));
  assert.equal(open.status, 200);
  const openText = await open.text();
  assert.match(openText, /1\.1\.1\.1/);
  assert.match(openText, /1\.1\.1\.2/);

  const rankOff = await handleSub(authReq("/sub?type=vless&rank=off"), subEnv(entries, { SUB_LANDING: "US" }));
  assert.equal(rankOff.status, 200);
  const rankOffText = await rankOff.text();
  assert.match(rankOffText, /1\.1\.1\.2/);
  assert.doesNotMatch(rankOffText, /1\.1\.1\.1/);

  const rankOffOpen = await handleSub(authReq("/sub?type=vless&rank=off"), subEnv(entries));
  assert.equal(rankOffOpen.status, 200);
  assert.match(await rankOffOpen.text(), /1\.1\.1\.1/);
});

test("P-22 landing-on sample with no proven node is explicit 503, and ip6 cannot rescue empty or append unproven v6", async () => {
  const base = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "HKG" }])],
    ["IP_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG")])],
    ["CN_PROBE_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG")])],
  ];
  const unprovenV6 = [...base, ["BEST_IPS_V6", JSON.stringify([{ address: "2400:cb00::9", port: 443 }])]];
  const sample = await handleSub(authReq("/sub?type=vless&mode=sample&ip6=1"), subEnv(unprovenV6, { SUB_LANDING: "US" }));
  assert.equal(sample.status, 503);
  assert.match(await sample.text(), /NO_AVAILABLE_NODES/);

  const provenV6 = [...base, ["BEST_IPS_V6", JSON.stringify([{ address: "2400:cb00::9", port: 443, colo: "LAX" }])]];
  const rescued = await handleSub(authReq("/sub?type=vless&ip6=1"), subEnv(provenV6, { SUB_LANDING: "US" }));
  assert.equal(rescued.status, 200);
  assert.match(await rescued.text(), /2400:cb00::9/);
});

test("P-22 unproven pinned survives landing; proven off-landing pinned does not", async () => {
  const pinned = [{ address: "1.1.1.9", port: 443, source: "edge-manual" }];
  const unproven = await handleSub(authReq("/sub?type=vless"), subEnv([
    ["BEST_IPS", JSON.stringify(pinned)],
  ], { SUB_LANDING: "US" }));
  assert.equal(unproven.status, 200);
  assert.match(await unproven.text(), /1\.1\.1\.9/);

  const provenOff = await handleSub(authReq("/sub?type=vless"), subEnv([
    ["BEST_IPS", JSON.stringify(pinned)],
    ["IP_FEEDBACK", JSON.stringify([fb("1.1.1.9", "HKG")])],
    ["CN_PROBE_FEEDBACK", JSON.stringify([fb("1.1.1.9", "HKG")])],
  ], { SUB_LANDING: "US" }));
  assert.equal(provenOff.status, 503);
  assert.match(await provenOff.text(), /NO_AVAILABLE_NODES/);
});
