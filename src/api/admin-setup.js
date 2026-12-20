import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse } from "../utils/response.js";
import { ensureD1Schema } from "./speedtest-db.js";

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

// P-12: 单 isolate 内存限流挡不住跨 isolate 爆破 SETUP_CODE。15 分钟窗口内错满 5 次锁定（锁至窗口内最早一行失败时间 + 锁时长），
// 计数后端两档：绑了 SPEED_DB（D1）时用 setup_failures 追加行 + 单语句条件 INSERT 门控——
// 错误尝试只有窗口内失败行 <5 时才落行（第 5 行落库即锁定），正确码发 token 前也须先以条件
// INSERT 占位（负值 at 行，不计失败数）：锁已成立时占位落不进、直接 429 且不落 token。
// 单语句在 D1/SQLite 内原子执行，「判失败数 <5」与「本行落库」不可分割，跨 isolate 并发也不丢数（硬保证）；
// 没绑 D1 时回退 KV 双轨：单键状态（快路径）+ 追加式尝试日志（每条独立键），判定取单键状态、
// failures 信号与日志条数的最大值；同 isolate 临界区用串行锁，失败写后复查并把日志推导的锁回写单键。
// 残余只存在于 KV 回退档：KV 读取/列表最终一致可延迟约 60 秒，且对顺序请求同样成立——每个传播
// 窗口内、每个还没看到写入的接入点可各自再吃约 5 次，总上界约 5 × 可达接入点数（每传播窗口一轮），
// 与在途并发数无关（按 KV 最终一致官方口径推算，未在真实多 PoP 实测）。状态损坏/缺字段/语义不可能、
// 任一后端读写失败都按 503 拒绝，不按零状态放行。设置码建议 16 位以上随机串（部署清单必勾），
// ≥8 位只是代码下限。锁自动过期，不会把部署者永久锁死；设置成功时先清计数再落 token。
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

// ---- P-12 all 单：D1 原子计数档（绑 SPEED_DB 时优先）----
// setup_failures 只追加不覆盖。锁定判定＝窗口内最近 5 条失败行里最老一行的时间 + 锁时长
// （锁至窗口内最早一行失败时间 + 锁时长，不是第 5 次错误时刻起锁）。追加必须用单语句条件 INSERT 门控（见 d1ConditionalAppend）：
// 「先 SELECT 判 <5、再单独 INSERT」在跨 isolate 并发下不是原子的——两个 isolate 都读到 4 条时
// 可双双继续（错码多放一次、正确码在锁成立后仍落 token），复审（Cue）已在受控 mock 中复现。
// 条件语句把判定与落行压进同一语句原子完成，后到者必然看到先落库的行。
const SETUP_D1_SCHEMA = [
  "CREATE TABLE IF NOT EXISTS setup_failures (at INTEGER NOT NULL)",
  "CREATE INDEX IF NOT EXISTS idx_setup_failures_at ON setup_failures (at)",
];
const setupD1Ensured = new WeakSet();

async function d1SetupBlockedUntil(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let rows;
  try {
    rows = await env.SPEED_DB.prepare("SELECT at FROM setup_failures WHERE at > ? AND at > 0 ORDER BY at DESC LIMIT ?")
      .bind(now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES).all();
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  const times = (rows?.results || []).map((row) => Number(row?.at)).filter((v) => Number.isFinite(v));
  if (times.length < SETUP_MAX_FAILURES) return 0;
  return Math.min(...times) + SETUP_LOCK_MS;
}

// 单语句条件追加：失败数＝窗口内正值 at 行数；计数判定与本行写入在同一语句内原子完成。
// 正值 at＝错误尝试；负值 at＝正确码占位行（-now，只参与本次门控、不计失败数，成功清表时一并删）。
async function d1ConditionalAppend(env, atValue, now) {
  const result = await env.SPEED_DB.prepare(
    "INSERT INTO setup_failures(at) SELECT ? WHERE (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?",
  ).bind(atValue, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES).run();
  return Number(result?.meta?.changes || 0);
}

async function d1PruneSetupRows(env, now) {
  // 只删过期行：正值行删窗口+锁时长之外，负值占位行删其时刻（-at）在窗口+锁时长之外的行。
  // 清理失败不影响安全性（锁定判定只看窗口内行数），仅留痕。
  try {
    await env.SPEED_DB.prepare("DELETE FROM setup_failures WHERE (at > 0 AND at < ?) OR (at < 0 AND at > ?)")
      .bind(now - SETUP_WINDOW_MS - SETUP_LOCK_MS, -(now - SETUP_WINDOW_MS - SETUP_LOCK_MS)).run();
  } catch (error) {
    console.warn(`setup failures cleanup failed: ${error?.message || error}`);
  }
}

async function d1RecordSetupFailure(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let changes;
  try {
    changes = await d1ConditionalAppend(env, now, now);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  await d1PruneSetupRows(env, now);
  const blockedUntil = await d1SetupBlockedUntil(env, now);
  if (changes === 0 && blockedUntil <= now) return now + 1000;
  return blockedUntil;
}

// 正确码发 token 前的原子占位：与错误落行共用同一条件语句——锁已成立（窗口内失败 ≥5）时占位落不进，
// 本次正确码必须拒绝，即便它在读锁定判定时还读到旧快照、锁在之后才由第 5 次错误落库成立。
async function d1ClaimCorrectAttempt(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let changes;
  try {
    changes = await d1ConditionalAppend(env, -now, now);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  await d1PruneSetupRows(env, now);
  if (changes > 0) return { claimed: true, blockedUntil: 0 };
  const blockedUntil = await d1SetupBlockedUntil(env, now);
  return { claimed: false, blockedUntil: blockedUntil > now ? blockedUntil : now + 1000 };
}

async function d1ClearSetupAttempts(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  try {
    // 条件清表：单语句内复查窗口内正失败数，满 5 条（锁已在 claim 与清表之间成立）时删 0 行，
    // 调用方据 changes===0 回读锁定判定并回 429，不落 token——无条件 DELETE 会吞掉并发落入的第 5 条。
    const result = await env.SPEED_DB
      .prepare("DELETE FROM setup_failures WHERE (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?")
      .bind(now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES)
      .run();
    return result?.meta?.changes ?? 0;
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

async function kvSetupBlockedUntil(env, now) {
  const attempts = await readSetupAttempts(env);
  const logTimes = await listSetupAttemptTimes(env);
  return effectiveSetupBlockedUntil(attempts, logTimes, now);
}

async function kvRecordSetupFailure(env, now) {
  const attempts = await readSetupAttempts(env);
  await recordSetupFailure(env, now, attempts);
  // 写后复查：本次写入落地后其他尝试可能已让日志条数或计数达到上限，复查到锁直接回 429
  // （第 5 次错误使锁成立时本响应即为 429），并把日志推导的锁回写单键，让读不到最新日志列表、
  // 但读得到单键的 isolate 也能看到锁定。
  const afterState = await readSetupAttempts(env);
  const afterLogTimes = await listSetupAttemptTimes(env);
  const afterBlockedUntil = effectiveSetupBlockedUntil(afterState, afterLogTimes, now);
  if (afterBlockedUntil > now && afterState) {
    const inWindowLogs = afterLogTimes.filter((at) => at > now - SETUP_WINDOW_MS).length;
    if (afterState.blockedUntil < afterBlockedUntil || afterState.failures < inWindowLogs) {
      await writeSetupAttempts(env, {
        failures: Math.max(afterState.failures, inWindowLogs),
        windowStart: afterState.windowStart,
        blockedUntil: afterBlockedUntil,
      });
    }
  }
  return afterBlockedUntil;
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
      const useD1Attempts = Boolean(env.SPEED_DB?.prepare);
      const blockedUntil = useD1Attempts ? await d1SetupBlockedUntil(env, now) : await kvSetupBlockedUntil(env, now);
      if (blockedUntil > now) {
        const retryAfter = Math.ceil((blockedUntil - now) / 1000);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
      }
      if (!setupCodeOk(env, body && body.setupCode)) {
        const afterBlockedUntil = useD1Attempts ? await d1RecordSetupFailure(env, now) : await kvRecordSetupFailure(env, now);
        if (afterBlockedUntil > now) {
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
      if (useD1Attempts) {
        // 原子占位门控：读判定时锁未成立、但第 5 次错误已在此前落库的正确码同样在此被拒，不落 token。
        const claim = await d1ClaimCorrectAttempt(env, now);
        if (!claim.claimed) {
          const retryAfter = Math.ceil((claim.blockedUntil - now) / 1000);
          return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
        }
        const cleared = await d1ClearSetupAttempts(env, now);
        if (cleared === 0) {
          const blockedNow = await d1SetupBlockedUntil(env, now);
          if (blockedNow > now) {
            const retryAfter = Math.ceil((blockedNow - now) / 1000);
            return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
          }
        }
      } else {
        await clearSetupAttemptLog(env);
        await writeSetupAttempts(env, { failures: 0, windowStart: now, blockedUntil: 0 });
      }
      await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, await sha256Hex(token));
      if (!useD1Attempts) await clearSetupAttempts(env);
      return jsonResponse({ ok: true });
    });
  } catch (error) {
    console.warn(`admin setup unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}
