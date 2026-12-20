import { parseVlessUri } from "../parser/vless.js";

export async function readRawTemplate(kv, key = "TEMPLATE") {
  const value = await kv.get(key);
  if (!value) throw new Error(`Missing ${key}`);
  return value;
}

export async function readTemplate(kv, key = "TEMPLATE") {
  const value = await readRawTemplate(kv, key);
  if (value.trim().startsWith("vless://")) {
    return parseVlessUri(value.trim());
  }

  return JSON.parse(value);
}

export async function writeTemplate(kv, value, key = "TEMPLATE") {
  await kv.put(key, value);
}

export async function readBestIps(kv) {
  const value = await kv.get("BEST_IPS");
  if (!value) return [];
  const parsed = JSON.parse(value);
  return Array.isArray(parsed) ? parsed : [];
}

// 待国内验证的反代 IP（美国初筛连不上，交给国内三网探针验证）
export async function readPendingCnIps(kv) {
  try {
    const value = await kv.get("CN_PENDING_IPS");
    const parsed = value ? JSON.parse(value) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// P2-6: 未实测 IPv6 独立池
// IPv6 只是追加节点：KV 损坏时降级为空列表，不能拖垮整条订阅。
export async function readBestIpsV6(kv) {
  try {
    const value = await kv.get("BEST_IPS_V6");
    if (!value) return [];
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// P-26: 版本号是时间戳短 id（如 20260603T000000Z，见 update-kv buildVersionKey）。
// 客户端可传短 id、完整键名 BEST_IPS_<短id> 或 last；其余任何值（含拼接路径）一律拒绝，
// 不再拼出任意 BEST_IPS_* 键去读；日期时间分量也要合法，纯数字串蒙混不过去。
function isValidShortVersion(short) {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(String(short || ""));
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]); const day = Number(m[3]);
  const hour = Number(m[4]); const minute = Number(m[5]); const second = Number(m[6]);
  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return false;
  // final7 P-26：分量范围不够，必须是真实日历日期——2/31、非闰年 2/29、4/31 不是历史版本
  // （与 update-kv.js 的 isValidVersionKey 同口径，闰年 2/29 可用）。
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day >= 1 && day <= daysInMonth[month - 1];
}

export function normalizeVersionKey(version) {
  const raw = String(version ?? "").trim();
  if (raw === "last") return "BEST_IPS_LAST";
  const short = raw.startsWith("BEST_IPS_") ? raw.slice("BEST_IPS_".length) : raw;
  return isValidShortVersion(short) ? `BEST_IPS_${short}` : null;
}

export function shortVersionFromKey(key) {
  const raw = String(key || "").trim();
  const short = raw.startsWith("BEST_IPS_") ? raw.slice("BEST_IPS_".length) : raw;
  return isValidShortVersion(short) ? short : null;
}

export async function readBestIpsVersion(kv, version) {
  if (!version) return readBestIps(kv);
  const key = normalizeVersionKey(version);
  if (!key) {
    const error = new Error(`Invalid version: ${version}`);
    error.code = "INVALID_VERSION";
    throw error;
  }
  // 键不存在或快照内容损坏时降级为空列表，不再把 JSON 解析错误抛成 500
  try {
    const value = await kv.get(key);
    if (!value) return [];
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export async function readBestIpVersions(kv) {
  try {
    const value = await kv.get("BEST_IPS_VERSION_INDEX");
    if (!value) return [];
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    // 写入端 buildVersionIndex 存的是完整键名字符串，读出时统一归一成
    // {key: 完整键名, version: 短 id}，客户端拿 version 拼 /best?version= 可直接用；
    // 旧的对象条目（已有 key/version）同样归一，非法条目丢弃，不原样透传。
    const out = [];
    for (const entry of parsed) {
      if (typeof entry === "string") {
        const short = shortVersionFromKey(entry);
        if (short) out.push({ key: `BEST_IPS_${short}`, version: short });
        continue;
      }
      if (!entry || typeof entry !== "object") continue;
      const short = shortVersionFromKey(entry.key) || shortVersionFromKey(entry.version);
      if (!short) continue;
      out.push({ ...entry, key: `BEST_IPS_${short}`, version: short });
    }
    return out;
  } catch {
    return [];
  }
}

export async function readStatus(kv) {
  try {
    const value = await kv.get("STATUS");
    if (!value) return { updatedAt: null, available: 0 };
    return JSON.parse(value);
  } catch {
    return { updatedAt: null, available: 0 };
  }
}
