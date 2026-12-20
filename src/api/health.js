import { requireAuthAsync } from "../security/auth.js";
import { jsonResponse, unauthorizedResponse } from "../utils/response.js";
import { getNodeConfig, validateNodeConfig } from "../config/nodes.js";

async function readHealthDetails(env) {
  let configOk = false;
  let configWarnings = [];
  try {
    const config = getNodeConfig(env);
    configWarnings = validateNodeConfig(config);
    configOk = !configWarnings.some((w) => w.level === "error");
  } catch {
    configOk = false;
  }
  const bestIpsRaw = await env.SUB_KV.get("BEST_IPS");
  let bestIpsCount = 0;

  try {
    const parsed = JSON.parse(bestIpsRaw || "[]");
    bestIpsCount = Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    bestIpsCount = 0;
  }

  // STATUS 新旧：与 /status 同用 12 小时 stale 口径；缺失/不可解析/过期都不报健康（P-04/P-37）
  let statusUpdatedAt = null;
  let statusAgeSeconds = null;
  let statusStale = false;
  try {
    const rawStatus = await env.SUB_KV?.get?.("STATUS");
    const parsedStatus = rawStatus ? JSON.parse(rawStatus) : null;
    statusUpdatedAt = parsedStatus?.updatedAt || null;
    const ts = Date.parse(statusUpdatedAt || "");
    if (Number.isFinite(ts)) {
      const nowMs = Date.now();
      statusAgeSeconds = Math.max(0, Math.round((nowMs - ts) / 1000));
      statusStale = nowMs - ts > 12 * 60 * 60 * 1000;
    }
  } catch {
    // STATUS 损坏按缺失处理：statusAgeSeconds 保持 null，ok 为 false
  }
  // VLESS_* 已改为可选（首页用户粘贴节点 / edgetunnel 占位模板），健康只看 IP 池
  // 是否有可用且新鲜的数据；configOk/configWarnings 保留为 /full 的参考信息（P-04）
  const ok = bestIpsCount > 0 && statusAgeSeconds !== null && !statusStale;
  return { ok, kv: true, configOk, configWarnings, bestIpsCount, statusUpdatedAt, statusAgeSeconds, statusStale };
}

export async function handleHealth(request, env) {
  const url = new URL(request.url);
  const details = await readHealthDetails(env);

  if (url.pathname.endsWith("/full")) {
    const auth = await requireAuthAsync(request, env);
    if (!auth.authorized) return unauthorizedResponse();
    return jsonResponse(details, details.ok ? 200 : 503);
  }

  return jsonResponse({ ok: details.ok }, details.ok ? 200 : 503);
}
