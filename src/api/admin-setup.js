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
// （带本请求 claim 时刻编码的永久行），两个正确请求并发至多一个 claim 落库；胜者写 token 成功后把 claim
// 转成已发行标记，败者不会在 KV 最终一致窗口内读不到新 token 时再发行一遍并覆盖。
// Cue 1946 复核收口：未绑 D1 时不再回退 KV 计数——KV 是最终一致的、没有全局原子锁，
// 靠它无法承诺「错码不超过 5 次」的硬保证，所以没绑 SPEED_DB 的部署直接拒绝网页设置
// （回 503），请绑定 D1 或直接设置 SUB_TOKEN 环境变量。设置码建议 16 位以上随机串
// （部署清单必勾），≥8 位只是代码下限。锁自动过期，不会把部署者永久锁死。
const SETUP_MAX_FAILURES = 5;
const SETUP_WINDOW_MS = 15 * 60 * 1000;
const SETUP_LOCK_MS = 15 * 60 * 1000;
// 在途 claim 有效期：claim 落库后若请求死在写 token 之前（崩溃/超时），其负行只挡
// TTL 这么久，不会把网页设置永久锁住；独立的永久已发行标记行在写 token 前
// 先落库（Cue 2054），不受 TTL 约束（超宽限且 KV 无 token 时可恢复删除，见 SETUP_ISSUED_RECOVERY_MS），写 token 成功后再删本次 claim 负行。
const SETUP_CLAIM_TTL_MS = 15 * 60 * 1000;
// 已发行标记编码：标记行 at = -(SETUP_ISSUED_BASE + 本请求 claim 时刻ms) = claimAt - BASE。
// 用 claim 时刻而非判定时刻派生标记值，是让 INSERT 结果未知时的回读只认本请求值：竞争者
// 必须等本 claim 过期后才能落自己的 claim，其 claim 时刻至少晚一个 TTL，派生标记值必不相同
// （Cue 2127）。BASE 大于任何 epoch 毫秒，claim 负行（-now）永远落不进标记取值范围，两类行
// 可由值域区分。恢复宽限自 claim 时刻起算；标记至多在 claim 后一个 TTL 内落库，所以实际恢复
// 等待是 45–60 分钟，仍远大于 KV 传播窗口：发行中断（标记已落、KV token 未写成）或撤标记
// 终极失败后，标记超过恢复宽限且 KV 仍无 token 时，同码重试可条件删除旧标记重新发行。
const SETUP_ISSUED_BASE = 4000000000000;
const SETUP_ISSUED_RECOVERY_MS = 60 * 60 * 1000;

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
// 正值 at＝错误尝试；负值 at＝正确码占位行（-now，只参与本次门控、不计失败数，写 token 成功后单独删）。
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

// 正确码 claim 的条件插入（发 token 线性化链第一环）：与错误落行同为单语句原子门控，
// 在「窗口内失败 <5」之外还要求不存在在途 claim（负值 at 行未过期、且不在已发行标记值域内）
// 和宽限内已发行标记（at < -BASE 且内嵌 claim 时刻距今 < 宽限）。过期超过宽限的旧标记不挡 claim——
// 其条件删除在 claim 落库后、标记插入前执行（见 d1DeleteExpiredIssuedMarkers）。
// 两个正确请求并发时至多一条 claim 落库；败者按 diagnostics 分流：已发行回 403、
// 在途回 409、失败锁回 429（见 handleAdminSetupPost）。胜者在写 KV 的途中 claim 负行仍在
// （标记行先落、claim 行写成功后才删），败者在此就被挡住，不会等胜者写完、KV 又还没传播到
// 败者 PoP 时读到「未设置」再成功一遍并覆盖胜者的 token。
async function d1ConditionalClaim(env, now) {
  // 在途 claim 判定：负行 at=-t0 在 now-t0 < TTL 时仍在途，即 at < -(now-TTL) = TTL-now。
  // 已发行标记判定：at < -BASE 且内嵌 claim 时刻（-at-BASE）距今 < 宽限，即 at < -(BASE+now-宽限)。
  const result = await env.SPEED_DB.prepare(
    "INSERT INTO setup_failures(at) SELECT ? /*setup-claim*/ WHERE (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ? AND NOT EXISTS (SELECT 1 FROM setup_failures WHERE at < ? AND at < ?) AND NOT EXISTS (SELECT 1 FROM setup_failures WHERE at < 0 AND at > ? AND at < ?)",
  ).bind(-now, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES, -SETUP_ISSUED_BASE, -(SETUP_ISSUED_BASE + now - SETUP_ISSUED_RECOVERY_MS), -SETUP_ISSUED_BASE, SETUP_CLAIM_TTL_MS - now).run();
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
  // 已发行标记行（at < -BASE，内嵌 claim 时刻 = -at-BASE）：宽限内报已发行，超宽限置 expiredIssued
  // 供恢复路径识别（handler 只在 KV 无 token 时走到这里，见 d1DeleteExpiredIssuedMarkers）。
  const issuedMarks = times.filter((at) => at < -SETUP_ISSUED_BASE);
  const freshIssued = issuedMarks.some((at) => now - (-at - SETUP_ISSUED_BASE) < SETUP_ISSUED_RECOVERY_MS);
  const expiredIssued = issuedMarks.length > 0 && !freshIssued;
  // 发行途中标记行与 claim 负行并存时先报在途：另一个正确请求此刻是「在途」409，
  // 不是「已发行」403（Cue 2030 口径）；claim 行删掉后只剩标记行，才报已发行。
  // claim 负行只看 (-BASE, 0) 值域内的行，标记编码行不算在途 claim。
  const activeClaims = times.filter((at) => at < 0 && at > -SETUP_ISSUED_BASE && now + at < SETUP_CLAIM_TTL_MS);
  if (activeClaims.length > 0) {
    const latestClaimAt = Math.max(...activeClaims.map((at) => -at));
    return { state: "in_progress", retryAfterMs: Math.max(1, SETUP_CLAIM_TTL_MS - (now - latestClaimAt)), expiredIssued };
  }
  if (freshIssued) return { state: "issued", expiredIssued };
  return { state: "none", expiredIssued };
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

// 已发行标记的落库状态回读（Cue 2054 三态 + Cue 2127 精确认领）：读故障与「不存在」必须
// 分开——旧实现把回读抛错当不存在，UPDATE 已提交标记却回滚 KV 留下永久锁（阻塞 2）。这里
// 抛错回 "unknown"，由调用方按「状态未知」处置（撤标记后回 503），绝不当作没落。INSERT 抛错
// 后只认本请求 claim 派生的 encodedIssuedAt 精确值："own" 才是自己提交，"other"（场上是竞争者
// 的标记）绝不当作自己已落。
async function d1IssuedMarkerState(env, encodedIssuedAt) {
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
    const rows = await env.SPEED_DB.prepare("SELECT at FROM setup_failures WHERE at <= 0 ORDER BY at DESC").bind().all();
    const times = (rows?.results || []).map((row) => Number(row?.at)).filter((v) => Number.isFinite(v));
    if (times.includes(encodedIssuedAt)) return "own";
    return times.some((at) => at < -SETUP_ISSUED_BASE) ? "other" : "absent";
  } catch {
    return "unknown";
  }
}

// 条件已发行标记插入（发 token 线性化点，替代旧条件清表门控）：单语句同时要求本次 claim 行
// 仍在且仍在 TTL 内、场上不存在任何已发行标记行（at < -BASE，含过期未删的）、窗口内正失败行
// <5（第 5 次错误已在此前落库的正确码在此被拒，changes=0）。TTL 用 D1 在语句执行瞬间求值的
// julianday('now') 判定（at + serverNowMs < TTL ⇔ serverNowMs - claim时刻 < TTL），不用客户端
// bind 的冻结时刻：请求在途停顿多久，执行时就按多久算，旧实现「只查行存在、停顿后仍能再插」
// （Cue 2109）与「handler 冻结 now 传到判定、单独恢复仍发行」（Cue 2127）的洞都堵在语句里。
// 失败窗口下界仍用调用方每尝试现取的 now：停顿只会让下界偏早、计数偏保守，拒绝后重试现取。
// 标记行与 claim 负行并存，写 token 成功后才删 claim 负行——在途期间另一个正确请求仍被 claim 挡在 409。
async function d1ConditionalMarkerInsert(env, claimAt, encodedIssuedAt, now) {
  const result = await env.SPEED_DB.prepare(
    "INSERT INTO setup_failures(at) SELECT ? /*setup-issued-marker*/ WHERE EXISTS (SELECT 1 FROM setup_failures WHERE at = ? AND at + CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) < ?) AND NOT EXISTS (SELECT 1 FROM setup_failures WHERE at < ?) AND (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?",
  ).bind(encodedIssuedAt, claimAt, SETUP_CLAIM_TTL_MS, -SETUP_ISSUED_BASE, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES).run();
  return Number(result?.meta?.changes || 0);
}

// 标记落库（Cue 2054 + Cue 2127）：在写任何 KV token 之前执行并确认，这是「回 200 必有永久
// 标记」的顺序保证——标记落不进时 token 从未存在，不需要旧路径那种写后回滚删除（双故障下
// 删不掉就留一个谁也拿不到明文的 token、claim 到期后还会被覆盖，阻塞 1）。标记值由本请求
// claim 派生（claimAt - BASE），回读认领只认这个精确值。
// - 条件插入 run() 回 changes≥1：语句已在 D1 内提交，标记确定存在，直接确认，不再回读
//   （回读持续抛错也不再误判成未落，阻塞 2）；
// - changes=0：以语句执行返回后现取的时刻回读锁定状态归因（已锁定/已发行/在途→refused；
//   回读出错保守→refused；未锁定→重试）；
// - run() 抛错（结果未知）：精确回读认领——本值标记在场→confirmed，确是自己的提交；场上只有
//   竞争者的标记（other）→refused，绝不认领成自己的（Cue 2127 阻塞 1：旧实现只查「有无任意
//   标记」，B 已发行时 A 的瞬态错误会误认 B 的标记并覆写 token）；无标记→重试；读不懂→
//   "unknown"，由调用方按本值撤掉可能已落的标记行并释放 claim 回 503（可同码重试，不断 brick）。
async function d1PersistIssuedMarker(env, claimAt) {
  const encodedIssuedAt = claimAt - SETUP_ISSUED_BASE;
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  } catch {
    return { state: "unavailable", encodedIssuedAt };
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let changes = null;
    try {
      changes = await d1ConditionalMarkerInsert(env, claimAt, encodedIssuedAt, Date.now());
    } catch (error) {
      console.warn(`setup issuance marker insert failed: ${error?.message || error}`);
    }
    if (changes !== null && changes > 0) return { state: "confirmed", encodedIssuedAt };
    if (changes === 0) {
      // 门控拒绝的归因：已被胜者发行/另一请求在途/旧标记未删干净时立刻 refused 交回 handler
      // 分流（403/409/503），不再空重试；诊断时刻取执行返回后的现在，不是 handler 冻结值。
      const diagnosticNow = Date.now();
      try {
        const claimState = await d1SetupClaimState(env, diagnosticNow);
        if (claimState.state !== "none" || claimState.expiredIssued) return { state: "refused", encodedIssuedAt };
      } catch {
        return { state: "refused", encodedIssuedAt };
      }
      let blockedUntil;
      try {
        blockedUntil = await d1SetupBlockedUntil(env, diagnosticNow);
      } catch {
        return { state: "refused", encodedIssuedAt };
      }
      if (blockedUntil > diagnosticNow) return { state: "refused", encodedIssuedAt };
      continue;
    }
    const state = await d1IssuedMarkerState(env, encodedIssuedAt);
    if (state === "own") return { state: "confirmed", encodedIssuedAt };
    if (state === "other") return { state: "refused", encodedIssuedAt };
    if (state === "unknown") return { state: "unknown", encodedIssuedAt };
  }
  return { state: "unavailable", encodedIssuedAt };
}

// 撤销本次已发行标记行（按本次编码值精确删除）：写 token 终极失败、标记状态未知时调用，
// 至多重试 3 次。删不成也不再是永久锁：标记带 claim 时刻，超宽限后恢复路径会条件删除它
// （见 d1DeleteExpiredIssuedMarkers；handler 只在 KV 无 token 时走到恢复，宽限远大于 KV
// 传播窗口，已发行 token 不会被陈旧读误伤）。claim 独占保证场上没有别人的标记行。
async function d1RevertIssuedMarkerBestEffort(env, encodedIssuedAt) {
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
  } catch (error) {
    console.warn(`setup issuance marker revert unavailable: ${error?.message || error}`);
    return;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await env.SPEED_DB.prepare("DELETE FROM setup_failures WHERE at = ?").bind(encodedIssuedAt).run();
      return;
    } catch (error) {
      console.warn(`setup issuance marker revert failed: ${error?.message || error}`);
    }
  }
}

// 恢复路径（发行中断补偿）：删除超过宽限的旧已发行标记行。只在 claim 已落库后调用，且
// handler 入口的 setupLocked 已确认 KV 无 token——宽限（1h）远大于 KV 最终一致传播窗口，
// 「标记超宽限 + KV 仍无 token」只能是发行中断残留（标记提交后、写 token 前崩溃，或撤销
// 终极失败），不可能是正常已发行（正常发行必在宽限内已写 KV 并回 200）。删除再失败不抛：
// 标记插入门控仍会拒并由 handler 诊断 expiredIssued 回 503，下次重试再删。
async function d1DeleteExpiredIssuedMarkers(env, now) {
  try {
    await ensureD1Schema(env.SPEED_DB, SETUP_D1_SCHEMA, setupD1Ensured);
    await env.SPEED_DB.prepare("DELETE FROM setup_failures WHERE at < ? AND at >= ? /*setup-expired-issued-recovery*/")
      .bind(-SETUP_ISSUED_BASE, -(SETUP_ISSUED_BASE + now - SETUP_ISSUED_RECOVERY_MS)).run();
  } catch (error) {
    console.warn(`setup expired issued marker cleanup failed: ${error?.message || error}`);
  }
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
    // 条件清表（Cue 2054 降级为发行成功后的清理）：门控职能已移交给条件标记插入
    // （同语句复查窗口内正失败数 <5）。发行成立后调用本函数删窗口内正失败行；满 5 条
    // （发行后并发错码补满）时删 0 行——无害，标记已挡住再发行，过期行留待 prune。
    // 清理出错由调用方只告警：标记与 token 都已成立，不再回滚任何东西。
    const result = await env.SPEED_DB
      .prepare("DELETE FROM setup_failures WHERE ((at > ? AND at > 0)) AND (SELECT COUNT(*) FROM setup_failures WHERE at > ? AND at > 0) < ?")
      .bind(now - SETUP_WINDOW_MS, now - SETUP_WINDOW_MS, SETUP_MAX_FAILURES)
      .run();
    return result?.meta?.changes ?? 0;
  } catch (error) {
    throw setupAttemptsUnavailable(error);
  }
}

// 不再需要失败行快照/恢复（Cue 2054）：失败行在写 token 成功之前从不删——写 token 失败
// 时计数原样还在，无「清表后恢复插入再失败就丢计数」的状态（阻塞 3）；条件标记插入在同一
// 语句里复查失败数 <5，承担了旧清表门控的拒绝职能。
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
    // 顺序：claim → 删除超宽限旧标记（恢复路径，只可能在入口已确认 KV 无 token 时执行到）→
    // 条件已发行标记落库（线性化点）→ 写 token → 成功后删 claim 行并清理失败行。标记确认前
    // 绝不写 KV token、失败行也还没删：标记落不进时 token 从未存在（无写后回滚删除路径）；
    // 写 token 失败时失败行原样保留（无快照恢复插入）；但结果不明时不撤标记（Instinct终审）。
    // 标记带 claim 时刻，真未落字时超宽限后恢复路径补删，不再是无 token 永久锁（Cue 2109）。
    await d1DeleteExpiredIssuedMarkers(env, Date.now());
    const marker = await d1PersistIssuedMarker(env, claim.claimAt);
    const issuedMarkerAt = marker.encodedIssuedAt;
    if (marker.state === "refused") {
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      // 门控拒绝后重新诊断：胜者已发行回 403、另一请求在途回 409、旧标记超宽限但删除没成
      // 回 503（下次重试再走恢复删除）；其余按失败锁回 429，诊断/回读抛错保守回 429。
      let claimState = null;
      const diagnosticNow = Date.now();
      try {
        claimState = await d1SetupClaimState(env, diagnosticNow);
      } catch {
        claimState = null;
      }
      if (claimState?.state === "issued") {
        return jsonResponse({ error: "管理 token 已设置，无需重复设置" }, 403);
      }
      if (claimState?.state === "in_progress") {
        const retryAfter = Math.max(1, Math.ceil((claimState.retryAfterMs || 1000) / 1000));
        return jsonResponse({ error: `设置正在进行中，请在 ${retryAfter}s 后重试` }, 409);
      }
      if (claimState?.expiredIssued) {
        throw setupAttemptsUnavailable(new Error("expired issued marker cleanup pending"));
      }
      let retryAfter = Math.ceil(SETUP_LOCK_MS / 1000);
      try {
        const blockedUntil = await d1SetupBlockedUntil(env, diagnosticNow);
        if (blockedUntil > diagnosticNow) retryAfter = Math.ceil((blockedUntil - diagnosticNow) / 1000);
      } catch {
        // 回读出错保守按整段锁时长回 429（Cue 2008 口径不变）。
      }
      return jsonResponse({ error: `设置码错误次数过多，请在 ${retryAfter}s 后重试` }, 429);
    }
    if (marker.state === "unknown") {
      // 标记到底落没落读确认不了：撤掉可能已落的标记行再释放 claim，回 503 可同码重试。
      // 撤标记再失败也不再永久锁：标记带 claim 时刻，超宽限后恢复路径补删（KV 此时无 token）。
      await d1RevertIssuedMarkerBestEffort(env, issuedMarkerAt);
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw setupAttemptsUnavailable(new Error("setup issuance marker state unknown"));
    }
    if (marker.state !== "confirmed") {
      await d1RevertIssuedMarkerBestEffort(env, issuedMarkerAt);
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw setupAttemptsUnavailable(new Error("setup issuance marker unavailable"));
    }
    // 写 token（同值重试至多 3 次：第一次实际生效但响应丢失时，重试仍是同一 token 的同一
    // 哈希，幂等）。终极失败（Instinct终审）：不撤标记、只释放 claim 回 503——报错证明不了
    // KV 没落字（第一次 put 可能已生效只是响应丢失），撤标记会丢掉唯一的跨实例发行凭据，
    // 另一 PoP 在 KV 传播窗口内 stale miss 时可再发行覆盖。标记留守时真落字被正确挡住再发行；
    // 真没落字时超恢复宽限且 KV 无 token 后恢复路径条件删除旧标记，同码可重新发行。失败行从未被删，计数不丢。
    const tokenHash = await sha256Hex(token);
    let putOk = false;
    let putError;
    for (let attempt = 0; attempt < 3 && !putOk; attempt += 1) {
      try {
        await env.SUB_KV.put(KV_ADMIN_TOKEN_KEY, tokenHash);
        putOk = true;
      } catch (error) {
        putError = error;
        console.warn(`setup token write failed: ${error?.message || error}`);
      }
    }
    if (!putOk) {
      await d1ReleaseClaimBestEffort(env, claim.claimAt);
      throw setupAttemptsUnavailable(putError);
    }
    // 发行成立：删本次 claim 负行（标记行保留，永久挡再发行，不依赖 KV 传播），再条件清理
    // 窗口内失败行。清理再失败只告警——标记与 token 都已成立，留待 prune，不回滚成功。
    await d1ReleaseClaimBestEffort(env, claim.claimAt);
    try {
      await d1ClearSetupAttempts(env, Date.now());
    } catch (error) {
      console.warn(`setup failures cleanup after issuance failed: ${error?.message || error}`);
    }
    return jsonResponse({ ok: true });
  } catch (error) {
    console.warn(`admin setup unavailable: ${error?.message || error}`);
    return jsonResponse({ error: "设置状态暂时不可用，请稍后重试" }, 503);
  }
}
