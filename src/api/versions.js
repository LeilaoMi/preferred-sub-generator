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

  const cacheKey = auth.public ? publicCacheKey(request) : null;
  if (cacheKey) {
    const hit = await matchPublicEdgeCache(cacheKey);
    if (hit) return hit;
  }

  const url = new URL(request.url);
  const requested = Number(url.searchParams.get("n") || 30);
  const limit = Number.isFinite(requested) && requested > 0 ? Math.min(requested, MAX_VERSIONS) : 30;
  const versions = await readBestIpVersions(env.SUB_KV);

  const response = jsonResponse({ versions: versions.slice(0, limit), total: versions.length }, 200, auth.public ? { "Cache-Control": "public, max-age=60" } : { "Cache-Control": "private, no-store" });
  if (cacheKey && response.ok) await putPublicEdgeCache(cacheKey, response);
  return response;
}
