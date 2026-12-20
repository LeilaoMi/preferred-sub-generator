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
// 两者都没有时由 resolveHashSalt 生成一把随机盐存进 KV（P-33），不再裸奔。
export function hashSalt(env = {}) {
  return String(env?.IP_HASH_SALT || env?.SUB_TOKEN || "");
}

export const KV_HASH_SALT_KEY = "SPEEDTEST_CLIENT_HASH_SALT";
let isolateSalt = "";
let saltResolvePromise = null;
let unsaltedWarned = false;

export function resetHashSaltCache() {
  isolateSalt = "";
  saltResolvePromise = null;
  unsaltedWarned = false;
}

function randomHashSalt() {
  if (typeof crypto?.randomUUID === "function") return crypto.randomUUID();
  if (typeof crypto?.getRandomValues !== "function") return "";
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function isUsableSalt(value) {
  return typeof value === "string" && value.length >= 16;
}

async function resolveSaltViaKv(env) {
  try {
    const stored = await env?.SUB_KV?.get(KV_HASH_SALT_KEY);
    if (isUsableSalt(stored)) {
      isolateSalt = stored;
      return stored;
    }
  } catch {
    // KV 读不到时用本次生成的本地盐
  }
  const generated = randomHashSalt();
  if (!generated) {
    if (!unsaltedWarned) {
      unsaltedWarned = true;
      console.warn("IP_HASH_SALT/SUB_TOKEN 未配置且无法生成随机盐，测速回传的客户端 IP 哈希将未加盐；请设置 IP_HASH_SALT 环境变量");
    }
    return "";
  }
  isolateSalt = generated;
  try {
    await env?.SUB_KV?.put(KV_HASH_SALT_KEY, generated);
  } catch {
    // KV 写失败时仍用本地随机盐，至少本 isolate 内不裸奔
  }
  try {
    // 写后回读一次：并发冷启动下若 KV 里已是另一把盐，以 KV 为准收敛，避免各 isolate 长期用不同盐分组。
    const storedAgain = await env?.SUB_KV?.get(KV_HASH_SALT_KEY);
    if (isUsableSalt(storedAgain) && storedAgain !== generated) {
      isolateSalt = storedAgain;
      return storedAgain;
    }
  } catch {
    // 回读失败时保留本地盐
  }
  return generated;
}

// P-33 复审：并发首调共享同一次解析（同 isolate 内只生成一把盐）。边界：未配置 IP_HASH_SALT/SUB_TOKEN
// 且 KV 不可用时，各 isolate 的随机盐可能不同——这只影响同一访客哈希在 isolate 间的分组一致性，每把盐本身
// 都是不可预测的随机值，不降低抗穷举性；要跨 isolate 硬一致请直接配置 IP_HASH_SALT 环境变量。
export async function resolveHashSalt(env = {}) {
  const configured = hashSalt(env);
  if (configured) return configured;
  if (isolateSalt) return isolateSalt;
  if (!saltResolvePromise) saltResolvePromise = resolveSaltViaKv(env);
  const salt = await saltResolvePromise;
  if (!isolateSalt) saltResolvePromise = null;
  return salt;
}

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

export async function insertFeedback(env, entry) {
  if (isD1(env)) {
    await ensureD1Schema(env.SPEED_DB);
    // P-11 二轮复审：prune 与 INSERT 是两条非事务语句，并发请求可能同时 prune 到上限减一后各插入一行，突破上限。
    // 改为单语句原子守卫：INSERT ... SELECT ... WHERE (SELECT COUNT(*) ...) < 上限，单条语句在 D1/SQLite 中
    // 原子执行，两个并发插入的效果等价于串行，先到者落行、后到者必然看到已满而 changes=0。prune 只负责腾位；
    // 若被守卫挡下（刚被并发插入占满），重新 prune 腾位再试，每次重试多腾一行（并发写者越多、空位越多，
    // 数轮内必有空位），最多 8 次，仍失败向上抛错由调用方回 503。
    // 清理失败同样向上抛、本次不落库，不再吞异常报假成功。
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await pruneSpeedFeedback(env.SPEED_DB, entry.at, SPEED_FEEDBACK_MAX_ROWS - 1 - attempt);
      const result = await env.SPEED_DB
        .prepare("INSERT INTO speed_feedback (created_at, colo, ip_country, isp, speed_mbps, client_hash) SELECT ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM speed_feedback) < ?")
        .bind(entry.at, entry.colo, entry.ipCountry, entry.isp, entry.speedMbps, entry.clientHash || null, SPEED_FEEDBACK_MAX_ROWS)
        .run();
      if (result?.meta?.changes !== 0) return "d1";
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
