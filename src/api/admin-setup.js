import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse } from "../utils/response.js";

const MIN_TOKEN_LENGTH = 12;
const MAX_TOKEN_LENGTH = 128;

// 锁定条件：KV 已有哈希，或环境变量已配好（后者走原有路径，不需要再设置）
async function setupLocked(env) {
  if (env.SUB_TOKEN || env.SUB_TOKEN_NEXT) return true;
  try {
    return Boolean(await env.SUB_KV.get(KV_ADMIN_TOKEN_KEY));
  } catch {
    return false;
  }
}

// 防抢占：首次设置必须带部署者在 Pages 环境变量里配置的一次性设置码 SETUP_CODE。
// 没配 SETUP_CODE 时网页设置关闭（仍可直接配 SUB_TOKEN 环境变量）。
function setupCodeOk(env, candidate) {
  const expected = String(env.SETUP_CODE || "");
  const given = String(candidate || "");
  if (expected.length < 8 || given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) diff |= expected.charCodeAt(i) ^ given.charCodeAt(i);
  return diff === 0;
}

// P-12: 单 isolate 内存限流挡不住跨 isolate 爆破 SETUP_CODE。设置窗口期再加一层 KV 持久锁：
// 15 分钟窗口内错 5 次锁 15 分钟，状态存 KV（所有 isolate 读同一份；KV 最终一致，极端并发下计数可能略少于真实值，仍远强于纯内存）。
// 锁自动过期，不会把部署者永久锁死；设置成功后立即清零。
export const SETUP_ATTEMPTS_KEY = "SETUP_ATTEMPTS";
const SETUP_MAX_FAILURES = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LOCK_MS = 15 * 60 * 1000;

async function readSetupAttempts(env) {
  try {
    const raw = await env.SUB_KV?.get(SETUP_ATTEMPTS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return null;
    return {
      failures: Number.isFinite(parsed.failures) ? parsed.failures : 0,
      windowStart: Number.isFinite(parsed.windowStart) ? parsed.windowStart : 0,
      blockedUntil: Number.isFinite(parsed.blockedUntil) ? parsed.blockedUntil : 0,
    };
  } catch {
    return null;
  }
}

async function recordSetupFailure(env, now = Date.now()) {
  const state = (await readSetupAttempts(env)) || { failures: 0, windowStart: now, blockedUntil: 0 };
  if (!state.windowStart || now - state.windowStart > SETUP_WINDOW_MS) {
    state.failures = 0;
    state.windowStart = now;
    state.blockedUntil = 0;
  }
  state.failures += 1;
  if (state.failures >= SETUP_MAX_FAILURES) state.blockedUntil = now + SETUP_LOCK_MS;
  try {
    await env.SUB_KV?.put(SETUP_ATTEMPTS_KEY, JSON.stringify(state));
  } catch {
    // KV 写失败时退回单 isolate 限流，不因计数失败放行设置本身的校验
  }
  return state;
}

async function clearSetupAttempts(env) {
  try {
    await env.SUB_KV?.delete?.(SETUP_ATTEMPTS_KEY);
  } catch {
    // 清理失败不影响设置成功
  }
}

export async function handleAdminSetupGet(request, env) {
  const locked = await setupLocked(env);
  return jsonResponse({ setupRequired: !locked, setupEnabled: !locked && String(env.SETUP_CODE || "").length >= 8 });
}

export async function handleAdminSetupPost(request, env) {
  const rate = checkRateLimit(request);
  if (!rate.allowed) return jsonResponse({ error: rate.error }, rate.status);

  if (await setupLocked(env)) {
    return jsonResponse({ error: "管理 token 已设置，无需重复设置" }, 403);
  }

  if (String(env.SETUP_CODE || "").length < 8) {
    return jsonResponse({ error: "网页设置未开启：请在 Cloudflare Pages 环境变量里设置 SETUP_CODE（至少 8 位）后重新部署，或直接设置 SUB_TOKEN" }, 403);
  }
  // 只接受 application/json，挡住跨站表单/text/plain 伪造请求
  if (!String(request.headers.get("content-type") || "").toLowerCase().includes("application/json")) {
    return jsonResponse({ error: "Content-Type 必须是 application/json" }, 415);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON body" }, 400);
  }
  const now = Date.now();
  const attempts = await readSetupAttempts(env);
  if (attempts?.blockedUntil > now) {
    const retryAfter = Math.ceil((attempts.blockedUntil - now) / 1000);
    return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
  }
  if (!setupCodeOk(env, body && body.setupCode)) {
    await recordSetupFailure(env, now);
    return jsonResponse({ error: "设置码不正确" }, 403);
  }
  await clearSetupAttempts(env);
  const token = String(body && body.token ? body.token : "").trim();
  if (token.length < MIN_TOKEN_LENGTH) {
    return jsonResponse({ error: `管理 token 至少 ${MIN_TOKEN_LENGTH} 位` }, 400);
  }
  if (token.length > MAX_TOKEN_LENGTH) {
    return jsonResponse({ error: `管理 token 至多 ${MAX_TOKEN_LENGTH} 位` }, 400);
  }

  await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, await sha256Hex(token));
  return jsonResponse({ ok: true });
}
