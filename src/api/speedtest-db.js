const FEEDBACK_KEY = "SPEED_FEEDBACK";
const KV_MAX_ENTRIES = 500;
const DEFAULT_LIMIT = 100;
const DEFAULT_DAYS = 14;
const MAX_DAYS = 90;
// P-11: D1 保留清理。loadFeedback 最多读 90 天，所以保留窗口与可读窗口对齐（90 天）再加行数上限，
// 避免匿名回测把表写无限大、吃满 D1 免费额度。每次插入后顺带清理（无待删行时 DELETE 不改数据）。
export const SPEED_FEEDBACK_RETENTION_DAYS = 90;
export const SPEED_FEEDBACK_MAX_ROWS = 5000;

const D1_SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS speed_feedback (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    colo TEXT,
    ip_country TEXT,
    isp TEXT,
    speed_mbps REAL NOT NULL,
    client_hash TEXT
  )`,
  "CREATE INDEX IF NOT EXISTS idx_speed_feedback_created_at ON speed_feedback (created_at)",
  "CREATE INDEX IF NOT EXISTS idx_speed_feedback_colo ON speed_feedback (colo)",
];

const ensuredDbs = new WeakSet();

export async function ensureD1Schema(db, statements = D1_SCHEMA_STATEMENTS, cache = ensuredDbs) {
  if (cache.has(db)) return;
  for (const statement of statements) {
    await db.prepare(statement).run();
  }
  cache.add(db);
}

export function clampOptions({ days, limit } = {}) {
  const parsedDays = Number(days);
  const parsedLimit = Number(limit);
  return {
    days: Number.isFinite(parsedDays) && parsedDays > 0 ? Math.min(Math.floor(parsedDays), MAX_DAYS) : DEFAULT_DAYS,
    limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 1000) : DEFAULT_LIMIT,
  };
}

// 加盐：IPv4 只有 43 亿个，不加盐的 SHA-256 前缀可以穷举反查出访客 IP。
// P-33 硬保证（Cue 1946 收口）：盐只认部署级环境变量——IP_HASH_SALT 没配就用 SUB_TOKEN
// （部署者私有、别人拿不到）。两者都是部署时固定的 Pages 环境变量，所有 isolate / PoP
// 读到的都是同一把，不存在分叉可能。KV 预置盐不再被运行时读取：KV 是最终一致存储、
// 没有 CAS，「在某个 PoP 回读到了同一把」证明不了另一个 PoP 读到同一把，拿它落库的
// 哈希可能不可比。两样环境盐都没有时直接拒绝（调用方回 503、不落库），绝不自铸随机盐——
// 自铸盐只在本 isolate 成立，与别处存下的哈希不可比。
// Cue 2008：候选盐先 trim，只有长度 ≥16 才可用——空白/过短的 IP_HASH_SALT 视为未配置，
// 不覆盖有效的 SUB_TOKEN；SUB_TOKEN 兜底同样要求 trim 后 ≥16，两处都不达标就没有可用盐。
const MIN_HASH_SALT_LENGTH = 16;

function usableHashSalt(value) {
  const trimmed = String(value || "").trim();
  return trimmed.length >= MIN_HASH_SALT_LENGTH ? trimmed : "";
}

export function hashSalt(env = {}) {
  return usableHashSalt(env?.IP_HASH_SALT) || usableHashSalt(env?.SUB_TOKEN);
}

function hashSaltUnavailable(error) {
  const err = new Error("hash salt unavailable");
  err.code = "HASH_SALT_UNAVAILABLE";
  if (error !== undefined) err.cause = error;
  return err;
}

export async function resolveHashSalt(env = {}) {
  const configured = hashSalt(env);
  if (configured) return configured;
  throw hashSaltUnavailable();
}

// 手动维护/测试用：按年龄 + 行数上限修剪（NOT IN 子查询在满表时约读全表，只适合低频手动调用）。
// insertFeedback 热路径不再每次写后调用它（额度放大账见 insertFeedback）。
export async function pruneSpeedFeedback(db, nowIso = new Date().toISOString(), maxRows = SPEED_FEEDBACK_MAX_ROWS) {
  const cap = Number.isInteger(maxRows) && maxRows > 0 ? maxRows : SPEED_FEEDBACK_MAX_ROWS;
  const nowMs = Date.parse(nowIso);
  const baseMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = new Date(baseMs - SPEED_FEEDBACK_RETENTION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  await db.prepare("DELETE FROM speed_feedback WHERE created_at < ?").bind(cutoff).run();
  await db
    .prepare(`DELETE FROM speed_feedback WHERE id NOT IN (SELECT id FROM speed_feedback ORDER BY id DESC LIMIT ${cap})`)
    .run();
}

export async function hashClientIp(ip, salt = "") {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${salt}|${String(ip || "unknown")}`));
  return Array.from(new Uint8Array(digest)).map((byte) => byte.toString(16).padStart(2, "0")).join("").slice(0, 16);
}

export function isD1(env) {
  return Boolean(env?.SPEED_DB);
}

export const SPEED_FEEDBACK_PRUNE_BATCH = 500;

export async function insertFeedback(env, entry) {
  if (isD1(env)) {
    await ensureD1Schema(env.SPEED_DB);
    // P-11 all 单（额度账）：旧守卫每写 COUNT(*) 全表（覆盖索引约 5000 行读）+ NOT IN 全表修剪（约 1 万行读），
    // 满表时单次匿名写约 1.5 万行读，约 330 次/天打满 D1 免费读额度。改用 MAX(id)-MIN(id)+1 估计行数：
    // id 自增、删除只删最旧 id 前缀，估计值恒等于真实行数。注意守卫里的 MAX/MIN 必须拆成两个标量子查询
    // （见下方 SQL）：本地 SQLite 3.53.1 EXPLAIN 实测单聚合 MAX-MIN 是 SCAN 覆盖索引、拆分后是 SEARCH
    // 主键端点；真实 D1 rows_read 禁调生产未测，不宣称个位数读行。
    // 守卫仍在单条 INSERT...SELECT 内原子判定，并发插入等价串行、不会超上限；只有被守卫挡下
    // （表满）才批量删除最旧 500 行腾位后重试，修剪成本摊薄到约每写 1 行扫描。仍失败向上抛错回 503。
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const result = await env.SPEED_DB
        .prepare("INSERT INTO speed_feedback (created_at, colo, ip_country, isp, speed_mbps, client_hash) SELECT ?, ?, ?, ?, ?, ? WHERE COALESCE((SELECT MAX(id) FROM speed_feedback), 0) - COALESCE((SELECT MIN(id) FROM speed_feedback), 0) + 1 < ?")
        .bind(entry.at, entry.colo, entry.ipCountry, entry.isp, entry.speedMbps, entry.clientHash || null, SPEED_FEEDBACK_MAX_ROWS)
        .run();
      if (result?.meta?.changes !== 0) return "d1";
      await env.SPEED_DB
        .prepare(`DELETE FROM speed_feedback WHERE id IN (SELECT id FROM speed_feedback ORDER BY id ASC LIMIT ${SPEED_FEEDBACK_PRUNE_BATCH})`)
        .run();
    }
    throw new Error("speed feedback storage is at capacity");
  }

  // P-14: 同 isolate 内串行化 KV 读-改-写，消掉并发回传丢更新（跨 isolate 残余限制见 ip-feedback.js）
  return withKvWriteLock(async () => {
    const existing = await env.SUB_KV.get(FEEDBACK_KEY);
    let list = [];
    if (existing) {
      try { list = JSON.parse(existing); } catch { list = []; }
    }
    if (!Array.isArray(list)) list = [];
    list.unshift({ ...entry, ip: undefined });
    await env.SUB_KV.put(FEEDBACK_KEY, JSON.stringify(list.slice(0, KV_MAX_ENTRIES), null, 2));
    return "kv";
  });
}

let kvWriteChain = Promise.resolve();
function withKvWriteLock(task) {
  const run = kvWriteChain.then(task, task);
  kvWriteChain = run.catch(() => {});
  return run;
}

export async function loadFeedback(env, { days, limit, now = Date.now() } = {}) {
  const options = clampOptions({ days, limit });
  const since = new Date(now - options.days * 24 * 60 * 60 * 1000).toISOString();

  if (isD1(env)) {
    await ensureD1Schema(env.SPEED_DB);
    const result = await env.SPEED_DB
      .prepare("SELECT created_at, colo, ip_country, isp, speed_mbps, client_hash FROM speed_feedback WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?")
      .bind(since, options.limit)
      .all();
    const entries = (result?.results || []).map((row) => ({
      at: row.created_at,
      colo: row.colo || "",
      ipCountry: row.ip_country || "",
      isp: row.isp || "",
      speedMbps: row.speed_mbps,
      clientHash: row.client_hash || null,
    }));
    // P-14: 合并旧 KV 存量（换绑 D1 后不再读 KV 等于历史丢失），四元组去重后按时间倒序截断
    try {
      const existing = await env.SUB_KV?.get?.(FEEDBACK_KEY);
      const legacy = existing ? JSON.parse(existing) : [];
      if (Array.isArray(legacy)) {
        const seen = new Set(entries.map((e) => `${e.at}|${e.colo}|${e.speedMbps}|${e.clientHash || ""}`));
        for (const item of legacy) {
          if (typeof item?.at !== "string" || item.at < since) continue;
          const key = `${item.at}|${item.colo}|${item.speedMbps}|${item.clientHash || ""}`;
          if (!seen.has(key)) entries.push(item);
        }
        entries.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
      }
    } catch {
      // 没有 KV（如测试环境只绑 D1）按纯 D1 走
    }
    return { entries: entries.slice(0, options.limit), storage: "d1" };
  }

  const existing = await env.SUB_KV.get(FEEDBACK_KEY);
  let list = [];
  if (existing) {
    try { list = JSON.parse(existing); } catch { list = []; }
  }
  if (!Array.isArray(list)) list = [];
  const entries = list
    .filter((item) => typeof item?.at === "string" && item.at >= since)
    .slice(0, options.limit);
  return { entries, storage: "kv" };
}

function round(value) {
  return Math.round(value * 100) / 100;
}

function dayKey(iso) {
  return String(iso || "").slice(0, 10);
}

export function summarizeFeedback(entries, { now = Date.now(), days, storage = "kv" } = {}) {
  const options = clampOptions({ days });
  const list = Array.isArray(entries) ? entries : [];
  const speeds = list.map((item) => Number(item?.speedMbps)).filter((value) => Number.isFinite(value));

  const trend = [];
  const byDay = new Map();
  const coloCounts = new Map();
  const coloSpeeds = new Map();

  for (const item of list) {
    const key = dayKey(item?.at);
    if (!key) continue;
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(Number(item.speedMbps));

    const colo = String(item?.colo || "UNKNOWN").toUpperCase();
    coloCounts.set(colo, (coloCounts.get(colo) || 0) + 1);
    if (Number.isFinite(Number(item.speedMbps))) {
      if (!coloSpeeds.has(colo)) coloSpeeds.set(colo, []);
      coloSpeeds.get(colo).push(Number(item.speedMbps));
    }
  }

  for (let offset = options.days - 1; offset >= 0; offset -= 1) {
    const key = new Date(now - offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const values = (byDay.get(key) || []).filter((value) => Number.isFinite(value));
    trend.push({
      date: key,
      count: (byDay.get(key) || []).length,
      averageSpeedMbps: values.length > 0 ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
      maxSpeedMbps: values.length > 0 ? Math.max(...values) : null,
    });
  }

  const summary = speeds.length > 0
    ? {
        count: list.length,
        averageSpeedMbps: round(speeds.reduce((sum, value) => sum + value, 0) / speeds.length),
        maxSpeedMbps: Math.max(...speeds),
        coloBreakdown: Object.fromEntries([...coloCounts.entries()].sort((a, b) => b[1] - a[1])),
      }
    : { count: list.length, coloBreakdown: {} };

  summary.coloSummary = [...coloCounts.entries()]
    .map(([colo, count]) => {
      const values = coloSpeeds.get(colo) || [];
      return {
        colo,
        count,
        averageSpeedMbps: values.length > 0 ? round(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
      };
    })
    .sort((a, b) => b.count - a.count);
  summary.trend = trend;
  summary.storage = storage;
  return summary;
}
