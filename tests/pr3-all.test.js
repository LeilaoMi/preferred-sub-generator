import test from "node:test";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import { handleSub } from "../src/api/sub.js";
import { saveIpFeedback } from "../src/api/ip-feedback.js";
import { insertFeedback } from "../src/api/speedtest-db.js";
import {
  collectCandidatesWithHealth,
  parseCandidate,
  parseCsv,
} from "../scripts/lib/candidates.js";
import { pickTargets } from "../scripts/china-probe.js";
import { runHostCheck } from "../scripts/china-host-check.js";
import { parseLandingColos } from "../src/utils/landing.js";
import { runPayloadWithEnv } from "./helpers/payload-env.js";

import { authReq, makeFb, subEnv } from "./helpers/sub-fixtures.js";

const freshAt = () => new Date().toISOString();
const fb = makeFb(freshAt());
const feedbackEntries = (list) => [["IP_FEEDBACK", JSON.stringify(list)], ["CN_PROBE_FEEDBACK", JSON.stringify(list)]];

test("⑨ all: update 工作流全量取文件时间并调用抽出的年龄判定脚本", () => {
  const yml = fs.readFileSync(new URL("../.github/workflows/update.yml", import.meta.url), "utf8");
  const sh = fs.readFileSync(new URL("../scripts/manual-source-age.sh", import.meta.url), "utf8");
  assert.match(yml, /fetch-depth: 0/);
  assert.match(yml, /manual-source-age\.sh/);
  assert.match(sh, /1209600/);
  assert.match(sh, /-lt 0/);
  assert.match(sh, /-gt/);
  assert.match(sh, /无法确定最后更新时间[\s\S]*?跳过同步，沿用现有 manual\.txt/);
  assert.doesNotMatch(yml + sh, /本次仍同步/);
  assert.ok((sh.match(/SKIP_SYNC=1/g) || []).length >= 3);
});

test("⑨ cue1946: manual-source-age 行为边界（按秒阈值、未来与缺失 fail-closed）", () => {
  const scriptPath = new URL("../scripts/manual-source-age.sh", import.meta.url).pathname;
  const now = 2000000000;
  const runAge = (fileTs) => {
    const r = spawnSync("bash", [scriptPath], {
      env: { ...process.env, FILE_TS: String(fileTs), NOW_EPOCH: String(now), MAX_AGE_SECONDS: "1209600" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  assert.equal(runAge(now - 1209599), "SKIP_SYNC=0", "未满 14 天同步");
  assert.equal(runAge(now - 1209600), "SKIP_SYNC=0", "恰满 14 天按 > 阈值才跳过的现有口径仍同步");
  assert.equal(runAge(now), "SKIP_SYNC=0", "刚更新同步");
  assert.equal(runAge(now - 1209601), "SKIP_SYNC=1", "超 14 天一秒跳过");
  assert.equal(runAge(now + 1), "SKIP_SYNC=1", "未来时间戳 fail-closed");
  assert.equal(runAge(""), "SKIP_SYNC=1", "取不到时间 fail-closed");
  assert.equal(runAge("not-a-timestamp"), "SKIP_SYNC=1", "非法时间 fail-closed");
});

test("⑩ all: parseCandidate 规范化带括号/mapped 地址，非法括号主机名丢弃", () => {
  assert.deepEqual(parseCandidate("[::ffff:192.168.0.1]"), { address: "192.168.0.1", port: null });
  assert.deepEqual(parseCandidate("[::ffff:192.168.0.1]:8443"), { address: "192.168.0.1", port: 8443 });
  assert.deepEqual(parseCandidate("[64:ff9b::10.0.0.1]"), { address: "64:ff9b::a00:1", port: null });
  assert.deepEqual(parseCandidate("[2606:4700::6810:85e5]"), { address: "2606:4700::6810:85e5", port: null });
  assert.deepEqual(parseCandidate("::ffff:1.1.1.1"), { address: "1.1.1.1", port: null });
  assert.equal(parseCandidate("[evil.com]"), null);
  assert.deepEqual(parseCandidate("example.com"), { address: "example.com", port: null });
});

test("⑩ all: parseCsv 地址列过规范化且以 CSV 端口列为准", () => {
  const rows = parseCsv("ip,port,tls,datacenter,speed\n[::ffff:192.168.0.1],8443,true,HKG,10\nexample.org,443,true,LAX,10\n", "csv-src");
  assert.deepEqual(rows.map((r) => `${r.address}:${r.port}`), ["192.168.0.1:8443", "example.org:443"]);
});

test("⑩ all: JSON 对象与 CSV 的带括号私网 mapped 地址进 dropped.nonPublic，主机名放行", async () => {
  const fetchImpl = async (url) => {
    const text = url.includes(".csv")
      ? "ip,port,tls,datacenter,speed\n[::ffff:10.0.0.1],8443,true,HKG,10\nexample.org,443,true,LAX,10\n"
      : JSON.stringify([
          { address: "[::ffff:192.168.0.1]", port: 8443 },
          { address: "[2606:4700::6810:85e5]" },
          { address: "example.com", port: 443 },
        ]);
    return { ok: true, status: 200, headers: new Headers(), text: async () => text };
  };
  const { candidates, dropped } = await collectCandidatesWithHealth({
    fetchImpl,
    manualText: "[::ffff:1.1.1.1]:8443",
    remoteSources: [
      { name: "json-src", url: "https://json.example/nodes.json" },
      { name: "csv-src", url: "https://csv.example/data.csv" },
    ],
  });
  const addresses = candidates.map((c) => c.address);
  assert.ok(addresses.includes("2606:4700::6810:85e5"), "公网 v6 保留");
  assert.ok(addresses.includes("1.1.1.1"), "手动 mapped 公网保留在池");
  assert.ok(addresses.includes("example.com") && addresses.includes("example.org"), "主机名放行");
  assert.ok(!addresses.includes("192.168.0.1") && !addresses.includes("10.0.0.1"), "私网 mapped 不得进池");
  assert.equal(dropped.nonPublic, 2);
});

const pinnedFixture = () => [
  ["BEST_IPS", JSON.stringify([
    { address: "1.1.1.3", port: 443, colo: "LAX", source: "edge-manual" },
    { address: "1.1.1.4", port: 443, colo: "HKG", source: "edge-manual" },
    { address: "1.1.1.5", port: 443, colo: "LAX", source: "pool" },
  ])],
  ...feedbackEntries([fb("1.1.1.4", "HKG")]),
];

test("⑪ all: 落地白名单下手动置顶例外覆盖默认/sample/rank=off/sample+rank=off，已证落点在外的置顶仍剔除", async () => {
  for (const path of [
    "/sub?type=vless",
    "/sub?type=vless&mode=sample&n=10",
    "/sub?type=vless&rank=off",
    "/sub?type=vless&mode=sample&rank=off&n=10",
  ]) {
    const res = await handleSub(authReq(path), subEnv(pinnedFixture(), { SUB_LANDING: "US" }));
    assert.equal(res.status, 200, path);
    const body = await res.text();
    assert.match(body, /1\.1\.1\.3/, `${path} 未实测置顶保留`);
    assert.doesNotMatch(body, /1\.1\.1\.4/, `${path} 已证落点在外的置顶剔除`);
    assert.doesNotMatch(body, /1\.1\.1\.5/, `${path} 未实测非置顶不保留`);
  }
});

test("⑪ cue1946: 同一置顶 fixture 四模式逐一判死即剔除（未实测置顶保留作对照）", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.3", port: 443, colo: "LAX", source: "edge-manual" },
      { address: "1.1.1.6", port: 443, colo: "LAX", source: "edge-manual" },
      { address: "1.1.1.7", port: 443, colo: "HKG", source: "edge-manual" },
    ])],
    ...feedbackEntries([
      fb("1.1.1.6", "LAX", { ok: false, rtt: null }),
      fb("1.1.1.7", "HKG"),
    ]),
  ];
  for (const path of [
    "/sub?type=vless",
    "/sub?type=vless&mode=sample&n=10",
    "/sub?type=vless&rank=off",
    "/sub?type=vless&mode=sample&rank=off&n=10",
  ]) {
    const res = await handleSub(authReq(path), subEnv(entries, { SUB_LANDING: "US" }));
    assert.equal(res.status, 200, path);
    const body = await res.text();
    assert.match(body, /1\.1\.1\.3/, `${path} 未实测置顶保留（对照）`);
    assert.doesNotMatch(body, /1\.1\.1\.6/, `${path} 已判死置顶剔除`);
    assert.doesNotMatch(body, /1\.1\.1\.7/, `${path} 已证落点在外置顶剔除`);
  }
});

test("M41-04 all: 落地开时默认路径无已证明节点不回退全量，显式 503", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "LAX", source: "pool" }])],
    ...feedbackEntries([]),
  ];
  const res = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_LANDING: "US" }));
  assert.equal(res.status, 503);
  assert.match(await res.text(), /NO_AVAILABLE_NODES/);
});

test("M41-31 all: 落地开时 mode=sample 无已证明节点不采样全量，显式 503", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "LAX", source: "pool" }])],
    ...feedbackEntries([]),
  ];
  const res = await handleSub(authReq("/sub?type=vless&mode=sample&n=10"), subEnv(entries, { SUB_LANDING: "US" }));
  assert.equal(res.status, 503);
  assert.match(await res.text(), /NO_AVAILABLE_NODES/);
});

test("M41-37 all: 落地开时默认路径不以未实测节点补齐到 minNodes", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([
      { address: "1.1.1.1", port: 443, colo: "LAX", source: "pool" },
      { address: "1.1.1.2", port: 443, colo: "LAX", source: "pool" },
    ])],
    ...feedbackEntries([fb("1.1.1.1", "LAX")]),
  ];
  const res = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_LANDING: "US", SUB_MIN_NODES: "10" }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /1\.1\.1\.1/);
  assert.doesNotMatch(body, /1\.1\.1\.2/);
});

test("M41-45 all: 偏好端口输出命中时不触发快照兜底（读池后立即统一端口）", async () => {
  const fresh = freshAt();
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "3.3.3.3", port: 443, ports: [443, 8443], colo: "LAX", source: "pool" }])],
    ...feedbackEntries([{ at: fresh, address: "3.3.3.3", port: 8443, rtt: 50, ok: true, colo: "LAX", region: "CN-CT", clientHash: "h" }]),
    ["CN_VERIFIED", JSON.stringify({ updatedAt: fresh, allAt: fresh, all: [{ address: "7.7.7.7", port: 443, rtt: 80, colo: "LAX", successRate: 1 }], CT: [], CU: [], CM: [] })],
  ];
  const res = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_PREFERRED_PORTS: "8443,443", SUB_MIN_NODES: "1" }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /3\.3\.3\.3:8443/);
  assert.doesNotMatch(body, /7\.7\.7\.7/);
});

test("M41-46 all: 待验证池节点并入前统一偏好端口，按输出端口成绩判定", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "9.9.9.9", port: 443, colo: "LAX", source: "pool" }])],
    ["CN_PENDING_IPS", JSON.stringify([{ address: "4.4.4.4", port: 443, ports: [443, 8443], pendingCn: true, source: "cmliu-test", name: "pending" }])],
    ...feedbackEntries([
      fb("9.9.9.9", "LAX"),
      { at: freshAt(), address: "4.4.4.4", port: 8443, rtt: 50, ok: true, colo: "LAX", region: "CN-CT", clientHash: "h" },
    ]),
  ];
  const res = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_PREFERRED_PORTS: "8443,443", SUB_MIN_NODES: "1" }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /9\.9\.9\.9/);
  assert.match(body, /4\.4\.4\.4:8443/);
});

test("M41-02 all: runHostCheck 组合测把目标端口写进 measurementOptions.port 并落回馈 port=8443", async () => {
  const kvData = new Map([
    ["CN_VERIFIED", JSON.stringify({ all: [{ address: "9.9.9.9", port: 8443, rtt: 100 }], CT: [], CU: [], CM: [] })],
  ]);
  const created = [];
  const measurements = new Map();
  const trace = "fl=1\nh=1.my.cc\ncolo=HKG\n";
  const netNames = { 4134: "Chinanet", 4837: "China Unicom", 9808: "China Mobile" };
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") {
      const body = JSON.parse(init.body);
      created.push(body);
      const id = `m${created.length - 1}`;
      const results = body.locations.map((loc) => {
        const probe = { network: netNames[loc.asn], asn: loc.asn };
        const result = loc.asn === 9808
          ? { status: "failed", rawOutput: "read ECONNRESET" }
          : { status: "finished", statusCode: 200, rawBody: trace, timings: { total: 500, tcp: 120 } };
        return { probe, result };
      });
      measurements.set(id, { status: "finished", results });
      return { ok: true, status: 202, json: async () => ({ id }) };
    }
    if (url.includes("/values/")) {
      const key = decodeURIComponent(url.split("/values/").pop());
      if (init.method === "PUT") {
        kvData.set(key, init.body);
        return { ok: true, status: 200 };
      }
      return kvData.has(key)
        ? { ok: true, status: 200, text: async () => kvData.get(key) }
        : { ok: false, status: 404 };
    }
    const pollId = url.split("/").pop();
    return { ok: true, status: 200, json: async () => measurements.get(pollId) };
  };
  const kv = { accountId: "a", namespaceId: "n", apiToken: "t" };
  const base = Date.parse("2026-12-20T00:00:00Z");
  for (let i = 0; i < 2; i += 1) {
    await runHostCheck({ kv, env: { CHECK_HOSTS: "1.my.cc" }, fetchImpl, now: new Date(base + i * 1000), comboTop: 5, pollMs: 1 });
  }
  const combos = created.filter((c) => c.target === "9.9.9.9");
  assert.ok(combos.length > 0);
  assert.ok(combos.every((c) => c.measurementOptions.port === 8443), "组合测必须测目标实际端口 8443");
  assert.equal(combos[combos.length - 1].measurementOptions.request.host, "1.my.cc");
  const feedback = JSON.parse(kvData.get("CN_PROBE_FEEDBACK"));
  assert.ok(feedback.length > 0 && feedback.every((e) => e.port === 8443), "回馈 port 必须是实测的 8443");
});

test("M41-13 all: 待验证池先给直进池留四成名额，反代第一轮只填 relayFirstCap", async () => {
  const payload = await runPayloadWithEnv({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: Array.from({ length: 25 }, (_, i) => `1.1.1.${i + 1}`).join("\n"),
    remoteSources: [
      { name: "relay-us-zip", url: "https://zip.example/all.txt", relay: true, ports: [443] },
      { name: "cmliu-test", url: "https://direct.example/list.txt", ports: [443] },
    ],
    fetchImpl: async (url) => {
      const text = url.includes("zip")
        ? Array.from({ length: 8 }, (_, i) => `9.9.9.${i + 1}:443`).join("\n")
        : Array.from({ length: 6 }, (_, i) => `8.8.8.${i + 1}:443`).join("\n");
      return { ok: true, status: 200, headers: new Headers(), text: async () => text };
    },
    landing: parseLandingColos("US"),
    checkOne: async () => ({ latency: 20, colo: "LAX", edgeVerified: true }),
    downloadSpeedImpl: async () => null,
  }, { pendingMax: "10" });
  const pending = JSON.parse(payload.CN_PENDING_IPS);
  assert.equal(pending.length, 10);
  assert.equal(pending.filter((n) => String(n.source).startsWith("relay-")).length, 6, "反代第一轮上限 6");
  assert.equal(pending.filter((n) => String(n.source).startsWith("cmliu")).length, 4, "直进池预留名额 4");
});

test("M41-14 all: pickTargets 待验证份额认 pendingCn（不限 relay- 前缀），直进池节点排在轮转同位之前", () => {
  const pool = [
    ...Array.from({ length: 9 }, (_, i) => ({ address: `9.9.9.${i + 1}`, port: 443, source: "pool" })),
    { address: "5.5.5.5", port: 443, pendingCn: true, source: "cmliu-test" },
  ];
  const { targets } = pickTargets(pool, [], 0, 5, { now: Date.parse("2026-12-20T00:00:00Z") });
  const addresses = targets.map((t) => t.address);
  assert.ok(addresses.includes("5.5.5.5"), "pendingCn 直进池节点须进本轮名单");
  assert.ok(!addresses.includes("9.9.9.5"), "轮转不应先于份额把第 5 个常规节点顶进来");
  assert.equal(targets.length, 5);
});

function gatedKv() {
  const data = new Map();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    _data: data,
    _release: release,
    async get(k) { const snapshot = data.get(k) ?? null; await gate; return snapshot; },
    async put(k, v) { data.set(k, v); },
  };
}
const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("M41-22 all: speedtest KV 写锁下两笔并发回传都保留（快照式假 KV）", async () => {
  const kv = gatedKv();
  const env = { SUB_KV: kv };
  const entry = (clientHash) => ({ at: freshAt(), colo: "LAX", ipCountry: "US", isp: "CT", speedMbps: 10, clientHash });
  const p1 = insertFeedback(env, entry("all-speed-a"));
  const p2 = insertFeedback(env, entry("all-speed-b"));
  await tick(25);
  kv._release();
  await Promise.all([p1, p2]);
  const list = JSON.parse(kv._data.get("SPEED_FEEDBACK"));
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((e) => e.clientHash).sort(), ["all-speed-a", "all-speed-b"]);
});

test("M41-22 all: ip-feedback KV 写锁下两笔并发回传都保留（快照式假 KV）", async () => {
  const kv = gatedKv();
  const env = { SUB_KV: kv };
  const entry = (address, clientHash) => ({ at: freshAt(), address, port: 443, colo: "LAX", region: "CN-CT", rtt: 50, speed: null, ok: true, clientHash });
  const p1 = saveIpFeedback(env, [entry("1.1.1.1", "all-ip-a")]);
  const p2 = saveIpFeedback(env, [entry("2.2.2.2", "all-ip-b")]);
  await tick(25);
  kv._release();
  await Promise.all([p1, p2]);
  const list = JSON.parse(kv._data.get("IP_FEEDBACK"));
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((e) => e.clientHash).sort(), ["all-ip-a", "all-ip-b"]);
});

test("Instinct终审 P-21: rank=off（白名单关）仍剔除输出端口判死节点，sample+rank=off 同；未实测节点仍照常输出", async () => {
  const deadEntries = [
    ["BEST_IPS", JSON.stringify([{ address: "5.5.5.5", port: 443, ports: [443, 8443], colo: "LAX", source: "pool" }])],
    ...feedbackEntries([
      fb("5.5.5.5", "LAX", { port: 443, ok: true, rtt: 50 }),
      fb("5.5.5.5", "LAX", { port: 8443, ok: false, rtt: null }),
    ]),
  ];
  const envExtra = { SUB_PREFERRED_PORTS: "8443,443", SUB_MIN_NODES: "1" };
  const def = await handleSub(authReq("/sub?type=vless"), subEnv(deadEntries, envExtra));
  assert.equal(def.status, 503, "对照：默认模式判死输出端口不输出");
  assert.match(await def.text(), /NO_AVAILABLE_NODES/);
  for (const path of ["/sub?type=vless&rank=off", "/sub?type=vless&mode=sample&rank=off&n=10"]) {
    const res = await handleSub(authReq(path), subEnv(deadEntries, envExtra));
    assert.equal(res.status, 503, `${path} 不得输出已判死的 8443`);
    assert.match(await res.text(), /NO_AVAILABLE_NODES/, path);
  }
  // 对照：rank=off 只关排序——没有实测成绩的节点仍按池顺序输出，不会因为补查成绩变成必须实测 ok
  const unmeasured = [
    ["BEST_IPS", JSON.stringify([{ address: "5.5.5.9", port: 443, colo: "LAX", source: "pool" }])],
    ...feedbackEntries([]),
  ];
  const dump = await handleSub(authReq("/sub?type=vless&rank=off"), subEnv(unmeasured, { SUB_MIN_NODES: "1" }));
  assert.equal(dump.status, 200, "rank=off 对未实测节点保持原池输出语义");
  assert.match(await dump.text(), /5\.5\.5\.9/);
});

test("Instinct终审 P-22: colo=LAX&ip6=1 不得把无机房信息的 IPv6 加回订阅；不带 colo 时照常追加", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "6.6.6.6", port: 443, colo: "LAX", source: "pool" }])],
    ["BEST_IPS_V6", JSON.stringify([{ address: "2606:4700::6810:85e5", port: 443, colo: "", source: "v6-src", name: "v6node" }])],
    ...feedbackEntries([fb("6.6.6.6", "LAX")]),
  ];
  const res = await handleSub(authReq("/sub?type=vless&colo=LAX&ip6=1"), subEnv(entries, { SUB_MIN_NODES: "1" }));
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /6\.6\.6\.6/, "机房匹配的 IPv4 照常输出");
  assert.doesNotMatch(body, /2606:4700::6810:85e5/, "无机房信息的 IPv6 不得绕过显式 colo 筛选");
  const res2 = await handleSub(authReq("/sub?type=vless&ip6=1"), subEnv(entries, { SUB_MIN_NODES: "1" }));
  assert.equal(res2.status, 200);
  assert.match(await res2.text(), /2606:4700::6810:85e5/, "未请求 colo 时 ip6=1 仍照常追加");
});

test("final7 P-21: rank=off 不得丢探测默认运营商（默认 CT，8443 CT 死/CU 活）", async () => {
  const entries = [
    ["CN_PROBE_STATE", JSON.stringify({ defaultIsp: "ct" })],
    ["BEST_IPS", JSON.stringify([{ address: "5.5.5.5", port: 443, ports: [443, 8443], colo: "LAX", source: "pool" }])],
    ...feedbackEntries([
      fb("5.5.5.5", "LAX", { port: 443, ok: true, rtt: 50 }),
      fb("5.5.5.5", "LAX", { port: 8443, ok: false, rtt: null }),
      fb("5.5.5.5", "LAX", { port: 8443, ok: true, rtt: 50, region: "CN-CU" }),
    ]),
  ];
  const extra = { SUB_PREFERRED_PORTS: "8443,443", SUB_MIN_NODES: "1" };
  const def = await handleSub(authReq("/sub?type=vless"), subEnv(entries, extra));
  assert.equal(def.status, 503, "对照：默认 CT 路线下 8443 已判死，默认请求 503");
  for (const path of ["/sub?type=vless&rank=off", "/sub?type=vless&mode=sample&rank=off&n=10", "/sub?type=vless&rank=off&isp=ct"]) {
    const res = await handleSub(authReq(path), subEnv(entries, extra));
    assert.equal(res.status, 503, `${path} 不得输出默认运营商已判死的 8443`);
    assert.match(await res.text(), /NO_AVAILABLE_NODES/, path);
  }
  const cu = await handleSub(authReq("/sub?type=vless&rank=off&isp=cu"), subEnv(entries, extra));
  assert.equal(cu.status, 200, "显式 CU 路线下 8443 实测可用，rank=off 仍可输出");
  assert.match(await cu.text(), /5\.5\.5\.5/);
});
