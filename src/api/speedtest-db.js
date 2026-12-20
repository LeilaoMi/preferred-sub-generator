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
// 盐取 IP_HASH_SALT，没配就用已有的 SUB_TOKEN（部署者私有、别人拿不到）；
// 两者都没有时只能用 bootstrap 预置进 KV 的共享盐（部署脚本生成并回读确认后写入），
// 运行时绝不自铸随机盐——未确认与其它 isolate 同一把盐就落库，哈希不可比（P-33 all 单）。
export function hashSalt(env = {}) {
  return String(env?.IP_HASH_SALT || env?.SUB_TOKEN || "");
}

export const KV_HASH_SALT_KEY = "SPEEDTEST_CLIENT_HASH_SALT";
// 缓存盐只在短 TTL 内复用，到期回 KV 回读：冷启动并发写出的盐在 KV 传播后收敛到同一把，
// 不让某个 isolate 长期抱着自己生成、与别人不同的盐。
export const HASH_SALT_CACHE_TTL_MS = 60_000;
let isolateSalt = "";
let isolateSaltExpiresAt = 0;
let saltResolvePromise = null;

export function resetHashSaltCache() {
  isolateSalt = "";
  isolateSaltExpiresAt = 0;
  saltResolvePromise = null;
}

function isUsableSalt(value) {
  return typeof value === "string" && value.length >= 16;
}

function hashSaltUnavailable(error) {
  const err = new Error("hash salt unavailable");
  err.code = "HASH_SALT_UNAVAILABLE";
  if (error !== undefined) err.cause = error;
  return err;
}

async function resolveSaltViaKv(env, now) {
  const kv = env?.SUB_KV;
  // 无 KV 绑定时无法与其它 isolate 协调出同一把盐：宁可拒绝本次反馈（调用方回 503），也不生成
  // 只在本 isolate 成立的随机盐长期缓存——那样与别处存下的哈希不可比。
  if (!kv || typeof kv.get !== "function") throw hashSaltUnavailable();
  let stored;
  try {
    stored = await kv.get(KV_HASH_SALT_KEY);
  } catch (error) {
    // 已有缓存盐时沿用它（同一把 KV 盐的历史值），不因一次回读失败改盐或拒绝；
    // 从未建立过缓存盐则无共享盐可用，直接拒绝。
    if (isolateSalt) return isolateSalt;
    throw hashSaltUnavailable(error);
  }
  if (isUsableSalt(stored)) {
    isolateSalt = stored;
    isolateSaltExpiresAt = now + HASH_SALT_CACHE_TTL_MS;
    return stored;
  }
  // KV 里没有共享盐（未预置或不可用）：拒绝本次请求，绝不在本 isolate 自铸随机盐。
  // 自铸盐哪怕写后回读「确认」过，另一 isolate 在回读后写入的盐仍会把它变成过期值——
  // 两把盐各自落库的哈希不可比。共享盐的产生收归部署时 bootstrap（生成→写入→回读确认）。
  throw hashSaltUnavailable();
}

// P-33 all 单：盐只有两个来源——环境变量（IP_HASH_SALT/SUB_TOKEN）或 KV 里 bootstrap 预置的共享盐。
// 运行时只读不铸：KV 缺盐/读失败（无缓存）一律拒绝（调用方回 503、不落库），分歧从源头消除；
// 短 TTL 只是省回读次数，缓存值永远来自 KV 读到的那一把。未预置盐的部署请先跑 bootstrap 或直接配 IP_HASH_SALT。
export async function resolveHashSalt(env = {}, now = Date.now()) {
  const configured = hashSalt(env);
  if (configured) return configured;
  if (isolateSalt && now < isolateSaltExpiresAt) return isolateSalt;
  if (!saltResolvePromise) {
    saltResolvePromise = resolveSaltViaKv(env, now).finally(() => {
      saltResolvePromise = null;
    });
  }
  return saltResolvePromise;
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

  const existing = await env.SUB_KV.get(FEEDBACK_KEY);
  let list = [];
  if (existing) {
    try { list = JSON.parse(existing); } catch { list = []; }
  }
  if (!Array.isArray(list)) list = [];
  list.unshift({ ...entry, ip: undefined });
  await env.SUB_KV.put(FEEDBACK_KEY, JSON.stringify(list.slice(0, KV_MAX_ENTRIES), null, 2));
  return "kv";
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
    return { entries, storage: "d1" };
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
