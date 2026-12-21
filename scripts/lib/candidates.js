import path from "node:path";
import { fileURLToPath } from "node:url";

function stripComment(line) {
  return line.split("#")[0].trim();
}

// 仓库根目录：本地源（source.dir / source.file）一律按它解析，和 remote.json 的
// 锚定方式一致，不依赖 process.cwd()。
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolveLocalPath(value) {
  const raw = String(value || "");
  return path.isAbsolute(raw) ? raw : path.join(ROOT, raw);
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DEFAULT_CIDR_SAMPLES = 4;
const DEFAULT_CSV_MIN_SPEED = 0;
const DEFAULT_MAX_SOURCE_BYTES = 5 * 1024 * 1024;
const DEFAULT_SOURCE_TIMEOUT_MS = 10000;

function parseUrlCandidate(value) {
  try {
    const url = new URL(value);
    if (!url.hostname) return null;
    return { address: normalizeAddress(url.hostname), port: url.port ? Number(url.port) : null };
  } catch {
    return null;
  }
}

function normalizeAddress(value) {
  return String(value || "").replace(/^\[|\]$/g, "");
}

export function isIPv6(value) {
  const normalized = normalizeAddress(value);
  // P-38: 严格校验——:: 压缩至多出现一次、每组 1-4 位十六进制、展开后恰好 8 组。
  // 之前字符集 + 含冒号的宽松判断会放行 1:2:3 这类残缺串和 1g:: 这类伪十六进制。
  if (!normalized.includes(":") || normalized.includes(".")) return false;
  return ipv6ToBigInt(normalized) !== null;
}

function isIPv4(value) {
  const parts = String(value).split(".");
  return parts.length === 4 && parts.every((part) => {
    if (!/^\d{1,3}$/.test(part)) return false;
    const number = Number(part);
    return number >= 0 && number <= 255;
  });
}

function ipv4ToNumber(ip) {
  return ip.split(".").reduce((acc, part) => (acc << 8) + Number(part), 0) >>> 0;
}

function numberToIPv4(number) {
  return [24, 16, 8, 0].map((shift) => (number >>> shift) & 255).join(".");
}

export function expandIPv4Cidr(value, maxSamples = 4) {
  const match = String(value).match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!match || !isIPv4(match[1])) return [];

  const prefix = Number(match[2]);
  if (prefix < 0 || prefix > 32) return [];

  const base = ipv4ToNumber(match[1]);
  const size = 2 ** (32 - prefix);
  const first = prefix >= 31 ? base : base + 1;
  const last = prefix >= 31 ? base + size - 1 : base + size - 2;
  if (last < first) return [];

  const count = Math.min(maxSamples, last - first + 1);
  if (count === 1) return [{ address: numberToIPv4(first), port: null }];

  return Array.from({ length: count }, (_, index) => {
    const offset = Math.floor(((last - first) * index) / (count - 1));
    return { address: numberToIPv4(first + offset), port: null };
  });
}

function groupsToBigInt(groups) {
  if (groups.length !== 8) return null;
  let result = 0n;
  for (const group of groups) {
    // 填充的 "0" 组才允许空；真实组必须是 1-4 位纯十六进制（parseInt 会把 "1g" 读成 1，必须先查）
    if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
    result = (result << 16n) | BigInt(Number.parseInt(group, 16));
  }
  return result;
}

function ipv6ToBigInt(value) {
  const normalized = normalizeAddress(value);
  if (normalized.includes("::")) {
    const parts = normalized.split("::");
    if (parts.length !== 2) return null;
    const [head, tail] = parts;
    const headGroups = head ? head.split(":") : [];
    const tailGroups = tail ? tail.split(":") : [];
    const fill = 8 - headGroups.length - tailGroups.length;
    if (fill < 1) return null;
    return groupsToBigInt([...headGroups, ...Array(fill).fill("0"), ...tailGroups]);
  }
  return groupsToBigInt(normalized.split(":"));
}

// 带点号尾部的 IPv6 文本形式（::ffff:1.2.3.4、64:ff9b::1.2.3.4 等）：isIPv6 严格校验会拒收这类写法，
// 解析阶段先把尾部 IPv4 换算成两组十六进制，用同一套 ipv6ToBigInt 算数值，后续按普通 IPv6 走过滤/规范化。
function dottedIpv6ToBigInt(value) {
  const match = String(value || "").match(/^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (!match || !isIPv4(match[2])) return null;
  const num = ipv4ToNumber(match[2]);
  return ipv6ToBigInt(`${match[1]}${(num >>> 16).toString(16)}:${(num & 0xffff).toString(16)}`);
}

// IPv4-mapped 的压缩写法 ::ffff:<ipv4>：规范化为内嵌 IPv4 地址本身（私网内嵌段进过滤计数、公网按 IPv4 探测）
function ipv4MappedEmbedded(value) {
  const match = String(value || "").match(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  return match && isIPv4(match[1]) ? match[1] : null;
}

// 方括号内地址的规范化（带端口与不带端口共用）：mapped 写法取内嵌 IPv4，
// 带点尾写法的通用 IPv6 转标准形式，严格 IPv6 原样；其余返回 null。
function bracketInnerAddress(inner) {
  const mapped = ipv4MappedEmbedded(inner);
  if (mapped) return mapped;
  if (inner.includes(".")) {
    const dottedNum = dottedIpv6ToBigInt(inner);
    return dottedNum === null ? null : bigIntToIpv6(dottedNum);
  }
  return isIPv6(inner) ? inner : null;
}

function compressIpv6(groups) {
  let bestStart = -1;
  let bestLen = 0;
  let runStart = -1;
  for (let i = 0; i < groups.length; i += 1) {
    if (groups[i] === "0") {
      if (runStart < 0) runStart = i;
      const runLen = i - runStart + 1;
      if (runLen > bestLen) { bestLen = runLen; bestStart = runStart; }
    } else {
      runStart = -1;
    }
  }
  if (bestLen < 2) return groups.join(":");
  const before = groups.slice(0, bestStart).join(":");
  const after = groups.slice(bestStart + bestLen).join(":");
  return `${before}::${after}`;
}

function bigIntToIpv6(value) {
  const groups = [];
  let v = value;
  for (let i = 0; i < 8; i += 1) {
    groups.unshift((v & 0xffffn).toString(16));
    v >>= 16n;
  }
  return compressIpv6(groups);
}

export function expandIPv6Cidr(value, maxSamples = 4) {
  const match = String(value).match(/^([0-9a-fA-F:]+)\/(\d{1,3})$/);
  if (!match) return [];
  const base = ipv6ToBigInt(match[1]);
  const prefix = Number(match[2]);
  if (base === null || prefix < 0 || prefix > 128) return [];
  const size = 1n << BigInt(128 - prefix);
  const first = prefix >= 127 ? base : base + 1n;
  const last = prefix >= 127 ? base + size - 1n : base + size - 2n;
  if (last < first) return [];
  const count = BigInt(Math.min(maxSamples, Number(last - first + 1n)));
  if (count === 1n) return [{ address: bigIntToIpv6(first), port: null }];
  return Array.from({ length: Number(count) }, (_, index) => {
    const offset = ((last - first) * BigInt(index)) / (count - 1n);
    return { address: bigIntToIpv6(first + offset), port: null };
  });
}

// 统一 CIDR 展开：先试 IPv4，不匹配再试 IPv6
export function expandCidr(value, maxSamples = 4) {
  const v4 = expandIPv4Cidr(value, maxSamples);
  if (v4.length > 0) return v4;
  return expandIPv6Cidr(value, maxSamples);
}

export function parseCandidate(value) {
  const line = stripComment(String(value || ""));
  if (!line) return null;

  const cidr = expandCidr(line, 1);
  if (cidr.length > 0) return cidr[0];

  const fromUrl = parseUrlCandidate(line);
  if (fromUrl) return fromUrl;

  const bracketHostPort = line.match(/^\[([^\]]+)\]:(\d{1,5})$/);
  if (bracketHostPort) {
    const port = Number(bracketHostPort[2]);
    if (port < 1 || port > 65535) return null;
    const address = bracketInnerAddress(bracketHostPort[1]);
    return address ? { address, port } : null;
  }

  // P-17 all 单：不带端口的方括号写法（[::ffff:192.168.0.1]、[64:ff9b::10.0.0.1]）以前整条落空、
  // 既不进池也不进 dropped 计数。规范化后走正常过滤：私网内嵌段计入 dropped.nonPublic。
  const bracketOnly = line.match(/^\[([^\]]+)\]$/);
  if (bracketOnly) {
    const address = bracketInnerAddress(bracketOnly[1]);
    return address ? { address, port: null } : null;
  }

  const hostPort = line.match(/^([^\s:/]+):(\d{1,5})$/);
  if (hostPort) {
    const port = Number(hostPort[2]);
    if (port < 1 || port > 65535) return null;
    return { address: hostPort[1], port };
  }

  // P-17 补单：文本形式 mapped 地址（::ffff:1.2.3.4）以前在解析阶段被静默丢弃、不进 dropped 计数；
  // 现在规范化后走正常过滤——私网内嵌段计入 dropped.nonPublic，公网的按内嵌 IPv4 进池。
  const mappedBare = ipv4MappedEmbedded(line);
  if (mappedBare) return { address: mappedBare, port: null };
  if (line.includes(".")) {
    const dottedNum = dottedIpv6ToBigInt(line);
    if (dottedNum !== null) return { address: bigIntToIpv6(dottedNum), port: null };
  }

  if (/^[a-zA-Z0-9.-]+$/.test(line) || isIPv4(line) || isIPv6(line)) {
    return { address: normalizeAddress(line), port: null };
  }

  return null;
}

function parseText(text, source, maxCidrSamples = DEFAULT_CIDR_SAMPLES) {
  const candidates = [];
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = stripComment(raw).trim();
    if (!line) continue;
    // 「IP 端口」两列格式（NiREvil country_proxies/US.txt 这类），整行当成一个 IP:端口
    const pair = line.match(/^(\d{1,3}(?:\.\d{1,3}){3})\s+(\d{1,5})$/);
    if (pair && isIPv4(pair[1]) && Number(pair[2]) >= 1 && Number(pair[2]) <= 65535) {
      candidates.push({ address: pair[1], port: Number(pair[2]), source });
      continue;
    }
    for (const token of line.split(/[\s,]+/)) {
      if (!token) continue;
      const cidr = expandCidr(token, maxCidrSamples);
      if (cidr.length > 0) {
        candidates.push(...cidr.map((candidate) => ({ ...candidate, source })));
        continue;
      }
      const candidate = parseCandidate(token);
      if (candidate) candidates.push({ ...candidate, source });
    }
  }
  return candidates;
}

// 网页 / 任意 JSON：直接把正文里出现的 IPv4 全抠出来（wetest 表格、vps789 三网 JSON 之类）
// IPv6 不收录：只计数，不改收录逻辑（见 countDroppedIpv6Lines）。
const IPV4_RE = /\b(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}\b/g;
export function parseScrape(text, source) {
  const seen = new Set();
  const out = [];
  for (const address of String(text || "").match(IPV4_RE) || []) {
    if (seen.has(address)) continue;
    seen.add(address);
    out.push({ address, port: null, source });
  }
  return out;
}

// parseScrape 丢弃的 IPv6 行数：含至少一个 IPv6 token 的行数（该行 IPv6 未被收录）。
// 只计数、不改收录逻辑；调用方记进该源 health 的 droppedIpv6。
// 先去行尾注释再分词：#US 这类标签也在 # 后，2001:db8::1#US 不去注释的话
// 整个 token 含 #，isIPv6 拒绝，漏计。
export function countDroppedIpv6Lines(text) {
  let count = 0;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = stripComment(raw);
    const dropped = line.split(/[\s,;]+/).some((token) => {
      if (!token) return false;
      // IPv4:port 不是 IPv6：isIPv6 只看冒号和字符集，会把 1.1.1.1:443 误判为 IPv6。
      if (isIPv4(token)) return false;
      const host = token.replace(/:(\d{1,5})$/, "");
      if (host !== token && isIPv4(host)) return false;
      if (isIPv6(token)) return true;
      // 带端口的 [v6]:port 或 v6:port 形式也算丢弃的 IPv6
      return host !== token && isIPv6(host);
    });
    if (dropped) count += 1;
  }
  return count;
}

function findHeaderIndex(header, names) {
  const normalized = header.map((cell) => String(cell || "").trim().toLowerCase());
  for (const name of names) {
    const index = normalized.indexOf(String(name).toLowerCase());
    if (index >= 0) return index;
  }
  return -1;
}

function resolveColumnIndex(header, names, fallbackIndex) {
  const found = findHeaderIndex(header, names);
  return found >= 0 ? found : fallbackIndex;
}

// P0-2: 按表头名定位列，找不到表头时回退固定索引，避免上游 CSV 加列导致静默错位
export function parseCsv(text, source, minSpeed = DEFAULT_CSV_MIN_SPEED, options = {}) {
  const rows = String(text || "").trim().split(/\r?\n/);
  if (rows.length < 2) return [];

  const header = rows[0].split(",").map((column) => column.trim());
  const addressIndex = resolveColumnIndex(header, ["ip", "ip地址", "address", "host"], 0);
  const portIndex = resolveColumnIndex(header, ["port", "端口"], 1);
  const tlsIndex = resolveColumnIndex(header, ["tls"], 3);
  const coloIndex = resolveColumnIndex(header, ["datacenter", "数据中心", "colo"], 4);
  const speedIndex = resolveColumnIndex(header, ["speed", "速度", "速度(mb/s)", "mb/s"], header.length - 1);
  const remarkIndex = typeof options.remarkColumn === "number"
    ? options.remarkColumn
    : resolveColumnIndex(header, ["remark", "备注", "城市", "city"], -1);

  return rows.slice(1).flatMap((row) => {
    const columns = row.split(",").map((column) => column.trim());
    const rawAddress = columns[addressIndex];
    const port = Number(columns[portIndex]);
    const tls = columns[tlsIndex];
    const colo = columns[coloIndex];
    const speed = Number(columns[speedIndex]);

    if (!rawAddress || !Number.isFinite(port) || port <= 0 || port > 65535) return [];
    // P-17 all 单：CSV 地址列同样过统一规范化（方括号/mapped/点尾写法），端口以 CSV 端口列为准；
    // 规范化不了的行丢弃，不让带括号的私网地址绕过 nonPublic 过滤进池。
    const parsedAddress = parseCandidate(rawAddress);
    if (!parsedAddress) return [];
    const address = parsedAddress.address;
    if (Number.isFinite(speed) && speed < minSpeed) return [];

    return [{
      address,
      port,
      source,
      tls: String(tls).toLowerCase() === "true",
      colo: colo || "",
      speed: Number.isFinite(speed) ? speed : null,
      ...(remarkIndex >= 0 && columns[remarkIndex] ? { remark: columns[remarkIndex] } : {}),
    }];
  });
}

function parseJson(value, source, maxCidrSamples = DEFAULT_CIDR_SAMPLES) {
  const parsed = JSON.parse(value);
  const items = Array.isArray(parsed) ? parsed : parsed.items || parsed.nodes || parsed.ips || [];
  return items
    .flatMap((item) => {
      if (typeof item === "string") {
        const cidr = expandCidr(item, maxCidrSamples);
        return cidr.length > 0 ? cidr : [parseCandidate(item)].filter(Boolean);
      }
      if (item?.address || item?.host || item?.ip) {
        // P-17 all 单：结构化对象的地址字段同样过统一规范化（方括号/mapped/点尾写法），
        // 显式 port 优先，没有时用地址串里解析出的端口；主机名原样放行（不做 DNS 后校验）。
        const parsedAddress = parseCandidate(String(item.address || item.host || item.ip));
        if (!parsedAddress) return [];
        return [{ address: parsedAddress.address, port: item.port ? Number(item.port) : parsedAddress.port }];
      }
      return [];
    })
    .filter(Boolean)
    .map((candidate) => ({ ...candidate, source }));
}

export function uniqueCandidates(candidates) {
  const seen = new Set();
  const result = [];
  for (const candidate of candidates) {
    const key = `${candidate.address}:${candidate.port || ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}

function getSourceType(source, url) {
  return (typeof source === "object" && source.type) || (url.endsWith(".csv") ? "csv" : "auto");
}

function getSourceName(source, url) {
  return typeof source === "string" ? source : source.name || url;
}

function getMaxBytes(source, defaultMaxBytes = DEFAULT_MAX_SOURCE_BYTES) {
  const value = typeof source === "object" && source.maxBytes ? Number(source.maxBytes) : defaultMaxBytes;
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_MAX_SOURCE_BYTES;
}

async function readResponseText(response, maxBytes) {
  const contentLength = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`source too large: ${contentLength} bytes`);
  }

  if (!response.body?.getReader) {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > maxBytes) throw new Error(`source too large: >${maxBytes} bytes`);
    return text;
  }

  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) throw new Error(`source too large: >${maxBytes} bytes`);
    chunks.push(value);
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

// 国家别名：US 同时认 US、USA、UNITED STATES、美国；其他国家码保持原逻辑。
const COUNTRY_ALIASES = {
  US: ["US", "USA", "UNITED STATES", "美国"],
};

// 反代源按国家标签筛：只留 `IP:端口#US...` 这类注释里带目标国家代码的行（zip.cm.edu.kg / countrymerge 格式）
export function filterLinesByCountry(text, country) {
  const code = String(country || "").trim().toUpperCase();
  if (!code) return String(text || "");
  const tokens = [...new Set([code, ...(COUNTRY_ALIASES[code] || [])])];
  return String(text || "")
    .split(/\r?\n/)
    .filter((line) => {
      const hash = line.indexOf("#");
      if (hash < 0) return false;
      const comment = line.slice(hash + 1).toUpperCase();
      return tokens.some((token) => new RegExp(`(^|[^A-Z])${escapeRegExp(token)}([^A-Z]|$)`).test(comment));
    })
    .join("\n");
}

// 源级别的后过滤：ports 只留指定端口（没写端口的按 443 算）；relayOnly 去掉混进来的 Cloudflare 官方段 IP
export function applySourceFilters(candidates, source) {
  if (typeof source !== "object" || !source) return candidates;
  const ports = Array.isArray(source.ports) && source.ports.length ? new Set(source.ports.map(Number)) : null;
  const cfRanges = source.relayOnly ? CLOUDFLARE_IPV4_RANGES.map(parseV4Cidr) : null;
  return candidates.filter((candidate) => {
    if (ports && !ports.has(Number(candidate.port) || 443)) return false;
    if (cfRanges && isIPv4(candidate.address) && ipv4InRanges(candidate.address, cfRanges)) return false;
    return true;
  }).map((candidate) => (ports && !candidate.port ? { ...candidate, port: 443 } : candidate));
}

async function readLocalFile(path) {
  const { readFile } = await import("node:fs/promises");
  const buf = await readFile(path);
  // FOFA 导出有时是 .gz（或手机上传时被压缩），按 gzip 魔数自动解压
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    const { gunzipSync } = await import("node:zlib");
    return gunzipSync(buf).toString("utf8");
  }
  return buf.toString("utf8");
}

// 本地源：file 指向单个文件；dir 指向文件夹，读里面所有 .txt/.csv/.gz（手机网页直接上传 FOFA 导出即可）
// 容错：单个坏文件只跳过并记进 skippedFiles，不拖垮整源；全部坏了才抛错（源记 ok:false）。
// 目录不存在 → "dir missing"，目录里没有 .txt/.csv/.gz → "dir empty"。
// source.dir / source.file 一律按仓库 ROOT 解析，不依赖 process.cwd()。
// P-15: relay 目录是按日期累积的快照（如 2026-12-07.txt），以前全量重读、永久累积。
// 只保留最近 N 份日期快照（source.keepSnapshots 或 RELAY_SNAPSHOT_KEEP，默认 3）；
// 无日期文件（手工放的 a.csv 之类）不按日期裁剪，全部保留。被裁掉的文件名进 droppedFiles。
export const DEFAULT_SNAPSHOT_KEEP = 3;

export function retainedLocalFiles(names, keepCount = DEFAULT_SNAPSHOT_KEEP) {
  const keep = Number.isFinite(Number(keepCount)) && Number(keepCount) > 0 ? Math.floor(Number(keepCount)) : DEFAULT_SNAPSHOT_KEEP;
  const byName = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  const dated = names.filter((name) => /^\d{4}-\d{2}-\d{2}/.test(name)).sort(byName).reverse();
  const undated = names.filter((name) => !/^\d{4}-\d{2}-\d{2}/.test(name));
  const kept = [...dated.slice(0, keep), ...undated].sort(byName);
  return { kept, dropped: names.filter((name) => !kept.includes(name)).sort(byName) };
}

async function readLocalSource(source) {
  if (source.file) {
    return { text: await readLocalFile(resolveLocalPath(source.file)), skippedFiles: [], droppedFiles: [] };
  }
  const { readdir } = await import("node:fs/promises");
  const dir = resolveLocalPath(source.dir);
  let names;
  try {
    names = (await readdir(dir)).filter((name) => /\.(txt|csv|gz)$/i.test(name)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (error) {
    throw new Error(`dir missing: ${source.dir} (${error.message})`);
  }
  if (names.length === 0) throw new Error(`dir empty: ${source.dir}`);
  const keepCount = source.keepSnapshots ?? process.env.RELAY_SNAPSHOT_KEEP;
  const { kept, dropped: droppedFiles } = retainedLocalFiles(names, keepCount);
  const settled = await Promise.allSettled(
    kept.map((name) => readLocalFile(path.join(dir, name))),
  );
  const texts = [];
  const skippedFiles = [];
  for (let i = 0; i < settled.length; i += 1) {
    const entry = settled[i];
    if (entry.status === "fulfilled") texts.push(entry.value);
    else skippedFiles.push({ file: kept[i], error: entry.reason?.message || String(entry.reason) });
  }
  if (texts.length === 0) {
    throw new Error(`all local files failed: ${skippedFiles.map((item) => `${item.file}: ${item.error}`).join("; ")}`);
  }
  return { text: texts.join("\n"), skippedFiles, droppedFiles };
}

async function fetchRemoteSource(source, { fetchImpl, maxSourceBytes }) {
  const file = typeof source === "object" && source ? source.file || source.dir : "";
  const url = typeof source === "string" ? source : source.url || file;
  const sourceName = getSourceName(source, url);
  const startedAt = Date.now();
  const fail = (error, status = 0) => ({
    health: { name: sourceName, ok: false, status, candidates: 0, ms: Date.now() - startedAt, error },
    candidates: [],
  });
  if (!url) return fail("missing url");

  try {
    let body;
    let status = 200;
    let skippedFiles = [];
    let droppedFiles = [];
    if (file) {
      // 仓库内文件或文件夹（如 sources/relay/fofa/，FOFA 导出的 CSV 直接传进去）
      if (typeof source.readFileImpl === "function") {
        body = await source.readFileImpl(file);
      } else {
        const local = await readLocalSource(source);
        body = local.text;
        skippedFiles = local.skippedFiles;
        droppedFiles = local.droppedFiles || [];
      }
    } else {
      // P0-1: 单源超时，挂掉的源不拖死整轮抓取；signal 透传给 fetchImpl，mock 忽略多余参数也不会炸
      const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(DEFAULT_SOURCE_TIMEOUT_MS) : undefined;
      const response = await fetchImpl(url, signal ? { signal } : undefined);
      if (!response.ok) {
        return fail(`HTTP ${response.status}`, response.status);
      }
      status = response.status;
      body = await readResponseText(response, getMaxBytes(source, maxSourceBytes));
    }
    if (typeof source === "object" && source.country) body = filterLinesByCountry(body, source.country);
    const maxCidrSamples = typeof source === "object" && source.cidrSamples ? Number(source.cidrSamples) : DEFAULT_CIDR_SAMPLES;
    const minSpeed = typeof source === "object" && source.minSpeed ? Number(source.minSpeed) : DEFAULT_CSV_MIN_SPEED;
    const sourceType = getSourceType(source, url);
    let parsed;
    let droppedIpv6 = 0;

    if (sourceType === "scrape") {
      parsed = parseScrape(body, sourceName);
      droppedIpv6 = countDroppedIpv6Lines(body);
    } else if (sourceType === "csv") {
      const remarkColumn = typeof source === "object" && typeof source.remarkColumn === "number" ? source.remarkColumn : undefined;
      parsed = parseCsv(body, sourceName, minSpeed, { remarkColumn });
    } else {
      try {
        parsed = parseJson(body, sourceName, maxCidrSamples);
      } catch {
        parsed = parseText(body, sourceName, maxCidrSamples);
      }
    }

    parsed = applySourceFilters(parsed, source);
    return {
      health: {
        name: sourceName,
        // 200 但解析出 0 个可用候选不算健康：源变空/变格式时要在 SOURCE_HEALTH 里显形（P-16）
        ok: parsed.length > 0,
        status,
        candidates: parsed.length,
        ...(parsed.length ? {} : { error: "0 candidates" }),
        ms: Date.now() - startedAt,
        ...(file ? { skippedFiles, ...(droppedFiles.length ? { droppedFiles } : {}) } : {}),
        ...(sourceType === "scrape" ? { droppedIpv6 } : {}),
      },
      candidates: parsed,
    };
  } catch (error) {
    return fail(error.message);
  }
}

// 源上标了 repo（如作者自建的私有接口）时只在同名仓库启用，Fork 不继承，避免依赖别人的域名。
export function filterSourcesForRepo(sources = [], repo = "") {
  const current = String(repo || "").toLowerCase();
  return sources.filter((source) => {
    if (!source || typeof source !== "object" || !source.repo) return true;
    return String(source.repo).toLowerCase() === current;
  });
}

export async function collectCandidatesWithHealth({ manualText = "", remoteSources = [], fetchImpl = fetch, maxSourceBytes = DEFAULT_MAX_SOURCE_BYTES, extraBlacklist = "", allowRelay = true } = {}) {
  const manualCandidates = parseText(manualText, "edge-manual");
  const candidates = [...manualCandidates];
  const sourceHealth = [{ name: "edge-manual", ok: true, status: 200, candidates: manualCandidates.length, ms: 0 }];

  // P0-1: 并行抓取所有远程源，单源失败只记 health 不阻断；顺序与输入一致
  const settled = await Promise.allSettled(
    remoteSources.map((source) => fetchRemoteSource(source, { fetchImpl, maxSourceBytes })),
  );
  for (const entry of settled) {
    if (entry.status === "fulfilled") {
      candidates.push(...entry.value.candidates);
      sourceHealth.push(entry.value.health);
    } else {
      sourceHealth.push({ name: "unknown", ok: false, status: 0, candidates: 0, ms: 0, error: entry.reason?.message || String(entry.reason) });
    }
  }

  // 稳定优先：默认放行社区源里的反代 IP（cmliu 源几乎全是 Oracle/AWS/Linode 等反代 IP，
  // 这正是它在国内稳定的原因）。ALLOW_RELAY=0 时只保留 Cloudflare 官方段 IPv4。
  // 标了 cfOnly 的源始终只保留 Cloudflare 官方段（不受 ALLOW_RELAY 影响）；
  // ALLOW_RELAY=0 时所有远程源都只保留官方段。
  const cfOnlySources = new Set(
    remoteSources
      .filter((source) => typeof source === "object" && (source.cfOnly || !allowRelay))
      .map((source) => getSourceName(source, source.url)),
  );
  const blacklist = [...DEFAULT_EDGE_BLACKLIST, ...String(extraBlacklist || "").split(",").map((item) => item.trim()).filter(Boolean)];
  const { candidates: filtered, dropped } = filterEdgeCandidates(uniqueCandidates(candidates), { cfOnlySources, blacklist });
  return { candidates: filtered, sourceHealth, dropped };
}

export async function collectCandidates(options = {}) {
  const result = await collectCandidatesWithHealth(options);
  return result.candidates;
}

// Cloudflare 官方 IPv4 段（https://www.cloudflare.com/ips-v4/，AS13335 入口）。
// 社区源（cmliu 等）里混有 Oracle/腾讯云等中转 IP；source.cfOnly=true 时只保留落在这些段里的 IPv4，
// 域名（优选域名）原样保留——它们靠国内 DNS 按运营商选线，最终也要经本机实测才会排前面。
export const CLOUDFLARE_IPV4_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22",
  "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20",
  "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13",
  "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
];

// 网段黑名单默认为空，用环境变量 EDGE_BLACKLIST（逗号分隔 CIDR）按需追加，
// 例如你在本机实测中发现整段不通时。
export const DEFAULT_EDGE_BLACKLIST = [];

function parseV4Cidr(cidr) {
  const match = String(cidr).trim().match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/);
  if (!match || !isIPv4(match[1])) return null;
  const prefix = Number(match[2]);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return { base: (ipv4ToNumber(match[1]) & mask) >>> 0, mask };
}

export function ipv4InRanges(address, ranges) {
  if (!isIPv4(address)) return false;
  const value = ipv4ToNumber(address);
  return ranges.some((cidr) => {
    const parsed = typeof cidr === "string" ? parseV4Cidr(cidr) : cidr;
    return parsed && ((value & parsed.mask) >>> 0) === parsed.base;
  });
}

// P-17: 私有/保留/不可路由的字面地址不能进探测池——污染源给出内网或保留段地址时，
// 探测机就会去打非预期目标。域名候选不受影响（最终要经本机实测）。
const NON_PUBLIC_IPV4_RANGES = [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16", // NOSONAR intentional CIDR constants
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.88.99.0/24", "192.168.0.0/16", // NOSONAR intentional CIDR constants
  "198.18.0.0/15", "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/4", "240.0.0.0/4", // NOSONAR intentional CIDR constants
].map(parseV4Cidr);

function ipv6InPrefix(value, prefixBits, prefixValue) {
  return (value >> BigInt(128 - prefixBits)) === (prefixValue >> BigInt(128 - prefixBits));
}

export function isNonPublicAddress(address) {
  const value = String(address || "").trim();
  if (isIPv4(value)) return ipv4InRanges(value, NON_PUBLIC_IPV4_RANGES);
  // IPv4 写法的 v4-mapped（::ffff:1.2.3.4）：内嵌地址非公网同样拦（注意要在 isIPv6 前判，它带点号）
  const mapped = value.match(/::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i);
  if (mapped && isIPv4(mapped[1])) return ipv4InRanges(mapped[1], NON_PUBLIC_IPV4_RANGES);
  let num = null;
  if (isIPv6(value)) num = ipv6ToBigInt(value);
  else if (value.includes(":")) num = dottedIpv6ToBigInt(value);
  if (num === null) return false;
  const GLOBAL_UNICAST = 0x2000n << 112n; // 2000::/3 之外（ULA/链路本地/多播/保留）一律不算公网单播
  if (!ipv6InPrefix(num, 3, GLOBAL_UNICAST)) return true;
  // P-17 补单：2001::/23 是 IETF 协议分配特殊段，内含 Teredo（2001::/32）、ORCHID（2001:10::/28）、
  // ORCHIDv2（2001:20::/28）、基准测试（2001:2::/48）等子分配，都不是普通公网单播入口，整段拦
  if (ipv6InPrefix(num, 23, 0x2001n << 112n)) return true;
  // 文档段 2001:db8::/32、6to4 2002::/16、后文档段 3fff::/20 在全局单播内，单独拦
  if (ipv6InPrefix(num, 32, 0x20010db8n << 96n)) return true;
  if (ipv6InPrefix(num, 16, 0x2002n << 112n)) return true;
  if (ipv6InPrefix(num, 20, 0x3fffn << 112n)) return true;
  return false;
}

export function filterEdgeCandidates(candidates, { cfOnlySources = new Set(), blacklist = DEFAULT_EDGE_BLACKLIST } = {}) {
  const cfRanges = CLOUDFLARE_IPV4_RANGES.map(parseV4Cidr);
  const black = blacklist.map(parseV4Cidr).filter(Boolean);
  const dropped = { blacklisted: 0, notCloudflare: 0, nonPublic: 0 };
  const kept = candidates.filter((candidate) => {
    const address = candidate?.address;
    if (isNonPublicAddress(address)) { dropped.nonPublic += 1; return false; }
    if (!isIPv4(address)) return true;
    if (ipv4InRanges(address, black)) { dropped.blacklisted += 1; return false; }
    if (cfOnlySources.has(candidate.source) && !ipv4InRanges(address, cfRanges)) { dropped.notCloudflare += 1; return false; }
    return true;
  });
  return { candidates: kept, dropped };
}
