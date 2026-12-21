import { requireReadAuth } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse, matchPublicEdgeCache, publicCacheKey, putPublicEdgeCache, unauthorizedResponse } from "../utils/response.js";
import { readBestIpsVersion } from "./kv.js";
import { loadIpScores } from "./ip-feedback.js";
import { filterNodesByColo, parseColoFilter, orderNodesByMeasurement } from "./node-filter.js";

const MAX_NODES = 50;
// rank=off 时允许拉整个过审池（上限 300），供国内本机 probe-ips.js --pool 全量实测
const MAX_POOL_NODES = 300;

export async function handleBest(request, env) {
  const auth = await requireReadAuth(request, env);
  if (!auth.authorized) return unauthorizedResponse();
  // P-09: 公开模式下匿名读加一道限流，响应允许边缘缓存 60 秒（带 token 的请求仍不缓存）
  if (auth.public) {
    const readRate = checkRateLimit(request, { keyPrefix: "best-anon-read", maxAttempts: 60, windowMs: 60_000, blockMs: 60_000 });
    if (!readRate.allowed) return jsonResponse({ error: readRate.error }, readRate.status);
  }

  // P-09 复审：公开响应除 Cache-Control 头外显式走 Cache API match/put；
  // 键含全部查询参数与 cf colo（colo=AUTO 时正文随请求机房变化），凭据参数已剔除。
  const cacheKey = auth.public
    ? publicCacheKey(request, { extras: { __cfcolo: String(request.cf?.colo || "") } })
    : null;
  if (cacheKey) {
    const hit = await matchPublicEdgeCache(cacheKey);
    if (hit) return hit;
  }

  const url = new URL(request.url);
  const requested = Number(url.searchParams.get("n") || 20);
  const maxNodes = url.searchParams.get("rank") === "off" ? MAX_POOL_NODES : MAX_NODES;
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, maxNodes) : 20;
  const version = url.searchParams.get("version") || "";
  let allNodes;
  try {
    allNodes = await readBestIpsVersion(env.SUB_KV, version);
  } catch (error) {
    // P-26: 非法 version 参数显式 400，不再拼任意键名读到别的快照或 500
    if (error?.code === "INVALID_VERSION") {
      return jsonResponse({ ok: false, code: "INVALID_VERSION", error: "Invalid version", message: "version must be a timestamp version id, BEST_IPS_<version>, or last" }, 400);
    }
    throw error;
  }

  const rawColo = url.searchParams.get("colo");
  const { requested: requestedColos, colos } = parseColoFilter(rawColo, request);

  let nodes = allNodes;
  let droppedUnreachable = 0;
  if (url.searchParams.get("rank") !== "off") {
    const { scores } = await loadIpScores(env);
    nodes = orderNodesByMeasurement(nodes, scores, { env });
    droppedUnreachable = allNodes.length - nodes.length;
  }
  const filtered = filterNodesByColo(nodes, colos);

  const slice = filtered.nodes.slice(0, limit);
  const measured = slice.filter((node) => node.userRtt != null).length;

  const filterInfo = rawColo
    ? {
        requested: requestedColos,
        resolved: colos,
        matched: filtered.matched,
        fallback: filtered.fallback || colos.length === 0,
        matchedCount: filtered.matchedCount,
        total: allNodes.length,
      }
    : undefined;

  const response = jsonResponse({
    nodes: slice,
    total: filtered.nodes.length,
    version: version || "current",
    measured,
    ...(droppedUnreachable > 0 ? { droppedUnreachable } : {}),
    ...(filterInfo ? { filter: filterInfo } : {}),
  }, 200, auth.public ? { "Cache-Control": "public, max-age=60" } : { "Cache-Control": "private, no-store" });
  if (cacheKey && response.ok) await putPublicEdgeCache(cacheKey, response);
  return response;
}
