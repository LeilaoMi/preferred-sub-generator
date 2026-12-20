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
// Cue 2030：正确码 claim 还须独占——条件插入同时要求不存在在途 claim 与已发行标记
// （at=0 永久行），两个正确请求并发至多一个 claim 落库；胜者写 token 成功后把 claim
// 转成已发行标记，败者不会在 KV 最终一致窗口内读不到新 token 时再发行一遍并覆盖。
// Cue 1946 复核收口：未绑 D1 时不再回退 KV 计数——KV 是最终一致的、没有全局原子锁，
// 靠它无法承诺「错码不超过 5 次」的硬保证，所以没绑 SPEED_DB 的部署直接拒绝网页设置
// （回 503），请绑定 D1 或直接设置 SUB_TOKEN 环境变量。设置码建议 16 位以上随机串
// （部署清单必勾），≥8 位只是代码下限。锁自动过期，不会把部署者永久锁死。
const SETUP_MAX_FAILURES = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LOCK_MS = 15 * 60 * 1000;
// 在途 claim 有效期：claim 落库后若请求死在写 token 之前（崩溃/超时），其负行只挡
// TTL 这么久，不会把网页设置永久锁住；写 token 成功即转永久已发行标记（at=0），不再受 TTL 约束。
const SETUP_CLAIM_TTL_MS = 15 * 60 * 1000;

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

// 正确码 claim 的条件插入（Cue 2030 发 token 线性化点）：与错误落行同为单语句原子门控，
// 在「窗口内失败 <5」之外还要求不存在在途 claim（负值 at 行未过期）和已发行标记（at=0）。
// 两个正确请求并发时至多一条 claim 落库；败者按 diagnostics 分流：已发行回 403、
// 在途回 409、失败锁回 429（见 handleAdminSetupPost）。即便胜者已清表并在写 KV 的途中，
// 其 claim 负行仍在，败者在此就被挡住，不会等胜者写完、KV 又还没传播到败者 PoP 时
// 读到「未设置」再成功一遍并覆盖胜者的 token。
async function d1ConditionalClaim(env, now) {
  // 在途 claim 判定：负行 at=-t0 在 now-t0 < TTL 时仍在途，即 at < -(now-TTL) = TTL-now。
  const result = await env.SPEED_DB.prepare(
    "INSERT INTO setup_failures(at) SELECT ? WHERE (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ? AND NOT EXISTS (SELECT 1 FROM setup_failures WHERE at = 0 OR (at < 0 AND at < ?))",
  ).bind(-now, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES, SETUP_CLAIM_TTL_MS - now).run();
  return Number(result?.meta?.changes || 0);
}

// claim 落不进之后的归因读：只决定回哪种拒绝文案/状态码，不参与是否发 token 的判定
// （判定已在上面那条条件插入里原子完成），读失败按设置不可用向上抛回 503。
async function d1SetupClaimState(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let rows;
  try {
    rows = await env.SPEED_DB.prepare("SELECT at FROM setup_failures WHERE at <= 0 ORDER BY at DESC").bind().all();
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  const times = (rows?.results || []).map((row) => Number(row?.at)).filter((v) => Number.isFinite(v));
  if (times.includes(0)) return { state: "issued" };
  const activeClaims = times.filter((at) => at < 0 && now + at < SETUP_CLAIM_TTL_MS);
  if (activeClaims.length > 0) {
    const latestClaimAt = Math.max(...activeClaims.map((at) => -at));
    return { state: "in_progress", retryAfterMs: Math.max(1, SETUP_CLAIM_TTL_MS - (now - latestClaimAt)) };
  }
  return { state: "none" };
}

// best-effort 释放本次 claim：清表被拒/出错、写 token 失败恢复后调用。释放再失败只告警——
// 负行到期（TTL）后自动失效，不会永久挡住重试；但这条路径上 token 尚未落 KV。
async function d1ReleaseClaimBestEffort(env, claimAt) {
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
    await env.SPEED_DB.prepare("DELETE FROM setup_failures WHERE at = ?").bind(claimAt).run();
  } catch (error) {
    console.warn(`setup claim release failed: ${error?.message || error}`);
  }
}

// 已发行标记是否已落进 D1：回读诊断状态。读出错按未落记（调用方还会重试/走备用插入）。
async function d1IssuedMarkerPresent(env, now) {
  try {
    return (await d1SetupClaimState(env, now)).state === "issued";
  } catch {
    return false;
  }
}

// 写 token 后的已发行标记持久化（Cue 2044）：这是「至多发行一次」在 claim 到期后唯一的
// D1 状态，落不进绝不能吞掉——旧实现只告警还回 200，claim 到期后又退回依赖 KV 可见性，
// 陈旧读 miss 时第二个正确请求就能再发并覆盖第一个 token。现改为强制步骤：先把 claim
// 负行 UPDATE 成 at=0 并回读确认（至多 3 次；UPDATE 报错但实际生效也能在回读里认出）；
// claim 行已不在时备用 INSERT 一条 at=0 行再确认。两条路都没落成回 false，由调用方回滚
// 已写 KV 并回 503——回 200 必然意味着标记已在 D1 里（永久行，prune 不删它）。
async function d1PersistIssuedMarker(env, claimAt, now) {
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const result = await env.SPEED_DB.prepare("UPDATE setup_failures SET at = 0 WHERE at = ?").bind(claimAt).run();
      if (Number(result?.meta?.changes || 0) > 0 && (await d1IssuedMarkerPresent(env, now))) return true;
    } catch (error) {
      console.warn(`setup issuance marker update failed: ${error?.message || error}`);
    }
    if (await d1IssuedMarkerPresent(env, now)) return true;
  }
  try {
    await env.SPEED_DB.prepare("INSERT INTO setup_failures(at) VALUES (0)").bind().run();
  } catch (error) {
    console.warn(`setup issuance marker insert failed: ${error?.message || error}`);
  }
  return d1IssuedMarkerPresent(env, now);
}

async function d1ClaimCorrectAttempt(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let changes;
  try {
    changes = await d1ConditionalClaim(env, now);
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  await d1PruneSetupRows(env, now);
  if (changes > 0) return { claimed: true, blockedUntil: 0, claimAt: -now };
  const claimState = await d1SetupClaimState(env, now);
  if (claimState.state === "issued") return { claimed: false, state: "issued", blockedUntil: 0 };
  if (claimState.state === "in_progress") {
    return { claimed: false, state: "in_progress", retryAfterMs: claimState.retryAfterMs, blockedUntil: 0 };
  }
  const blockedUntil = await d1SetupBlockedUntil(env, now);
  return { claimed: false, state: "locked", blockedUntil: blockedUntil > now ? blockedUntil : now + 1000 };
}

async function d1ClearSetupAttempts(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  try {
    // 条件清表（Cue 2008 只删正行修订于 2030）：token 写在清表之后，清表被拒时 token
    // 根本还没落 KV、无需回滚。单语句内复查窗口内正失败数，满 5 条（锁已在 claim 与清表
    // 之间成立）时删 0 行；成功时只删窗口内正失败行，本次 claim 负行保留——它在写 token
    // 期间仍挡住另一个正确请求，写成功后转 at=0 已发行标记，changes 即删掉的正失败行数，
    // 写 token 万一失败调用方据此把计数恢复回去。changes=0 有两种可能（锁成立被拒，或
    // 窗口本无失败行），由调用方回读锁定状态区分。
    const result = await env.SPEED_DB
      .prepare("DELETE FROM setup_failures WHERE ((at > ? AND at > 0)) AND (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?")
      .bind(now - SETUP_WINDOW_MS, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES)
      .run();
    return result?.meta?.changes ?? 0;
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

// 清表前快照窗口内失败行时间戳：token 写失败时按这份快照把失败行恢复回去，计数不丢。
async function d1ListFailureTimes(env, now) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  let rows;
  try {
    rows = await env.SPEED_DB.prepare("SELECT at FROM setup_failures WHERE at > ? AND at > 0 ORDER BY at DESC LIMIT ?")
      .bind(now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES).all();
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
  return (rows?.results || []).map((row) => Number(row?.at)).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
}

async function d1RestoreFailureTimes(env, times) {
  await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  for (const at of times) {
    await env.SPEED_DB.prepare("INSERT INTO setup_failures(at) VALUES (?)").bind(at).run();
  }
}

// 不再需要 rollbackAdminToken（Cue 2008）：token KV 写是成功路径的最后一步——清表被拒、
// 清表出错、回读锁定状态失败都发生在写 token 之前，那些路径上 token 根本没落进 KV，
// 没有「已写 token 要删回去」的状态，也就不存在回滚删除失败时 token 残留的分支。
// 写 token 本身失败时计数由清表前快照恢复（见 handleAdminSetupPost）。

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
    // 原子占位门控（Cue 2030）：claim 条件插入同时挡住已成立的失败锁、在途的另一个正确
    // 请求与已发行标记——读判定时锁未成立、但第 5 次错误已在此前落库的正确码同样在此被拒，
    // 不落 token。已发行回 403、在途回 409、失败锁回 429。
    const claim = await d1ClaimCorrectAttempt(env, now);
    if (!claim.claimed) {
      if (claim.state === "issued") {
        return jsonResponse({ error: "管理 token 已设置，无需重复设置" }, 403);
      }
      if (claim.state === "in_progress") {
        const retryAfter = Math.max(1, Math.ceil((claim.retryAfterMs || 1000) / 1000));
        return jsonResponse({ error: `设置正在进行中，请在 ${retryAfter}s 后重试` }, 409);
      }
      const retryAfter = Math.ceil((claim.blockedUntil - now) / 1000);
      return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
    }
    // 顺序（Cue 2008/2030）：claim → 快照失败行 → 条件清表（只删正失败行，claim 负行保留
    // 到写 token 之后）→ 写 token。快照/清表本身出错回 503 前先释放 claim，token 尚未落 KV，
    // 不存在「已写 token 要回滚」的路径——回滚删除失败留 token 的分支从结构上消失。
    let failureTimes;
    try {
      failureTimes = await d1ListFailureTimes(env, now);
    } catch (error) {
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw error;
    }
    let cleared;
    try {
      cleared = await d1ClearSetupAttempts(env, now);
    } catch (error) {
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw error;
    }
    if (cleared === 0) {
      // changes=0 可能是锁在 claim 与清表之间成立被拒，也可能是窗口本无失败行；回读区分：
      // 已锁定或回读出错（无法确认未锁定）都保守回 429 并释放 claim；确认未锁定才继续写。
      let blockedNow;
      try {
        blockedNow = await d1SetupBlockedUntil(env, now);
      } catch {
        await d1ReleaseClaimBestEffort(env, claim.claimAt);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${Math.ceil(SETUP_LOCK_MS / 1000)}s 后重试` }, 429);
      }
      if (blockedNow > now) {
        await d1ReleaseClaimBestEffort(env, claim.claimAt);
        const retryAfter = Math.ceil((blockedNow - now) / 1000);
        return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
      }
    }
    // 清表成功后写 token。写失败时把失败行按快照恢复（含快照后至清表间并发落入而被删的
    // 正失败行：以 cleared 为准补足，时间戳用 now，锁定只会更保守）并释放 claim，计数不丢、
    // 同码可重试；恢复插入再失败属双故障，token 仍不落库、仅计数恢复不完整（残余见自报）。
    try {
      await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, await sha256Hex(token));
    } catch (error) {
      const restoreTimes = [...failureTimes];
      const deletedPositives = Math.max(0, cleared);
      while (restoreTimes.length < deletedPositives) restoreTimes.push(now);
      try {
        await d1RestoreFailureTimes(env, restoreTimes);
      } catch (restoreError) {
        console.warn(`setup failure restore failed: ${restoreError?.message || restoreError}`);
        await d1ReleaseClaimBestEffort(env, claim.claimAt);
        throw setupAttemptsUnavailable(restoreError);
      }
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw setupAttemptsUnavailable(error);
    }
    // 写 token 成功后把 claim 转成 at=0 已发行标记并回读确认（Cue 2044）：确认已持久化
    // 才回成功——此后 claim 到期、KV 陈旧读都挡不住第二次发行，永久标记在 D1 门控处挡（403）。
    // 持久化终极失败时回滚已写 KV 并回 503（绝不回 200）：回滚删成功才释放 claim 允许同码
    // 重试，删失败保留 claim 等其到期（token 从未对外披露），再失败属双故障残余。
    const markerPersisted = await d1PersistIssuedMarker(env, claim.claimAt, now);
    if (!markerPersisted) {
      let rolledBack = false;
      try {
        await env.SUB_KV.delete(KV_ADMIN_TOKEN_KEY);
        rolledBack = true;
      } catch (error) {
        console.warn(`setup token rollback failed: ${error?.message || error}`);
      }
      // 与写 token 失败同口径恢复失败行：这次发行没成功，计数不因回滚而归零。
      const restoreTimes = [...failureTimes];
      const deletedPositives = Math.max(0, cleared);
      while (restoreTimes.length < deletedPositives) restoreTimes.push(now);
      try {
        await d1RestoreFailureTimes(env, restoreTimes);
      } catch (restoreError) {
        console.warn(`setup failure restore failed: ${restoreError?.message || restoreError}`);
      }
      if (rolledBack) await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw setupAttemptsUnavailable(new Error("setup issuance marker unavailable"));
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    console.warn(`admin setup unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}
