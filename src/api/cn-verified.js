// 国内已验证快照（CN_VERIFIED）：每轮国内三网实测后，把「整体 / 电信 / 联通 / 移动」各自实测 ok 的 IP
// 按稳定排序分存一份。作用：
// 1. 兜底：Globalping 挂了或实测过期，订阅仍输出最后一次正常的国内名单，不会退回美国视角；
// 2. 社区实测池：可选公开为 /cn-verified，新复刻的人没有自己的实测时先用它。
import { filterEntriesByIsp, ipScoreKey, scoreForIpPort, summarizeIpScores, validPort } from "./ip-feedback.js";
import { isMeasuredOk, readRttDropMs } from "./node-filter.js";

export const CN_VERIFIED_KEY = "CN_VERIFIED";
export const CN_COMMUNITY_KEY = "CN_COMMUNITY";
export const SNAPSHOT_ISPS = ["CT", "CU", "CM"];
const SNAPSHOT_MAX = 50;
// 快照最少要有这么多个节点才覆盖旧快照，避免一轮限流把好名单冲掉
export const SNAPSHOT_MIN = 10;

function rankList(entries, portOf, { now, rttDropMs }) {
  const scores = summarizeIpScores(entries, { now });
  const byOutputKey = new Map();
  for (const [key, score] of scores) {
    if (!isMeasuredOk(score, rttDropMs)) continue;
    const address = score.address || String(key).split("|")[0];
    const exactPort = validPort(score.port);
    const item = {
      address,
      // P-21: 成绩条目自带端口时用成绩端口，不再按地址从池里回填第一个端口
      port: exactPort ?? portOf(address),
      rtt: Math.round(score.rtt * 10) / 10,
      colo: score.colo || "",
      successRate: score.successRate,
      rank: score.rank,
    };
    // P-21 续修：无端口旧记录的聚合分经 portOf 回填后可能与精确端口分落到同一输出端口，
    // 快照里只保留精确端口那份，避免同一 IP+端口重复条目带着混合聚合分混进来
    const outKey = `${address}|${item.port}`;
    const prev = byOutputKey.get(outKey);
    if (!prev || (prev.bare && exactPort != null)) {
      byOutputKey.set(outKey, { item, bare: exactPort == null });
    }
  }
  const list = [...byOutputKey.values()].map(({ item }) => item);
  list.sort((a, b) => a.rank - b.rank || a.rtt - b.rtt);
  return list.slice(0, SNAPSHOT_MAX);
}

export function buildVerifiedSnapshot(entries, pool = [], { now = Date.now(), env = {} } = {}) {
  const ports = new Map();
  for (const node of Array.isArray(pool) ? pool : []) {
    if (node?.address && !ports.has(node.address)) ports.set(node.address, Number(node.port) || 443);
  }
  const portOf = (address) => ports.get(address) || 443;
  const rttDropMs = readRttDropMs(env);
  const at = new Date(now).toISOString();
  // P-20: 每份名单各自记生成时间；合并保留旧名单时不能拿合并的 updatedAt 给它续期
  const snapshot = { updatedAt: at, allAt: at, all: rankList(entries, portOf, { now, rttDropMs }) };
  for (const isp of SNAPSHOT_ISPS) {
    snapshot[isp] = rankList(filterEntriesByIsp(entries, isp), portOf, { now, rttDropMs });
    snapshot[`${isp}At`] = at;
  }
  return snapshot;
}

// 快照里的名单超过这么久没被新实测替换，就不再拿来兜底（默认 7 天）
export const SNAPSHOT_MAX_AGE_MS = 7 * 24 * 3600 * 1000;

// 新快照够用才替换；各运营商分别判断，某一网这轮没测够就保留它上一轮的名单。
// 每份名单单独记 `${key}At`（名单真正生成的时间），updatedAt 只表示最近一次合并，不再掩盖旧名单。
function validStamp(value) {
  return Number.isFinite(Date.parse(value || "")) ? value : null;
}

export function mergeSnapshot(previous, fresh, min = SNAPSHOT_MIN) {
  // 新名单没带自己的时间戳才回退到它的 updatedAt（遗留快照）；保留旧名单时只认它自己的
  // `${key}At`，绝不拿合并 updatedAt 续期——旧名单真生成时间缺失/非法就记 null，按过期处理
  const freshStamp = (snap, key) => validStamp(snap?.[`${key}At`]) || validStamp(snap?.updatedAt);
  const keptStamp = (snap, key) => validStamp(snap?.[`${key}At`]);
  if (!previous) {
    const out = { ...fresh };
    for (const key of ["all", ...SNAPSHOT_ISPS]) out[`${key}At`] = freshStamp(fresh, key);
    return out;
  }
  const out = { updatedAt: fresh.updatedAt };
  for (const key of ["all", ...SNAPSHOT_ISPS]) {
    const next = Array.isArray(fresh[key]) ? fresh[key] : [];
    const old = Array.isArray(previous[key]) ? previous[key] : [];
    const useNext = next.length >= min || next.length >= old.length;
    out[key] = useNext ? next : old;
    out[`${key}At`] = useNext ? freshStamp(fresh, key) : keptStamp(previous, key);
  }
  return out;
}

export function snapshotList(snapshot, isp, { now = Date.now(), maxAgeMs = SNAPSHOT_MAX_AGE_MS } = {}) {
  if (!snapshot || typeof snapshot !== "object") return [];
  const key = isp && SNAPSHOT_ISPS.includes(isp) ? isp : "all";
  // 键存在（哪怕是 null，合并保留旧名单时写下的"无可信时间"）就不回退 updatedAt；
  // 完全没有该键的遗留快照才用整体 updatedAt 当生成时间
  const stampKey = `${key}At`;
  const at = Date.parse((stampKey in snapshot ? snapshot[stampKey] : snapshot.updatedAt) || "");
  // P-20: 时间戳缺失/非法不能绕过过期检查——没有可信生成时间的名单不拿来兜底
  if (maxAgeMs > 0 && (!Number.isFinite(at) || now - at > maxAgeMs)) return [];
  const list = Array.isArray(snapshot[key]) ? snapshot[key] : [];
  return list.filter((item) => item && typeof item.address === "string" && Number.isFinite(Number(item.rtt)));
}

export async function readSnapshot(kv, key = CN_VERIFIED_KEY) {
  try {
    const raw = await kv?.get?.(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

// 订阅兜底：自己的实测 ok 不足 minNodes 时，用快照补进评分表和节点池。
// 快照分数带 stale 标记并加 50 罚分，排在新鲜实测之后；社区快照加 1000，永远排在自己的数据之后。
export function applySnapshotFallback(nodes, scores, snapshotItems, { penalty = 50, source = "cn-snapshot" } = {}) {
  const outNodes = Array.isArray(nodes) ? nodes.slice() : [];
  const outScores = new Map(scores || []);
  const nodeKey = (address, port) => ipScoreKey(address, validPort(port) ?? 443);
  const known = new Set(outNodes.map((node) => nodeKey(node.address, node.port)));
  for (const item of snapshotItems) {
    const current = scoreForIpPort(outScores, item.address, item.port);
    if (current && (current.unreachable || Number.isFinite(Number(current.rtt)))) continue;
    const rtt = Number(item.rtt);
    outScores.set(ipScoreKey(item.address, item.port), {
      address: item.address,
      port: validPort(item.port),
      rtt,
      colo: item.colo || undefined,
      samples: 1,
      failed: 0,
      successRate: item.successRate ?? null,
      unreachable: false,
      stale: true,
      rank: (Number.isFinite(Number(item.rank)) ? Number(item.rank) : rtt) + penalty,
    });
    // P-21: 同 IP 不同端口是不同节点，快照兜底按 IP+端口判断是否已有
    const key = nodeKey(item.address, item.port);
    if (!known.has(key)) {
      known.add(key);
      outNodes.push({ address: item.address, port: Number(item.port) || 443, name: item.address, source });
    }
  }
  return { nodes: outNodes, scores: outScores };
}
