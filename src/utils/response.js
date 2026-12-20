const SECURITY_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex,nofollow,noarchive",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
};

function withSecurityHeaders(headers = {}) {
  return { ...SECURITY_HEADERS, ...headers };
}

export function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: withSecurityHeaders({
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    }),
  });
}

export function textResponse(text, contentType = "text/plain; charset=utf-8") {
  return new Response(text, {
    headers: withSecurityHeaders({
      "Content-Type": contentType,
    }),
  });
}

export async function cachedTextResponse(text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const etag = `"${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)}"`;
  return new Response(text, {
    headers: withSecurityHeaders({
      "Content-Type": contentType,
      "Cache-Control": "public, max-age=600",
      "Vary": "User-Agent",
      "ETag": etag,
      ...extraHeaders,
    }),
  });
}

export async function privateTextResponse(text, contentType = "text/plain; charset=utf-8", extraHeaders = {}) {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest("SHA-256", data);
  const etag = `"${Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 32)}"`;
  return new Response(text, {
    headers: withSecurityHeaders({
      "Content-Type": contentType,
      "Cache-Control": "private, no-store",
      "Vary": "Authorization",
      "ETag": etag,
      ...extraHeaders,
    }),
  });
}

export function unauthorizedResponse() {
  return jsonResponse({ error: "Unauthorized" }, 401);
}

// P-09 复审：仅回 Cache-Control 头不能证明边缘真的缓存。仓库内可证实的路径是 Cache API 的显式 match/put
//（与 edgetunnel 旁路同一机制，Cloudflare Cache API 按数据中心存储并按 Cache-Control 的 max-age 过期）。
// 下面三个小工具只给「公开模式（auth.public）」响应使用：带有效 token 的响应不进缓存；
// 缓存键用剔除凭据参数（t/token）后的查询参数（按参数名稳定排序，重复参数顺序保留）+ 调用方附加项（推断格式、cf colo 等），
// 避免不同格式/不同机房请求共享同一份正文。Vary: User-Agent 再给任何一层共享缓存兜底。
// 公开缓存键的参数白名单：只保留处理器真正读取、会影响输出的参数
//（/sub 的 n/type/net/mode/colo/rank/isp/ip6/wrap，/best 的 n/rank/colo/version，/versions 的 n）。
// 名单外参数一律不进键：攻击者加 ?junk=随机值 变参绕过缓存增删缓存条目、放大 KV/D1 读的路径就此堵死（Hark C）。
// 代价是新增查询参数时必须同步扩名单，否则不同取值会共用缓存——超名单的参数被忽略前请先 grep 处理器的 searchParams 读取面。
export const PUBLIC_CACHE_PARAMS = ["n", "type", "net", "mode", "colo", "rank", "isp", "ip6", "wrap", "version"];

// /sub 专属键名单：在全局名单上再加上节点模板参数（uuid/sni/host/path/port/security，处理器经
// getNodeConfigFromUrl 实际读取——不同模板生成的正文不同，绝不能共键）。只给 /sub 用，不进全局名单：
// /best 不读这些参数，留在全局名单只会让攻击者用随机 uuid 变参绕过 /best 的缓存。
export const SUB_CACHE_PARAMS = [...PUBLIC_CACHE_PARAMS, "uuid", "sni", "host", "path", "port", "security"];

export function publicCacheKey(request, { stripParams = ["t", "token"], extras = {}, keepParams = PUBLIC_CACHE_PARAMS } = {}) {
  const url = new URL(request.url);
  // 只按参数名稳定排序，重复参数的相对顺序原样保留：处理器用 searchParams.get() 取第一个值，
  // ?n=1&n=2 与 ?n=2&n=1 语义不同，绝不能排序到同一个缓存键（复审 P-09）；不同名参数调序仍归一。
  const entries = [...url.searchParams.entries()]
    .filter(([name]) => !stripParams.includes(name) && keepParams.includes(name))
    .map(([name, value], index) => ({ name, value, index }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.index - b.index))
    .map(({ name, value }) => [name, value]);
  const params = new URLSearchParams(entries);
  for (const [name, value] of Object.entries(extras || {})) {
    if (value !== undefined && value !== null && String(value) !== "") params.append(name, String(value));
  }
  const query = params.toString();
  return new Request(`${url.origin}${url.pathname}${query ? `?${query}` : ""}`);
}

function edgeCacheStorage() {
  return typeof caches !== "undefined" ? caches.default : null;
}

export async function matchPublicEdgeCache(key) {
  const cache = edgeCacheStorage();
  if (!cache) return null;
  try {
    return await cache.match(key);
  } catch {
    return null;
  }
}

export async function putPublicEdgeCache(key, response) {
  const cache = edgeCacheStorage();
  if (!cache || !response?.ok) return false;
  try {
    const cached = new Response(response.clone().body, response);
    const vary = cached.headers.get("Vary") || "";
    if (!/(^|,\s*)User-Agent(,|$)/i.test(vary)) {
      cached.headers.set("Vary", vary ? `${vary}, User-Agent` : "User-Agent");
    }
    await cache.put(key, cached);
    return true;
  } catch {
    return false;
  }
}
