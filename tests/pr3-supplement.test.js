import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { handleBest } from "../src/api/best.js";
import { handleSub } from "../src/api/sub.js";
import {
  collectCandidatesWithHealth,
  filterEdgeCandidates,
  isNonPublicAddress,
  parseCandidate,
} from "../scripts/lib/candidates.js";
import { buildUpdatePayload } from "../scripts/update-kv.js";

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
const twoNodes = () => [
  ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "HKG" }, { address: "1.1.1.2", port: 443, colo: "LAX" }])],
  ["IP_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG"), fb("1.1.1.2", "LAX")])],
  ["CN_PROBE_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG"), fb("1.1.1.2", "LAX")])],
];

test("P-22 supplement: /sub rank=off respects landing, /sub rank=off without landing keeps full pool, /best rank=off still pulls full pool", async () => {
  const landed = await handleSub(authReq("/sub?type=vless&rank=off"), subEnv(twoNodes(), { SUB_LANDING: "US" }));
  assert.equal(landed.status, 200);
  const landedText = await landed.text();
  assert.match(landedText, /1\.1\.1\.2/);
  assert.doesNotMatch(landedText, /1\.1\.1\.1/);

  const open = await handleSub(authReq("/sub?type=vless&rank=off"), subEnv(twoNodes()));
  assert.equal(open.status, 200);
  const openText = await open.text();
  assert.match(openText, /1\.1\.1\.1/);
  assert.match(openText, /1\.1\.1\.2/);

  const sampled = await handleSub(authReq("/sub?type=vless&mode=sample&rank=off&n=10"), subEnv(twoNodes(), { SUB_LANDING: "US" }));
  assert.equal(sampled.status, 200);
  const sampledText = await sampled.text();
  assert.match(sampledText, /1\.1\.1\.2/);
  assert.doesNotMatch(sampledText, /1\.1\.1\.1/);

  // /best?rank=off 是供 probe-ips 拉全池实测的口径，不应用落地白名单（与 /sub 区分）
  const best = await handleBest(authReq("/best?n=10&rank=off"), subEnv(twoNodes(), { SUB_LANDING: "US" }));
  assert.equal(best.status, 200);
  const bestText = await best.text();
  assert.match(bestText, /1\.1\.1\.1/);
  assert.match(bestText, /1\.1\.1\.2/);
});

test("P-22 supplement: landing-on rank=off and sample+rank=off with no proven node are explicit 503", async () => {
  const entries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.1.1.1", port: 443, colo: "HKG" }])],
    ["IP_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG")])],
    ["CN_PROBE_FEEDBACK", JSON.stringify([fb("1.1.1.1", "HKG")])],
  ];
  for (const path of ["/sub?type=vless&rank=off", "/sub?type=vless&mode=sample&rank=off&n=10"]) {
    const res = await handleSub(authReq(path), subEnv(entries, { SUB_LANDING: "US" }));
    assert.equal(res.status, 503, path);
    assert.match(await res.text(), /NO_AVAILABLE_NODES/);
  }
});

test("P-17 supplement: special-purpose IPv6 ranges inside global unicast are non-public; real global addresses stay public", () => {
  for (const bad of ["2001::1", "2001:0::1", "2001:10::1", "2001:20::1", "2001:2::1", "2001:db8::1", "2002::1", "3fff::1", "64:ff9b::10.0.0.1", "64:ff9b::1.1.1.1"]) {
    assert.equal(isNonPublicAddress(bad), true, bad);
  }
  for (const ok of ["2606:4700::1", "2001:4860:4860::8888", "2001:200::1", "1.1.1.1", "::ffff:1.1.1.1"]) {
    assert.equal(isNonPublicAddress(ok), false, ok);
  }
  const input = ["2001::1", "2001:10::1", "2002::1", "3fff::1", "64:ff9b::a00:1", "2606:4700::1", "2001:4860:4860::8888", "1.1.1.1"]
    .map((address) => ({ address, port: 443 }));
  const { candidates, dropped } = filterEdgeCandidates(input, { blacklist: [] });
  assert.deepEqual(candidates.map((c) => c.address), ["2606:4700::1", "2001:4860:4860::8888", "1.1.1.1"]);
  assert.equal(dropped.nonPublic, 5);
});

test("P-17 supplement: dotted-tail mapped/NAT64 text parses to a filterable address and is counted in dropped.nonPublic", async () => {
  assert.deepEqual(parseCandidate("::ffff:10.0.0.1"), { address: "10.0.0.1", port: null });
  assert.deepEqual(parseCandidate("::ffff:1.1.1.1"), { address: "1.1.1.1", port: null });
  assert.deepEqual(parseCandidate("[::ffff:192.168.0.1]:8443"), { address: "192.168.0.1", port: 8443 });
  assert.deepEqual(parseCandidate("64:ff9b::10.0.0.1"), { address: "64:ff9b::a00:1", port: null });

  const { candidates, dropped } = await collectCandidatesWithHealth({
    manualText: "10.0.0.1\n::ffff:192.168.0.1\n2001::1\n2002::1\n1.1.1.1\n",
    remoteSources: [],
  });
  assert.deepEqual(candidates.map((c) => c.address), ["1.1.1.1"]);
  assert.equal(dropped.nonPublic, 4);
});

test("P-17 supplement: update payload STATUS carries the aggregate dropped counts", async () => {
  const payload = await buildUpdatePayload({
    nodeConfig: { sni: "example.com", host: "example.com", security: "tls" },
    manualText: "10.0.0.1\n::ffff:192.168.0.1\n2001::1\n1.1.1.1\n2.2.2.2\n",
    remoteSources: [],
    checkOne: async () => ({ latency: 10, colo: "LAX", edgeVerified: true }),
    downloadSpeedImpl: async () => null,
    now: new Date("2026-06-03T00:00:00.000Z"),
  });
  const status = JSON.parse(payload.STATUS);
  assert.equal(status.dropped.nonPublic, 3);
  const best = JSON.parse(payload.BEST_IPS);
  assert.deepEqual(best.map((n) => n.address).sort(), ["1.1.1.1", "2.2.2.2"]);
});

test("P-31 supplement: test and deploy jobs pin the same tested SHA, deploy never checks out movable main", () => {
  const deploy = fs.readFileSync(new URL("../.github/workflows/deploy-pages.yml", import.meta.url), "utf8");
  assert.match(deploy, /outputs:\s*\n\s+sha:\s*\$\{\{ steps\.resolve-sha\.outputs\.sha \}\}/);
  assert.match(deploy, /id:\s*resolve-sha/);
  assert.match(deploy, /git rev-parse HEAD/);
  assert.match(deploy, /ref:\s*\$\{\{ needs\.test\.outputs\.sha \}\}/);
  assert.match(deploy, /needs:\s*test/);
  assert.doesNotMatch(deploy, /workflow_run:/);
  const deployJob = deploy.slice(deploy.indexOf("\n  deploy:"));
  assert.doesNotMatch(deployJob, /ref:\s*main\s*$/m);
  // test job 解析的是 main（全文件只应出现一次 ref: main，在 test job 的第一个 checkout）
  assert.equal((deploy.match(/ref:\s*main\s*$/gm) || []).length, 1);
});
