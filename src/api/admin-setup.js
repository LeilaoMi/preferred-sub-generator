import { KV_ADMIN_TOKEN_KEY, sha256Hex } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { jsonResponse } from "../utils/response.js";
import { ensureD1Schema } from "./speedtest-db.js";

const MIN_TOKEN_LENGTH = 12;
const MAX_TOKEN_LENGTH = 128;

// 锁定条件：KV 已有哈希，或环境变量已配好（后者走原有路径，不需要再设置）
// KV 读失败向上抛，调用方按「设置状态不可用」回 503 拒绝处理，不按未设置放行。
async function setupLocked(env) {
  if (env.SUB_TOKEN || env.SUB_TOKEN_NEXT) return true;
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

// P-12 单 isolate 内存限流挡不住跨 isolate 爆破 SETUP_CODE。15 分钟窗口内错满 5 次锁定
// （锁至窗口内最早一行失败时间 + 锁时长）。计数后端只有一档：绑了 SPEED_DB（D1）时用
// setup_failures 追加行 + 单语句条件 INSERT 门控——错误尝试只有窗口内失败行 <5 时才落行
// （第 5 行落库即锁定），正确码发 token 前也须先以同一条件 INSERT 占位（负值 at 行，
// 不计失败数）：锁已成立时占位落不进、直接 429 且不落 token。单语句在 D1/SQLite 内原子
// 执行，「判失败数 <5」与「本行落库」不可分割，跨 isolate 并发也不丢数。
// Cue 1946 复核收口：未绑 D1 时不再回退 KV 计数——KV 是最终一致的、没有全局原子锁，
// 靠它无法承诺「错码不超过 5 次」的硬保证，所以没绑 SPEED_DB 的部署直接拒绝网页设置
// （回 503），请绑定 D1 或直接设置 SUB_TOKEN 环境变量。设置码建议 16 位以上随机串
// （部署清单必勾），≥8 位只是代码下限。锁自动过期，不会把部署者永久锁死。
const SETUP_MAX_FAILURES = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LOCK_MS = 15 * 60 * 1000;

function setupAttemptsUnavailable(error) {
  const err = new Error("setup attempts unavailable");
  err.code = "SETUP_ATTEMPTS_UNAVAILABLE";
  if (error !== undefined) err.cause = error;
  return err;
}

// ---- P-12：D1 原子计数（唯一计数后端，setup 端点必须绑定 SPEED_DB）----
// setup_failures 只追加不覆盖。锁定判定＝窗口内最近 5 条失败行里最老一行的时间 + 锁时长
// （锁至窗口内最早一行失败时间 + 锁时长，不是第 5 次错误时刻起锁）。追加必须用单语句条件
// INSERT 门控：「先 SELECT 判 <5、再单独 INSERT」在跨 isolate 并发下不是原子的——两个
// isolate 都读到 4 条时可双双继续（错码多放一次、正确码在锁成立后仍落 token）。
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

// 正确码发 token 前的原子占位：与错误落行共用同一条件语句——锁已成立（窗口内失败 ≥5）时
// 占位落不进，本次正确码必须拒绝，即便它在读锁定判定时还读到旧快照、锁在之后才由第 5 次
// 错误落库成立。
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
    // 调用方据 changes===0 回读锁定判定并回 429、回滚已写 token——无条件 DELETE 会吞掉并发落入的第 5 条。
    const result = await env.SPEED_DB
      .prepare("DELETE FROM setup_failures WHERE (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?")
      .bind(now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES)
      .run();
    return result?.meta?.changes ?? 0;
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

// token 已写进 KV 但本次设置最终判定失败（清表被拒或清表出错）时，把 token 键删回去，
// 使本次请求不留下「回了错但 token 已生效」的状态。回滚删除再失败就向上抛 503——
// 此时 token 键可能仍在，但这次设置不会被报成功，部署者用 GET 看 setupRequired 即可核对。
async function rollbackAdminToken(env) {
  try {
    await env.SUB_KV.delete(KV_ADMIN_TOKEN_KEY);
  } catch (error) {
    console.warn(`rollback admin token failed: ${error?.message || error}`);
    throw setupAttemptsUnavailable(error);
  }
}

export async function handleAdminSetupGet(request, env) {
  try {
    const locked = await setupLocked(env);
    // setupEnabled 与 POST 同口径：没绑 D1 时网页设置会被拒绝（503），GET 不报可用。
    const d1Ready = Boolean(env.SPEED_DB?.prepare);
    return jsonResponse({ setupRequired: !locked, setupEnabled: !locked && d1Ready && String(env.SETUP_CODE || "").length >= 8 });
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
  // 硬保证门槛：计数只认 D1 原子档。未绑 SPEED_DB（D1）时拒绝受理——KV 最终一致、无全局
  // 原子锁，没有「错码不超过 5 次」的硬保证；部署者请绑定 D1，或直接设置 SUB_TOKEN。
  if (!env.SPEED_DB?.prepare) {
    return jsonResponse({ error: "网页设置需要绑定 SPEED_DB（D1）才能受理，请先绑定 D1 或直接设置 SUB_TOKEN 环境变量" }, 503);
  }
  const now = Date.now();
  try {
    if (await setupLocked(env)) {
      return jsonResponse({ error: "管理 token 已设置，无需重复设置" }, 403);
    }
    const blockedUntil = await d1SetupBlockedUntil(env, now);
    if (blockedUntil > now) {
      const retryAfter = Math.ceil((blockedUntil - now) / 1000);
      return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
    }
    if (!setupCodeOk(env, body && body.setupCode)) {
      const afterBlockedUntil = await d1RecordSetupFailure(env, now);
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
    // 原子占位门控：读判定时锁未成立、但第 5 次错误已在此前落库的正确码同样在此被拒，不落 token。
    const claim = await d1ClaimCorrectAttempt(env, now);
    if (!claim.claimed) {
      const retryAfter = Math.ceil((claim.blockedUntil - now) / 1000);
      return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
    }
    // 顺序要点（Cue 1946）：先写 token、再条件清表。token 写失败时清表还没跑，失败行与
    // 本次占位行原样保留、计数不丢，部署者修好 KV 后对同一正确码重试即可恢复（不会被
    // 「正确码也被误记成新一轮计数」或「计数被清掉重开窗口」任何一种方式坑到）。
    // 清表被拒（claims 与 token 写之间落入第 5 条错误）或清表出错时回滚删掉刚写的 token，
    // 本次按未成功处理、失败行不被吞。
    await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, await sha256Hex(token));
    let cleared;
    try {
      cleared = await d1ClearSetupAttempts(env, now);
    } catch (error) {
      await rollbackAdminToken(env);
      throw error;
    }
    if (cleared === 0) {
      const blockedNow = await d1SetupBlockedUntil(env, now);
      if (blockedNow > now) {
        await rollbackAdminToken(env);
        const retryAfter = Math.ceil((blockedNow - now) / 1000);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
      }
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    console.warn(`admin setup unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}
