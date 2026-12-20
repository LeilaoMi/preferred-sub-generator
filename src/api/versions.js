import { requireReadAuth } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse, matchPublicEdgeCache, publicCacheKey, putPublicEdgeCache, unauthorizedResponse } from "../utils/response.js";
import { readBestIpVersions } from "./kv.js";

const MAX_VERSIONS = 100;

export async function handleVersions(request, env) {
  const auth = await requireReadAuth(request, env);
  if (!auth.authorized) return unauthorizedResponse();
  if (auth.public) {
    const readRate = checkRateLimit(request, { keyPrefix: "versions-anon-read", maxAttempts: 60, windowMs: 60_000, blockMs: 60_000 });
    if (!readRate.allowed) return jsonResponse({ error: readRate.error }, readRate.status);
  }

  const url = new URL(request.url);
  const requested = Number(url.searchParams.get("n") || 30);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_VERSIONS) : 30;
  // 缓存键用解析后的 limit 而非原始 n：非法 n（abc/-1）都回退 30、超限都截到 100，语义相同必须共键，
  // 否则换个非法 n 值就能换新键绕缓存、反复读 KV 版本索引（复审 P-09）。无关参数（version/type/net 等）
  // 同样不进键：本端点只读 n 的解析值，带垃圾参数不得另开缓存条目重复读 KV。
  const cacheKey = auth.public
    ? publicCacheKey(request, { keepParams: [], extras: { __n: limit } })
    : null;
  if (cacheKey) {
    const hit = await matchPublicEdgeCache(cacheKey);
    if (hit) return hit;
  }
  const versions = await readBestIpVersions(env.SUB_KV);

  const response = jsonResponse({ versions: versions.slice(0, limit), total: versions.length }, 200, auth.public ? { "Cache-Control": "public, max-age=60" } : { "Cache-Control": "private, no-store" });
  if (cacheKey && response.ok) await putPublicEdgeCache(cacheKey, response);
  return response;
}
