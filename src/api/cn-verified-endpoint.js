import { jsonResponse } from "../utils/response.js";
import { CN_VERIFIED_KEY, readSnapshot, SNAPSHOT_ISPS, SNAPSHOT_MAX_AGE_MS, snapshotList } from "./cn-verified.js";

// GET /cn-verified：社区实测池（默认关闭）。
// 打开方式：GitHub 变量 PUBLIC_CN_VERIFIED=1（china-probe 写进 CN_PROBE_STATE），或 Pages 环境变量同名。
// 只输出 IP、端口、国内延迟、成功率、落地机房，不含任何域名、UUID、token。
export async function handleCnVerified(request, env) {
  let enabled = env.PUBLIC_CN_VERIFIED === "1";
  if (!enabled) {
    try {
      const state = JSON.parse((await env.SUB_KV?.get?.("CN_PROBE_STATE")) || "{}");
      enabled = state.publicVerified === true;
    } catch {
      enabled = false;
    }
  }
  if (!enabled) return jsonResponse({ ok: false, error: "cn-verified is not public on this instance" }, 404);
  const snapshot = await readSnapshot(env.SUB_KV, CN_VERIFIED_KEY);
  if (!snapshot) return jsonResponse({ ok: false, error: "no data yet" }, 503);
  const strip = (list) => (Array.isArray(list) ? list : []).map(({ address, port, rtt, colo, successRate }) => ({ address, port, rtt, colo, successRate }));
  // P-08: 发布前剔除过期名单（按每份名单自己的时间戳走 snapshotList 同一口径），并把每份名单的时间戳
  // 一起发出去——导入方存下后仍按名单年龄过期，旧 CT 名单不会靠发布方的 updatedAt 复活
  const published = { updatedAt: snapshot.updatedAt };
  const now = Date.now();
  for (const key of ["all", ...SNAPSHOT_ISPS]) {
    published[key] = strip(snapshotList(snapshot, key === "all" ? null : key, { now }));
    const stampKey = `${key}At`;
    const rawStamp = stampKey in snapshot ? snapshot[stampKey] : snapshot.updatedAt;
    const stampMs = Date.parse(rawStamp || "");
    // 契约（docs/reference.md）：时间戳缺失/非法或已过期被剔除时发 null，不能把旧时间当有效时间发出去；
    // 名单本身新鲜但为空（这轮没测到）时仍保留真实时间戳，二者不要混。
    published[stampKey] = Number.isFinite(stampMs) && now - stampMs <= SNAPSHOT_MAX_AGE_MS ? rawStamp : null;
  }
  const response = jsonResponse(published);
  response.headers.set("Cache-Control", "public, max-age=600");
  response.headers.set("Access-Control-Allow-Origin", "*");
  return response;
}
