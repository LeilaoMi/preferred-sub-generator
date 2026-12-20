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
// 15 分钟窗口内错 5 次锁 15 分钟。KV 没有 CAS/原子自增，单键计数器跨 isolate 并发读-改-写会互相覆盖丢计数，
// 所以计数采取双轨：单键状态（快路径）+ 追加式尝试日志（每次错误写一条独立键、永不回写覆盖，覆盖丢的计数
// 由日志列表补齐）。判定锁定取两者最大值（另含单键 failures 达上限的信号）；任何状态损坏/缺字段/语义不可能、
// KV 读写/列表失败都按 503 拒绝，不按零状态放行。同 isolate 内的临界区另用串行锁包住，失败写后
// 还会复查一次并把日志推导的锁回写单键。残余：KV 最终一致（列表/读取可延迟约 60 秒），跨 isolate
// 同时在途的请求在任何写入可见前无法被原子拦住，超额量至多为在途并发数；顺序到达的请求一旦写入
// 可见即锁定。设置码建议 16 位以上随机串兜底。
// 锁自动过期，不会把部署者永久锁死；设置成功时先清日志并确认状态可写，再落 token。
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
  // 二轮复审：只有键不存在（null）才是「无状态」；空字符串、{}、缺字段/类型不对的对象都是损坏状态，
  // 一律按不可用拒绝，绝不能当零计数放行把已有锁洗掉。
  if (raw === null || raw === undefined) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw setupAttemptsUnavailable();
  const state = {};
  for (const field of ["failures", "windowStart", "blockedUntil"]) {
    const value = parsed[field];
    if (typeof value !== "number" || !Number.isFinite(value)) throw setupAttemptsUnavailable();
    state[field] = value;
  }
  // 语义不可能的状态（负数/非整数计数）同样按损坏拒绝，不能靠数值类型合法蒙混放行。
  if (!Number.isInteger(state.failures) || state.failures < 0 || state.windowStart < 0 || state.blockedUntil < 0) {
    throw setupAttemptsUnavailable();
  }
  return state;
}

// 追加式尝试日志：每条错误尝试写一个独立键（时间戳在键名里），任何 isolate 的回写都冲不掉别人的记录。
export const SETUP_ATTEMPT_LOG_PREFIX = "SETUP_ATTEMPT_LOG/";

async function listSetupAttemptLogKeys(env) {
  if (typeof env?.SUB_KV?.list !== "function") throw setupAttemptsUnavailable();
  const names = [];
  let cursor;
  try {
    do {
      const page = await env.SUB_KV.list({ prefix: SETUP_ATTEMPT_LOG_PREFIX, limit: 1000, cursor });
      for (const item of page?.keys || []) names.push(String(item?.name || ""));
      cursor = page?.list_complete ? undefined : page?.cursor;
    } while (cursor);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  return names;
}

async function listSetupAttemptTimes(env) {
  const names = await listSetupAttemptLogKeys(env);
  const times = [];
  for (const name of names) {
    const match = /(\d+)/.exec(name.slice(SETUP_ATTEMPT_LOG_PREFIX.length));
    if (match) times.push(Number(match[1]));
  }
  return times;
}

// 锁定判定取单键状态与尝试日志的最大值：单键计数即使被跨 isolate 覆盖丢了，日志条数仍能补上锁。
function effectiveSetupBlockedUntil(state, logTimes, now) {
  let blockedUntil = state?.blockedUntil > now ? state.blockedUntil : 0;
  // 语义一致性：failures 已达上限却没有 blockedUntil（被覆盖回 0 或矛盾状态），不能当作未锁定放行正确码；
  // 按窗口起点 + 窗口 + 锁时长重构锁定终点，窗口与锁都过期后自然失效，不会永久锁死。
  if (state && state.failures >= SETUP_MAX_FAILURES && !(state.blockedUntil > 0)) {
    const derived = state.windowStart + SETUP_WINDOW_MS + SETUP_LOCK_MS;
    if (derived > now) blockedUntil = Math.max(blockedUntil, derived);
  }
  const inWindow = logTimes.filter((at) => at > now - SETUP_WINDOW_MS);
  if (inWindow.length >= SETUP_MAX_FAILURES) {
    blockedUntil = Math.max(blockedUntil, inWindow.reduce((a, b) => Math.max(a, b), 0) + SETUP_LOCK_MS);
  }
  return blockedUntil;
}

function attemptLogSuffix() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues === "function") {
    return Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return "x";
}

async function recordSetupAttemptLog(env, now) {
  if (typeof env?.SUB_KV?.put !== "function") throw setupAttemptsUnavailable();
  const suffix = attemptLogSuffix();
  try {
    await env.SUB_KV.put(`${SETUP_ATTEMPT_LOG_PREFIX}${now}-${suffix}`, JSON.stringify({ at: now }), {
      expirationTtl: Math.ceil((SETUP_WINDOW_MS + SETUP_LOCK_MS) / 1000) + 120,
    });
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

async function clearSetupAttemptLog(env) {
  if (typeof env?.SUB_KV?.delete !== "function") throw setupAttemptsUnavailable();
  const names = await listSetupAttemptLogKeys(env);
  try {
    for (const name of names) await env.SUB_KV.delete(name);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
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
  // 先写追加日志再写单键计数：单键被跨 isolate 覆盖丢计数时，日志仍是完整的错误次数证据。
  // 任一步写不进 KV 就向上抛，本次请求按不可用拒绝，错误尝试不会悄悄变成放行。
  await recordSetupAttemptLog(env, now);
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
      const logTimes = await listSetupAttemptTimes(env);
      const blockedUntil = effectiveSetupBlockedUntil(attempts, logTimes, now);
      if (blockedUntil > now) {
        const retryAfter = Math.ceil((blockedUntil - now) / 1000);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
      }
      if (!setupCodeOk(env, body && body.setupCode)) {
        await recordSetupFailure(env, now, attempts);
        // 写后复查：并发/跨 isolate 时，本次写入落地后其他尝试可能已让日志条数或计数达到上限，
        // 复查到锁直接回 429（第 5 次错误使锁成立时本响应即为 429），并把日志推导出的锁定回写
        // 单键，让读不到最新日志列表、但读得到单键的 isolate 也能看到锁定。
        const afterState = await readSetupAttempts(env);
        const afterLogTimes = await listSetupAttemptTimes(env);
        const afterBlockedUntil = effectiveSetupBlockedUntil(afterState, afterLogTimes, now);
        if (afterBlockedUntil > now) {
          if (afterState) {
            const inWindowLogs = afterLogTimes.filter((at) => at > now - SETUP_WINDOW_MS).length;
            if (afterState.blockedUntil < afterBlockedUntil || afterState.failures < inWindowLogs) {
              await writeSetupAttempts(env, {
                failures: Math.max(afterState.failures, inWindowLogs),
                windowStart: afterState.windowStart,
                blockedUntil: afterBlockedUntil,
              });
            }
          }
          const retryAfter = Math.ceil((afterBlockedUntil - now) / 1000);
          return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
        }
        return jsonResponse({ error: "设置码不正确" }, 403);
      }
      const token = String(body && body.token ? body.token : "").trim();
      if (token.length < MIN_TOKEN_LENGTH) {
        return jsonResponse({ error: `管理 token 至少 ${MIN_TOKEN_LENGTH} 位` }, 400);
      }
      if (token.length > MAX_TOKEN_LENGTH) {
        return jsonResponse({ error: `管理 token 至多 ${MAX_TOKEN_LENGTH} 位` }, 400);
      }
      // 故障即拒绝：成功路径也先清尝试日志、确认尝试状态可写，任一步失败就 503 且不落 token
      // （日志先于 token 清理，失败时尝试状态原样保留，重试即可，不会出现正确码被误记为新一轮计数）。
      await clearSetupAttemptLog(env);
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
