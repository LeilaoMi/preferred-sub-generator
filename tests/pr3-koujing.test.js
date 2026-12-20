import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { handleBest } from "../src/api/best.js";
import { handleSub } from "../src/api/sub.js";
import { normalizeVersionKey, readBestIpVersions, readBestIpsVersion, shortVersionFromKey } from "../src/api/kv.js";
import { buildVerifiedSnapshot, mergeSnapshot, snapshotList } from "../src/api/cn-verified.js";
import { decorateMeasured, selectVerifiedNodes } from "../src/api/node-filter.js";
import { formatEdgeNodeName } from "../src/utils/colo.js";
import { DEFAULT_SNAPSHOT_KEEP, filterEdgeCandidates, isIPv6, retainedLocalFiles } from "../scripts/lib/candidates.js";
import { createHttp } from "../scripts/china-host-check.js";
import { MAX_CN_PROBE_ENTRIES, mergeEntries, pickTargets } from "../scripts/china-probe.js";
import { readKvValue, writeKvValue } from "../scripts/lib/kv.js";
import { insertFeedback, loadFeedback } from "../src/api/speedtest-db.js";
import { loadIpEntries, saveIpFeedback } from "../src/api/ip-feedback.js";
import { buildUpdatePayload } from "../scripts/update-kv.js";
import { installFakeCaches } from "./helpers/fakes.js";

// 本文件共享的小 fake：Map KV、慢读 KV（放大读-改-写竞态窗口）、只够 load 路径用的 D1 桩
function mapKv(entries = []) {
  const data = new Map(entries);
  return { _data: data, async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); } };
}
function delayedKv() {
  const data = new Map();
  return {
    _data: data,
    async get(k) { await new Promise((r) => setTimeout(r, 2)); return data.get(k) ?? null; },
    async put(k, v) { data.set(k, v); },
  };
}
function fakeD1(rows) {
  return {
    prepare() {
      return {
        async run() { return { success: true }; },
        bind(...args) {
          return {
            async all() { return { results: rows.filter((row) => row.created_at >= args[0]).slice(0, args[1]) }; },
            async run() { return { success: true }; },
          };
        },
      };
    },
  };
}
function subEnv(entries, extra = {}) {
  const kv = mapKv(entries);
  return {
    SUB_KV: kv, SUB_TOKEN: "secret-token", SUB_READ_TOKEN: "read-token",
    VLESS_UUID: "11111111-1111-4111-8111-111111111111", VLESS_SNI: "example.com", VLESS_HOST: "example.com",
    VLESS_PATH: "/ws", VLESS_PORT: "443", VLESS_TYPE: "ws", VLESS_SECURITY: "tls", ...extra,
  };
}
const authReq = (path) => new Request(`https://example.com${path}`, { headers: { Authorization: "Bearer read-token" } });
const edgeReq = () => new Request("https://example.com/sub?host=example.com&uuid=00000000-0000-4000-8000-000000000000", { headers: { "User-Agent": "edgetunnel/2.3.1" } });
const decodeBase64 = async (res) => Buffer.from(await res.text(), "base64").toString("utf8");

test("P-21 createHttp passes combo target port into measurementOptions; omitted without a valid port", async () => {
  const bodies = [];
  const fetchImpl = async (url, opts) => { bodies.push(JSON.parse(opts.body)); return { ok: true, status: 200, json: async () => ({ id: "m1" }) }; };
  assert.deepEqual(await createHttp({ target: "1.2.3.4", host: "x.example", locations: [], fetchImpl, token: "", port: 8443 }), { id: "m1" });
  assert.equal(bodies[0].measurementOptions.port, 8443);
  await createHttp({ target: "x.example", host: "x.example", locations: [], fetchImpl, token: "" });
  assert.equal("port" in bodies[1].measurementOptions, false);
  await createHttp({ target: "5.6.7.8", host: "", locations: [], fetchImpl, token: "", port: "abc" });
  assert.equal("port" in bodies[2].measurementOptions, false);
});

test("P-20 snapshotList treats missing/invalid stamps as expired; legacy valid updatedAt still works", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const items = [{ address: "1.1.1.1", rtt: 10 }];
  assert.deepEqual(snapshotList({ all: items }, "all", { now }), []);
  assert.deepEqual(snapshotList({ updatedAt: "x", all: items }, "all", { now }), []);
  assert.deepEqual(snapshotList({ updatedAt: "2026-12-19T00:00:00.000Z", all: items }, "all", { now }), items);
  assert.deepEqual(snapshotList({ updatedAt: "2026-12-19T00:00:00.000Z", allAt: "2026-12-01T00:00:00.000Z", all: items }, "all", { now }), []);
  const built = buildVerifiedSnapshot([], [], { now });
  assert.equal(built.allAt, "2026-12-20T00:00:00.000Z");
  assert.equal(built.CUAt, built.allAt);
});

test("P-20 mergeSnapshot does not renew a retained old list with the merged updatedAt", () => {
  const oldAt = "2026-12-01T00:00:00.000Z";
  const freshAt = "2026-12-20T00:00:00.000Z";
  const oldItems = Array.from({ length: 10 }, (_, i) => ({ address: `1.1.1.${i + 1}`, rtt: 50 }));
  const merged = mergeSnapshot(
    { updatedAt: oldAt, allAt: oldAt, all: oldItems },
    { updatedAt: freshAt, all: [{ address: "9.9.9.9", rtt: 1 }] },
  );
  assert.equal(merged.allAt, oldAt);
  assert.equal(merged.all.length, 10);
  assert.deepEqual(snapshotList(merged, "all", { now: Date.parse(freshAt) }), []);
});

test("P-36 stale snapshot nodes are labelled snapshot, not measured", () => {
  const stale = decorateMeasured({ address: "1.1.1.1" }, { rtt: 42, colo: "LAX", stale: true });
  assert.equal(stale.userRttStale, true);
  const staleName = formatEdgeNodeName(stale, 0);
  assert.match(staleName, /快照/);
  assert.doesNotMatch(staleName, /实测/);
  const fresh = decorateMeasured({ address: "1.1.1.1" }, { rtt: 42, colo: "LAX" });
  assert.match(formatEdgeNodeName(fresh, 0), /实测/);
});

test("P-15 retainedLocalFiles keeps newest dated snapshots plus all undated files", () => {
  assert.equal(DEFAULT_SNAPSHOT_KEEP, 3);
  const names = ["2026-12-01.txt", "2026-12-05.txt", "2026-12-03.txt", "notes.txt", "2026-12-04.txt", "2026-12-02.txt", "extra.csv"];
  const { kept, dropped } = retainedLocalFiles(names);
  assert.deepEqual(kept, ["2026-12-03.txt", "2026-12-04.txt", "2026-12-05.txt", "extra.csv", "notes.txt"]);
  assert.deepEqual(dropped, ["2026-12-01.txt", "2026-12-02.txt"]);
  assert.deepEqual(retainedLocalFiles(names, 1).kept.filter((n) => n.startsWith("2026")), ["2026-12-05.txt"]);
});

test("P-17 filterEdgeCandidates drops non-public IP literals but keeps public IPs and hostnames", () => {
  const input = ["10.0.0.1", "172.16.5.5", "1.1.1.1", "192.168.1.1", "2606:4700::1", "127.0.0.1", "example.com", "169.254.1.1"]
    .map((address) => ({ address, port: 443 }));
  const { candidates, dropped } = filterEdgeCandidates(input, { blacklist: [] });
  assert.deepEqual(candidates.map((c) => c.address), ["1.1.1.1", "2606:4700::1", "example.com"]);
  assert.equal(dropped.nonPublic, 5);
});

test("P-38 isIPv6 uses strict validation", () => {
  for (const ok of ["2606:4700::6810:85e5", "::1", "2001:db8::1"]) assert.equal(isIPv6(ok), true, ok);
  for (const bad of ["1:2:3", "1g::1", "12345::", "1:2:3:4:5:6:7:8:9", "::ffff:1.2.3.4", "1.1.1.1"]) assert.equal(isIPv6(bad), false, bad);
});

test("P-38 buildUpdatePayload persists measuredSpeed separately; measurement failure stays null", async () => {
  const payload = await buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: "1.1.1.1\n2.2.2.2",
    remoteSources: [],
    checkOne: async () => ({ latency: 10, colo: "LAX", edgeVerified: true }),
    downloadSpeedImpl: async (address) => (address === "1.1.1.1" ? 88.8 : null),
    now: new Date("2026-06-03T00:00:00.000Z"),
  });
  const best = JSON.parse(payload.BEST_IPS);
  assert.equal(best.find((n) => n.address === "1.1.1.1").measuredSpeed, 88.8);
  assert.equal(best.find((n) => n.address === "2.2.2.2").measuredSpeed, null);
});

test("P-24 pickTargets gives the pendingCn share to direct cmliu candidates, not only relay-* sources", () => {
  const pool = [];
  for (let i = 1; i <= 6; i += 1) pool.push({ address: `104.16.0.${i}` });
  pool.push({ address: "43.0.0.1", pendingCn: true, source: "cmliu" });
  pool.push({ address: "44.0.0.1", pendingCn: true, source: "relay-fofa" });
  pool.push({ address: "45.0.0.1", pendingCn: true, source: "relay-quake" });
  const { targets } = pickTargets(pool, [], 0, 10, { mode: "http", now: Date.parse("2026-12-20T00:00:00Z") });
  const addrs = targets.map((t) => t.address);
  assert.ok(addrs.includes("43.0.0.1"), "cmliu pendingCn must enter the first-round share");
  assert.equal(targets.find((t) => t.address === "43.0.0.1").relay, true);
});

test("P-25 mergeEntries keeps newest 10000 within the 3-day window", () => {
  assert.equal(MAX_CN_PROBE_ENTRIES, 10000);
  const now = Date.parse("2026-12-20T00:00:00.000Z");
  const prev = Array.from({ length: 10050 }, (_, i) => ({ at: new Date(now - i * 1000).toISOString(), address: `1.${i % 250}.0.1` }));
  const merged = mergeEntries(prev, [], now);
  assert.equal(merged.length, 10000);
  assert.equal(merged[0].at, new Date(now).toISOString());
  assert.equal(merged[9999].at, new Date(now - 9999000).toISOString());
  assert.deepEqual(mergeEntries([{ at: new Date(now - 4 * 86400000).toISOString(), address: "9.9.9.9" }], [], now), []);
});

test("P-13 KV write retries 5xx/429 with backoff and does not retry other 4xx", async () => {
  const delays = [];
  const sleepImpl = async (ms) => { delays.push(ms); };
  let calls = 0;
  const flaky = async () => { calls += 1; return calls < 3 ? { ok: false, status: 500 } : { ok: true, status: 200 }; };
  await writeKvValue({ accountId: "a", namespaceId: "n", apiToken: "t", key: "K", value: "v", fetchImpl: flaky, sleepImpl });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [300, 600]);
  let calls401 = 0;
  await assert.rejects(writeKvValue({
    accountId: "a", namespaceId: "n", apiToken: "t", key: "K", value: "v", sleepImpl,
    fetchImpl: async () => { calls401 += 1; return { ok: false, status: 401 }; },
  }), /401/);
  assert.equal(calls401, 1);
  let calls500 = 0;
  await assert.rejects(writeKvValue({
    accountId: "a", namespaceId: "n", apiToken: "t", key: "K", value: "v", sleepImpl,
    fetchImpl: async () => { calls500 += 1; return { ok: false, status: 500 }; },
  }), /500/);
  assert.equal(calls500, 3);
  assert.equal(await readKvValue({
    accountId: "a", namespaceId: "n", apiToken: "t", key: "missing", sleepImpl,
    fetchImpl: async () => ({ ok: false, status: 404 }),
  }), null);
});

test("P-14 insertFeedback serializes KV read-modify-write within an isolate", async () => {
  const env = { SUB_KV: delayedKv() };
  await Promise.all(Array.from({ length: 5 }, (_, i) => insertFeedback(env, {
    at: `2026-12-20T00:00:0${i}.000Z`, colo: "LAX", ipCountry: "US", isp: "CT", speedMbps: 10 + i, clientHash: `h${i}`,
  })));
  assert.equal(JSON.parse(env.SUB_KV._data.get("SPEED_FEEDBACK")).length, 5);
});

test("P-14 loadFeedback merges legacy KV entries into D1 reads with dedupe", async () => {
  const at = "2026-12-19T00:00:00.000Z";
  const rows = [{ created_at: at, colo: "LAX", ip_country: "US", isp: "CT", speed_mbps: 20, client_hash: "dup" }];
  const legacy = [
    { at, colo: "LAX", ipCountry: "US", isp: "CT", speedMbps: 20, clientHash: "dup" },
    { at: "2026-12-19T01:00:00.000Z", colo: "SJC", ipCountry: "US", isp: "CU", speedMbps: 30, clientHash: "legacy-only" },
    { at: "2020-01-01T00:00:00.000Z", colo: "LAX", ipCountry: "US", isp: "CT", speedMbps: 1, clientHash: "ancient" },
  ];
  const env = { SPEED_DB: fakeD1(rows), SUB_KV: mapKv([["SPEED_FEEDBACK", JSON.stringify(legacy)]]) };
  const { entries, storage } = await loadFeedback(env, { now: Date.parse("2026-12-20T00:00:00Z") });
  assert.equal(storage, "d1");
  assert.equal(entries.length, 2);
  assert.ok(entries.some((e) => e.clientHash === "legacy-only"));
});

test("P-14 saveIpFeedback serializes KV read-modify-write within an isolate", async () => {
  const env = { SUB_KV: delayedKv() };
  await Promise.all(Array.from({ length: 4 }, (_, i) => saveIpFeedback(env, [{
    at: `2026-12-20T00:00:0${i}.000Z`, address: `1.1.1.${i + 1}`, port: 443, colo: "LAX", region: "CN-CT", rtt: 50, ok: true, clientHash: `h${i}`,
  }])));
  assert.equal(JSON.parse(env.SUB_KV._data.get("IP_FEEDBACK")).length, 4);
});

test("P-14 loadIpEntries merges legacy KV entries into D1 reads with dedupe", async () => {
  const at = "2026-12-19T00:00:00.000Z";
  const rows = [{ created_at: at, address: "1.1.1.1", port: 443, colo: "LAX", region: "CN-CT", rtt_ms: 60, speed_mbps: null, client_hash: "dup", ok: 1 }];
  const legacy = [
    { at, address: "1.1.1.1", port: 443, colo: "LAX", region: "CN-CT", rtt: 60, clientHash: "dup", ok: true },
    { at: "2026-12-19T02:00:00.000Z", address: "2.2.2.2", port: 443, colo: "SJC", region: "CN-CU", rtt: 80, clientHash: "legacy-only", ok: true },
  ];
  const env = { SPEED_DB: fakeD1(rows), SUB_KV: mapKv([["IP_FEEDBACK", JSON.stringify(legacy)]]) };
  const { entries, storage } = await loadIpEntries(env, { now: Date.parse("2026-12-20T00:00:00Z") });
  assert.equal(storage, "d1");
  assert.equal(entries.length, 2);
  assert.ok(entries.some((e) => e.address === "2.2.2.2"));
});

test("P-26 normalizeVersionKey accepts short/full/last and rejects traversal and invalid components", async () => {
  assert.equal(normalizeVersionKey("20260603T000000Z"), "BEST_IPS_20260603T000000Z");
  assert.equal(normalizeVersionKey("BEST_IPS_20260603T000000Z"), "BEST_IPS_20260603T000000Z");
  assert.equal(normalizeVersionKey("last"), "BEST_IPS_LAST");
  assert.equal(shortVersionFromKey("BEST_IPS_20260603T000000Z"), "20260603T000000Z");
  for (const bad of ["20261303T000000Z", "20260603T256000Z", "20260603T006000Z", "STATUS", "../../CN_VERIFIED", "", "BEST_IPS_LAST", "20260603", "garbage"]) {
    assert.equal(normalizeVersionKey(bad), null, bad);
  }
  await assert.rejects(readBestIpsVersion(mapKv(), "STATUS"), (err) => err.code === "INVALID_VERSION");
  await assert.rejects(readBestIpsVersion(mapKv(), "../../STATUS"), (err) => err.code === "INVALID_VERSION");
  const corrupt = mapKv([["BEST_IPS_20260603T000000Z", "not json"]]);
  assert.deepEqual(await readBestIpsVersion(corrupt, "20260603T000000Z"), []);
});

test("P-26 readBestIpVersions normalizes string and object entries and drops garbage", async () => {
  const index = [
    "BEST_IPS_20260603T000000Z",
    "garbage",
    { version: "20260602T180000Z", total: 55 },
    { key: "BEST_IPS_20260601T000000Z", updatedAt: "2026-06-01T00:00:00.000Z" },
    { key: "BEST_IPS_20261301T000000Z" },
    42,
    null,
  ];
  const kv = mapKv([["BEST_IPS_VERSION_INDEX", JSON.stringify(index)]]);
  const versions = await readBestIpVersions(kv);
  assert.deepEqual(versions.map((v) => v.version), ["20260603T000000Z", "20260602T180000Z", "20260601T000000Z"]);
  assert.deepEqual(versions.map((v) => v.key), ["BEST_IPS_20260603T000000Z", "BEST_IPS_20260602T180000Z", "BEST_IPS_20260601T000000Z"]);
  assert.equal(versions[1].total, 55);
});

test("P-26 handleBest returns 400 for invalid version and reads a full-key version", async () => {
  const env = subEnv([
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.9", port: 443, colo: "LAX" }])],
    ["BEST_IPS_20260603T000000Z", JSON.stringify([{ address: "1.1.1.3", port: 443, colo: "LAX" }])],
  ]);
  const bad = await handleBest(authReq("/best?version=..%2F..%2FSTATUS"), env);
  assert.equal(bad.status, 400);
  assert.match(await bad.text(), /INVALID_VERSION/);
  const ok = await handleBest(authReq("/best?version=BEST_IPS_20260603T000000Z"), env);
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.equal(body.nodes[0].address, "1.1.1.3");
});

test("final7 P-26: 不存在日期不是历史版本（2/31、非闰 2/29、4/31 拒，闰 2/29 正常）", async () => {
  for (const bad of ["20260231T000000Z", "20260229T000000Z", "20260431T000000Z"]) {
    assert.equal(normalizeVersionKey(bad), null, bad);
    assert.equal(normalizeVersionKey(`BEST_IPS_${bad}`), null, bad);
    assert.equal(shortVersionFromKey(`BEST_IPS_${bad}`), null, bad);
    await assert.rejects(readBestIpsVersion(mapKv(), bad), (err) => err.code === "INVALID_VERSION");
  }
  assert.equal(normalizeVersionKey("20240229T000000Z"), "BEST_IPS_20240229T000000Z", "闰年 2/29 是真实日期");
  const env = subEnv([
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.9", port: 443, colo: "LAX" }])],
    ["BEST_IPS_20260231T000000Z", JSON.stringify([{ address: "1.1.1.31", port: 443, colo: "LAX" }])],
    ["BEST_IPS_20240229T000000Z", JSON.stringify([{ address: "1.1.1.29", port: 443, colo: "LAX" }])],
  ]);
  for (const bad of ["20260231T000000Z", "20260229T000000Z"]) {
    const res = await handleBest(authReq(`/best?version=${bad}`), env);
    assert.equal(res.status, 400, bad);
    assert.match(await res.text(), /INVALID_VERSION/, bad);
  }
  const leap = await handleBest(authReq("/best?version=20240229T000000Z"), env);
  assert.equal(leap.status, 200, "闰年 2/29 对照正常");
  assert.equal((await leap.json()).nodes[0].address, "1.1.1.29");
  const kv = mapKv([["BEST_IPS_VERSION_INDEX", JSON.stringify([
    "BEST_IPS_20260231T000000Z", "BEST_IPS_20260229T000000Z", "BEST_IPS_20240229T000000Z", "BEST_IPS_20260603T000000Z",
  ])]]);
  assert.deepEqual((await readBestIpVersions(kv)).map((v) => v.version), ["20240229T000000Z", "20260603T000000Z"], "/versions 同口径剔除不存在日期");
});

test("P-22 /sub colo zero-hit is explicit 503; colo hit still serves only matched nodes", async () => {
  const env = subEnv([
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.1", port: 443, colo: "LAX" },
      { address: "1.1.1.2", port: 443, colo: "HKG" },
    ])],
  ]);
  const miss = await handleSub(authReq("/sub?type=vless&colo=ZZZ"), env);
  assert.equal(miss.status, 503);
  assert.match(await miss.text(), /COLO_NO_MATCH/);
  const hit = await handleSub(authReq("/sub?type=vless&colo=LAX"), env);
  assert.equal(hit.status, 200);
  const text = await hit.text();
  assert.match(text, /1\.1\.1\.1/);
  assert.doesNotMatch(text, /1\.1\.1\.2/);
});

test("P-22 landing-active empty result is explicit 503 in /sub; selectVerifiedNodes respects allowEmptyFallback false", async () => {
  const at = new Date().toISOString();
  const feedback = [{ at, address: "1.1.1.1", port: 443, colo: "HKG", region: "CN-CT", rtt: 50, ok: true, clientHash: "h1" }];
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "HKG" }])],
    ["IP_FEEDBACK", JSON.stringify(feedback)],
    ["CN_PROBE_FEEDBACK", JSON.stringify(feedback)],
  ];
  const landed = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_LANDING: "US" }));
  assert.equal(landed.status, 503);
  assert.match(await landed.text(), /NO_AVAILABLE_NODES/);
  const open = await handleSub(authReq("/sub?type=vless"), subEnv(entries));
  assert.equal(open.status, 200);
  assert.match(await open.text(), /1\.1\.1\.1/);
  const dead = new Map([["1.1.1.1", { unreachable: true }]]);
  assert.deepEqual(selectVerifiedNodes([{ address: "1.1.1.1" }], dead, { allowEmptyFallback: false }), []);
  // P-21 续修：默认回退也不再发判死节点——单节点判死时回退过滤后为空
  assert.equal(selectVerifiedNodes([{ address: "1.1.1.1" }], dead).length, 0);
});

test("P-19 edge fallback uses CN_PROBE_STATE defaultIsp like the main path", async () => {
  const fresh = new Date().toISOString();
  const snapshot = {
    updatedAt: fresh, allAt: fresh, all: [{ address: "150.1.1.1", port: 443, rtt: 50, colo: "HKG" }],
    CUAt: fresh, CU: [{ address: "150.2.2.2", port: 443, rtt: 40, colo: "LAX" }],
  };
  let verifiedReads = 0;
  const data = new Map([
    ["BEST_IPS", "[]"],
    ["CN_PROBE_STATE", JSON.stringify({ defaultIsp: "CU" })],
  ]);
  const env = subEnv([]);
  env.SUB_KV = {
    async get(key) {
      if (key === "CN_VERIFIED") {
        verifiedReads += 1;
        return verifiedReads === 1 ? null : JSON.stringify(snapshot);
      }
      return data.get(key) ?? null;
    },
    async put(key, value) { data.set(key, value); },
  };
  const res = await handleSub(edgeReq(), env);
  assert.equal(res.status, 200);
  const text = await decodeBase64(res);
  assert.match(text, /150\.2\.2\.2/);
  assert.doesNotMatch(text, /150\.1\.1\.1/);
});

test("P-19 edge fallback applies landing whitelist and fails explicitly when nothing remains", async () => {
  const fresh = new Date().toISOString();
  const snapshot = { updatedAt: fresh, allAt: fresh, all: [{ address: "150.1.1.1", port: 443, rtt: 50, colo: "HKG" }] };
  const env = subEnv([
    ["BEST_IPS", "[]"],
    ["CN_VERIFIED", JSON.stringify(snapshot)],
  ], { SUB_LANDING: "US" });
  const res = await handleSub(edgeReq(), env);
  assert.equal(res.status, 503);
  assert.match(await res.text(), /NO_AVAILABLE_NODES/);
});

test("P-38 ip6 append drops non-TLS ports; wrap width is floored", async () => {
  const env = subEnv([
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "LAX" }])],
    ["BEST_IPS_V6", JSON.stringify([
      { address: "2400:cb00::1", port: 80 },
      { address: "2400:cb00::2", port: 443 },
    ])],
  ]);
  const withV6 = await handleSub(authReq("/sub?type=vless&n=1&ip6=1"), env);
  assert.equal(withV6.status, 200);
  const v6Text = await withV6.text();
  assert.match(v6Text, /2400:cb00::2/);
  assert.doesNotMatch(v6Text, /2400:cb00::1/);
  const wrapped = await handleSub(authReq("/sub?type=base64&n=1&wrap=76.5"), env);
  assert.equal(wrapped.status, 200);
  const lines = (await wrapped.text()).split("\n");
  assert.ok(lines.length > 1);
  assert.ok(Math.max(...lines.map((line) => line.length)) <= 76);
});

test("P-31/P-08 workflow guards: deploy waits for CI success with pinned wrangler, ci timeout, stale termux warning", () => {
  const read = (name) => fs.readFileSync(new URL(`../.github/workflows/${name}`, import.meta.url), "utf8");
  const deploy = read("deploy-pages.yml");
  assert.match(deploy, /^\s+push:\s*$/m);
  assert.match(deploy, /needs:\s*test/);
  assert.doesNotMatch(deploy, /workflow_run:/);
  assert.match(deploy, /wrangler@4\.176\.0 pages deploy/);
  assert.doesNotMatch(deploy, /wrangler@4 pages deploy/);
  assert.match(read("ci.yml"), /timeout-minutes:\s*15/);
  const update = read("update.yml");
  // P-08 第2轮: 按 best-ips.txt 自身最后变更算年龄（全量历史 + 路径限定 log），陈旧跳过同步
  assert.match(update, /fetch-depth:\s*0/);
  assert.match(update, /log -1 --format=%ct -- best-ips\.txt/);
  const age = fs.readFileSync(new URL("../scripts/manual-source-age.sh", import.meta.url), "utf8");
  assert.match(update, /manual-source-age\.sh/, "age judgement extracted to script (cue1946)");
  assert.match(age, /::warning::cf-termux-pick best-ips\.txt/);
  assert.match(age, /跳过同步，沿用现有 manual\.txt/);
});

test("P-20 legacy retained list without its own stamp is not renewed by the merged updatedAt", () => {
  const oldAt = "2026-12-01T00:00:00.000Z";
  const freshAt = "2026-12-20T00:00:00.000Z";
  const oldItems = Array.from({ length: 10 }, (_, i) => ({ address: `1.1.1.${i + 1}`, rtt: 50 }));
  const merged = mergeSnapshot(
    { updatedAt: oldAt, all: oldItems },
    { updatedAt: freshAt, all: [{ address: "9.9.9.9", rtt: 1 }] },
  );
  assert.equal(merged.allAt, null);
  assert.equal(merged.all.length, 10);
  assert.deepEqual(snapshotList(merged, "all", { now: Date.parse(freshAt) }), []);
  const roundTripped = JSON.parse(JSON.stringify(merged));
  assert.deepEqual(snapshotList(roundTripped, "all", { now: Date.parse(freshAt) }), []);
});

test("P-09 edge cache hit on fixed-ISP subdomain does not read CN_PROBE_STATE", async () => {
  const fake = installFakeCaches();
  try {
    let probeReads = 0;
    const data = new Map([
      ["BEST_IPS", JSON.stringify([{ address: "151.1.1.1", port: 443, colo: "HKG" }])],
      ["CN_PROBE_STATE", JSON.stringify({ defaultIsp: "CU" })],
    ]);
    const env = subEnv([]);
    env.SUB_KV = {
      async get(key) { if (key === "CN_PROBE_STATE") probeReads += 1; return data.get(key) ?? null; },
      async put(key, value) { data.set(key, value); },
    };
    const edgeReqCt = () => new Request("https://ct.example.com/sub?host=example.com&uuid=00000000-0000-4000-8000-000000000000", {
      headers: { "User-Agent": "edgetunnel/2.3.1", "cf-connecting-ip": "203.0.113.201" },
    });
    const first = await handleSub(edgeReqCt(), env);
    assert.equal(first.status, 200);
    const firstText = await first.text();
    assert.ok(firstText.length > 0);
    assert.equal(fake.store.size, 1, "first response should be stored in edge cache");
    const readsAfterFirst = probeReads;
    assert.ok(readsAfterFirst >= 1, "cache-miss path should have read probe state (harness sanity)");
    const second = await handleSub(edgeReqCt(), env);
    assert.equal(second.status, 200);
    assert.equal(await second.text(), firstText);
    assert.equal(probeReads - readsAfterFirst, 0, "edge cache hit must not read CN_PROBE_STATE");
  } finally {
    fake.restore();
  }
});
