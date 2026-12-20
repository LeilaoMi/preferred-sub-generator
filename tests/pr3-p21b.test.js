import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { handleSub } from "../src/api/sub.js";
import { summarizeIpScores } from "../src/api/ip-feedback.js";
import { buildVerifiedSnapshot } from "../src/api/cn-verified.js";
import { orderNodesByMeasurement, sampleNodes, selectVerifiedNodes, withPreferredPort } from "../src/api/node-filter.js";
import { pickTargets } from "../scripts/china-probe.js";

function mapKv(entries = []) {
  const data = new Map(entries);
  return { _data: data, async get(k) { return data.get(k) ?? null; }, async put(k, v) { data.set(k, v); } };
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

test("P-21b unit: output port is scored, a port measured dead on the output port is never emitted", () => {
  const at = new Date().toISOString();
  const scores = summarizeIpScores([
    { address: "1.2.3.4", port: 443, ok: true, rtt: 35, colo: "HKG", at },
    { address: "1.2.3.4", port: 8443, ok: false, rtt: 0, colo: "HKG", at },
    { address: "9.9.9.9", port: 443, ok: true, rtt: 50, colo: "HKG", at },
  ]);
  const deadOut = withPreferredPort({ address: "1.2.3.4", port: 443, ports: [443, 8443], source: "pool" }, [8443, 443]);
  assert.equal(deadOut.port, 8443);
  const alive = { address: "9.9.9.9", port: 443, ports: [443], source: "pool" };
  const selected = selectVerifiedNodes([deadOut, alive], scores, { limit: 10, env: {} });
  assert.deepEqual(selected.map((n) => n.address), ["9.9.9.9"]);
  assert.deepEqual(orderNodesByMeasurement([deadOut, alive], scores, { env: {} }).map((n) => n.address), ["9.9.9.9"]);
  assert.deepEqual(sampleNodes([deadOut, alive], { limit: 10, scores, env: {}, random: () => 0.5 }).map((n) => n.address), ["9.9.9.9"]);
  // single dead-output-port node: every path returns empty instead of falling back to the dead node
  assert.deepEqual(selectVerifiedNodes([deadOut], scores, { limit: 10, env: {} }), []);
  assert.deepEqual(orderNodesByMeasurement([deadOut], scores, { env: {} }), []);
  assert.deepEqual(sampleNodes([deadOut], { limit: 10, scores, env: {}, random: () => 0.5 }), []);
  // when the preferred port is the live one, selection and decoration agree on that port
  const liveOut = withPreferredPort({ address: "1.2.3.4", port: 443, ports: [443, 8443], source: "pool" }, [443, 8443]);
  const live = selectVerifiedNodes([liveOut], scores, { limit: 10, env: {} });
  assert.equal(live[0].port, 443);
  assert.equal(live[0].userRtt, 35);
});

test("P-21b /sub integration: preferred dead port is not emitted; single dead-output node is explicit 503", async () => {
  const at = new Date().toISOString();
  const feedback = [
    { at, address: "1.2.3.4", port: 443, colo: "HKG", region: "CN-CT", rtt: 35, ok: true, clientHash: "h1" },
    { at, address: "1.2.3.4", port: 8443, colo: "HKG", region: "CN-CT", rtt: 0, ok: false, clientHash: "h1" },
    { at, address: "5.5.5.5", port: 443, colo: "HKG", region: "CN-CT", rtt: 50, ok: true, clientHash: "h2" },
  ];
  const entries = [
    ["BEST_IPS", JSON.stringify([
      { address: "1.2.3.4", port: 443, ports: [443, 8443], colo: "HKG" },
      { address: "5.5.5.5", port: 443, ports: [443], colo: "HKG" },
    ])],
    ["IP_FEEDBACK", JSON.stringify(feedback)],
    ["CN_PROBE_FEEDBACK", JSON.stringify(feedback)],
  ];
  const preferredDead = await handleSub(authReq("/sub?type=vless"), subEnv(entries, { SUB_PREFERRED_PORTS: "8443,443" }));
  assert.equal(preferredDead.status, 200);
  const body = await preferredDead.text();
  assert.match(body, /5\.5\.5\.5/);
  assert.equal(body.includes("1.2.3.4:8443"), false, "dead preferred port 8443 must not be emitted for 1.2.3.4");

  const singleEntries = [
    ["BEST_IPS", JSON.stringify([{ address: "1.2.3.4", port: 443, ports: [443, 8443], colo: "HKG" }])],
    ["IP_FEEDBACK", JSON.stringify(feedback.slice(0, 2))],
    ["CN_PROBE_FEEDBACK", JSON.stringify(feedback.slice(0, 2))],
  ];
  const single = await handleSub(authReq("/sub?type=vless"), subEnv(singleEntries, { SUB_PREFERRED_PORTS: "8443,443" }));
  assert.equal(single.status, 503);
  assert.match(await single.text(), /NO_AVAILABLE_NODES/);
  const live443 = await handleSub(authReq("/sub?type=vless"), subEnv(singleEntries));
  assert.equal(live443.status, 200);
  assert.match(await live443.text(), /1\.2\.3\.4:443/);
});

test("P-21b snapshot: portless aggregate cannot duplicate an exact-port snapshot row", () => {
  const at = new Date().toISOString();
  const entries = [
    { address: "1.2.3.4", ok: true, rtt: 90, colo: "HKG", at },
    { address: "1.2.3.4", port: 443, ok: true, rtt: 40, colo: "HKG", at },
  ];
  const snapshot = buildVerifiedSnapshot(entries, [{ address: "1.2.3.4", port: 443 }], { now: Date.now() });
  const rows = snapshot.all.filter((item) => item.address === "1.2.3.4");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].port, 443);
  assert.equal(rows[0].rtt, 40);
});

test("P-21b pickTargets: tested/ok-before freshness is keyed by IP+port, not address", () => {
  const at = new Date().toISOString();
  const relayPool = [
    { address: "1.2.3.4", port: 443, pendingCn: true, source: "relay-x" },
    { address: "1.2.3.4", port: 8443, pendingCn: true, source: "relay-x" },
  ];
  const after443Tested = pickTargets(relayPool, [{ address: "1.2.3.4", port: 443, ok: false, at }], 0, 3, { now: Date.now() });
  assert.equal(after443Tested.targets[0].address, "1.2.3.4");
  assert.equal(after443Tested.targets[0].port, 8443, "443 being tested must not mark 8443 tested for the relay share");

  const plainPool = [
    { address: "1.2.3.4", port: 8443, source: "pool" },
    { address: "1.2.3.4", port: 443, source: "pool" },
    { address: "5.5.5.5", port: 443, source: "pool" },
  ];
  const after443Ok = pickTargets(plainPool, [{ address: "1.2.3.4", port: 443, ok: true, at }], 0, 3, { now: Date.now() });
  assert.equal(after443Ok.targets[0].port, 443, "freshness credit belongs to the tested port, not the whole address");
});

test("P-08b update workflow: unknown best-ips.txt age fails closed (skip sync), never syncs blind", () => {
  const yml = fs.readFileSync(new URL("../.github/workflows/update.yml", import.meta.url), "utf8");
  const sh = fs.readFileSync(new URL("../scripts/manual-source-age.sh", import.meta.url), "utf8");
  assert.match(yml, /fetch-depth: 0/);
  assert.match(yml, /manual-source-age\.sh/, "workflow delegates age judgement to the extracted script");
  assert.match(sh, /无法确定最后更新时间.*跳过同步，沿用现有 manual\.txt/);
  assert.equal((yml + sh).includes("本次仍同步"), false);
  assert.ok((sh.match(/SKIP_SYNC=1/g) || []).length >= 3, "future, stale and unknown-age branches all skip sync");
});
