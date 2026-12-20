import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse } from "../utils/response.js";

const MIN_TOKEN_LENGTH = 12;
const MAX_TOKEN_LENGTH = 128;

// 锁定条件：KV 已有哈希，或环境变量已配好（后者走原有路径，不需要再设置）
async function setupLocked(env) {
  if (env.SUB_TOKEN || env.SUB_TOKEN_NEXT) return true;
  // P-12 复审：KV 读失败向上抛，调用方按「设置状态不可用」回 503 拒绝处理，不再按未设置放行。
  return Boolean(await env.SUB_KV.get(KV_ADMIN_TOKEN_KEY));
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
// 15 分钟窗口内错 5 次锁 15 分钟，状态存 KV（所有 isolate 读同一份单键计数）。
// 复审后改为故障即拒绝：读/写尝试状态失败或存值损坏时，设置请求直接回 503，不再按无状态放行；
// 同 isolate 内的读-改-写用串行锁包住，并发请求不再互相覆盖计数。KV 本身没有 CAS/原子自增，
// 跨 isolate 极端并发下仍可能因最终一致性少算，残余由设置码长度（建议 16 位以上随机串）兜底。
// 锁自动过期，不会把部署者永久锁死；设置成功时先把尝试状态写成可写，再落 token 并清零。
export const SETUP_ATTEMPTS_KEY = "SETUP_ATTEMPTS";
const SETUP_MAX_FAILURES = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LOCK_MS = 15 * 60 * 1000;

function setupAttemptsUnavailable(error) {
  const err = new Error("setup attempts unavailable");
  err.code = "SETUP_ATTEMPTS_UNAVAILABLE";
  if (error !== undefined) err.cause = error;
  return err;
}

async function readSetupAttempts(env) {
  let raw;
  try {
    raw = await env.SUB_KV?.get(SETUP_ATTEMPTS_KEY);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  if (!parsed || typeof parsed !== "object") throw setupAttemptsUnavailable();
  const state = {};
  for (const field of ["failures", "windowStart", "blockedUntil"]) {
    const value = parsed[field] === undefined ? 0 : parsed[field];
    if (typeof value !== "number" || !Number.isFinite(value)) throw setupAttemptsUnavailable();
    state[field] = value;
  }
  return state;
}

async function writeSetupAttempts(env, state) {
  if (typeof env?.SUB_KV?.put !== "function") throw setupAttemptsUnavailable();
  try {
    await env.SUB_KV.put(SETUP_ATTEMPTS_KEY, JSON.stringify(state));
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

// 同 isolate 串行化「读尝试状态 → 判定 → 写回」，避免两个并发请求读到同一旧值后各写一次把计数覆盖掉。
let setupAttemptsChain = Promise.resolve();
function withSetupAttemptsLock(run) {
  const result = setupAttemptsChain.then(() => run());
  setupAttemptsChain = result.then(() => undefined, () => undefined);
  return result;
}

async function recordSetupFailure(env, now = Date.now(), preState = null) {
  const state = preState ? { ...preState } : { failures: 0, windowStart: now, blockedUntil: 0 };
  if (!state.windowStart || now - state.windowStart > SETUP_WINDOW_MS) {
    state.failures = 0;
    state.windowStart = now;
    state.blockedUntil = 0;
  }
  state.failures += 1;
  if (state.failures >= SETUP_MAX_FAILURES) state.blockedUntil = now + SETUP_LOCK_MS;
  // 写不进 KV 就向上抛：本次请求按不可用拒绝，错误尝试不会悄悄变成「没记下」的放行。
  await writeSetupAttempts(env, state);
  return state;
}

async function clearSetupAttempts(env) {
  try {
    await env.SUB_KV?.delete?.(SETUP_ATTEMPTS_KEY);
  } catch (error) {
    // token 已落 KV 时 setupLocked 即为真，残留尝试状态不再影响安全边界；但留痕便于排查。
    console.warn(`clear setup attempts failed: ${error?.message || error}`);
  }
}

export async function handleAdminSetupGet(request, env) {
  try {
    const locked = await setupLocked(env);
    return jsonResponse({ setupRequired: !locked, setupEnabled: !locked && String(env.SETUP_CODE || "").length >= 8 });
  } catch (error) {
    console.warn(`admin setup state unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}

export async function handleAdminSetupPost(request, env) {
  const rate = checkRateLimit(request);
  if (!rate.allowed) return jsonResponse({ error: rate.error }, rate.status);

  let locked;
  try {
    locked = await setupLocked(env);
  } catch (error) {
    console.warn(`admin setup state unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
  if (locked) {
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
  try {
    return await withSetupAttemptsLock(async () => {
      if (await setupLocked(env)) {
        return jsonResponse({ error: "管理 token 已设置，无需重复设置" }, 403);
      }
      const attempts = await readSetupAttempts(env);
      if (attempts?.blockedUntil > now) {
        const retryAfter = Math.ceil((attempts.blockedUntil - now) / 1000);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
      }
      if (!setupCodeOk(env, body && body.setupCode)) {
        await recordSetupFailure(env, now, attempts);
        return jsonResponse({ error: "设置码不正确" }, 403);
      }
      const token = String(body && body.token ? body.token : "").trim();
      if (token.length < MIN_TOKEN_LENGTH) {
        return jsonResponse({ error: `管理 token 至少 ${MIN_TOKEN_LENGTH} 位` }, 400);
      }
      if (token.length > MAX_TOKEN_LENGTH) {
        return jsonResponse({ error: `管理 token 至多 ${MAX_TOKEN_LENGTH} 位` }, 400);
      }
      // 故障即拒绝：成功路径也先确认尝试状态可写（KV put 能落盘），写不进就 503 且不落 token。
      await writeSetupAttempts(env, { failures: 0, windowStart: now, blockedUntil: 0 });
      await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, await sha256Hex(token));
      await clearSetupAttempts(env);
      return jsonResponse({ ok: true });
    });
  } catch (error) {
    console.warn(`admin setup unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}
