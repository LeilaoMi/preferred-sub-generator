import { generateClashSubscription } from "../generator/clash.js";
import { generateShadowrocketSubscription } from "../generator/shadowrocket.js";
import { generateSingboxSubscription } from "../generator/singbox.js";
import { generateVlessUri } from "../generator/vless.js";
import { generateSurgeSubscription } from "../generator/surge.js";
import { generateLoonSubscription } from "../generator/loon.js";
import { generateStashSubscription } from "../generator/stash.js";
import { requireReadAuth } from "../security/auth.js";
import { checkRateLimit } from "../security/rate-limit.js";
import { SUB_CACHE_PARAMS, cachedTextResponse, jsonResponse, matchPublicEdgeCache, privateTextResponse, publicCacheKey, putPublicEdgeCache, unauthorizedResponse } from "../utils/response.js";
import { formatEdgeNodeName } from "../utils/colo.js";
import { ipScoreKey, loadIpScores, normalizeIsp, scoreForNode, validPort } from "./ip-feedback.js";
import { applySnapshotFallback, CN_COMMUNITY_KEY, CN_VERIFIED_KEY, readSnapshot, snapshotList } from "./cn-verified.js";
import { applyHostRotation, readHostHealth, rotationEnabled } from "./host-health.js";
import { getNodeConfig, getNodeConfigFromUrl, nodeConfigToTemplate, validateNodeConfig } from "../config/nodes.js";
import { readBestIps, readBestIpsV6, readPendingCnIps } from "./kv.js";
import { filterNodesByColo, isMeasuredOk, isPinnedNode, parseColoFilter, readMinNodes, readRttDropMs, sampleNodes, selectVerifiedNodes, withPreferredPort } from "./node-filter.js";
import { getPreferredPortOrder, NON_TLS_PORTS } from "../utils/ports.js";
import { applyLandingToScores, isAllowedLanding, workerLanding } from "../utils/landing.js";

const MAX_NODES = 50;
// 探测旁路给 edgetunnel 的节点上限
const PROBE_MAX_NODES = 30;

const EDGE_PROBE_UUID = "00000000-0000-4000-8000-000000000000";
const EDGE_TEMPLATE = Object.freeze({
  uuid: EDGE_PROBE_UUID,
  host: "example.com",
  sni: "example.com",
  path: "/",
  port: 443,
  type: "ws",
  security: "tls",
});

function isEdgetunnelProbe(url, request) {
  const uuid = (url.searchParams.get("uuid") || "").toLowerCase();
  const ua = (request.headers.get("user-agent") || "").toLowerCase();
  return url.searchParams.get("host") === "example.com"
    && uuid === EDGE_PROBE_UUID
    && ua.includes("edgetunnel");
}

function getLimit(url, total) {
  const requested = Number(url.searchParams.get("n") || total);
  if (!Number.isFinite(requested) || requested <= 0) return total;
  return Math.min(requested, MAX_NODES, total);
}

export function normalizeNodes(nodes) {
  return nodes.map((node, index) => {
    // 端口无整数/范围校验时，99999 这类非法端口会原样发给客户端导致该节点必死；
    // 非法端口统一回落到 443（CF 边缘标准端口），而不是丢弃整个节点。
    const port = Number(node.port);
    const safePort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 443;
    return { ...node, port: safePort, name: formatEdgeNodeName(node, index) };
  });
}

function generateVlessSubscription(template, nodes) {
  return normalizeNodes(nodes).map((node) => generateVlessUri(template, node)).join("\n");
}


function errorPayload(code, message) {
  return { ok: false, code, message, error: message };
}

function subscriptionHeaders(filename) {
  // P1-4: Subscription-Userinfo 让客户端订阅页显示流量/到期信息，而非空白（私用场景填象征值）
  const expire = Math.floor(Date.now() / 1000) + 30 * 24 * 3600;
  return {
    "Content-Disposition": `inline; filename="${filename}"`,
    "Subscription-Userinfo": `upload=0; download=107374182400; total=107374182400; expire=${expire}`,
    // 告诉客户端多久自动更新一次（小时）：国内实测每 2 小时左右刷新，6 小时拉一次足够
    "Profile-Update-Interval": "6",
  };
}

// P1-5: type 缺省时按客户端 UA 推断格式；显式 ?type= 优先
export function inferTypeFromUa(userAgent) {
  const ua = String(userAgent || "").toLowerCase();
  if (!ua) return null;
  // Stash 的 UA 形如 "Stash/2.x Clash/1.x"，必须先于 clash 判断
  if (ua.includes("stash")) return "stash";
  if (ua.includes("clash") || ua.includes("mihomo")) return "clash";
  if (ua.includes("sing-box") || ua.includes("singbox")) return "sing-box";
  if (ua.includes("surge")) return "surge";
  if (ua.includes("loon")) return "loon";
  if (ua.includes("shadowrocket")) return "shadowrocket";
  if (ua.includes("v2rayng") || ua.includes("v2ray")) return "v2rayng";
  return null;
}

const TRANSPORT_ONLY_TYPES = ["grpc", "tcp", "h2", "http", "httpupgrade", "xhttp", "splithttp", "quic", "kcp"];

// 旧链接里 type= 可能是传输方式（grpc/tcp），不是订阅格式：这种情况按 UA 推断格式，传输方式交给后面的 ws 校验报清楚的错。
// 缓存键也用这个解析结果，保证 UA 推断出的不同格式不会共享同一份缓存正文（另有 Vary: User-Agent 兜底）。
export function resolveSubType(url, request) {
  const rawTypeParam = url.searchParams.get("type");
  const transportOnly = rawTypeParam && !url.searchParams.get("net") && TRANSPORT_ONLY_TYPES.includes(rawTypeParam.toLowerCase());
  const explicitType = transportOnly ? null : rawTypeParam;
  return (explicitType || inferTypeFromUa(request?.headers?.get?.("user-agent")) || "vless").toLowerCase();
}
function base64Encode(text) {
  if (typeof btoa === "function") {
    return btoa(unescape(encodeURIComponent(text)));
  }
  return Buffer.from(text, "utf8").toString("base64");
}

function wrapText(text, width) {
  // P-38: 宽度只认正整数——小数先向下取整，非数字/非正数不换行。
  // 之前 76.5 会拼出非法量词实际等于不换行，还不报错。
  const w = Math.floor(Number(width));
  if (!Number.isFinite(w) || w <= 0) return text;
  return text.match(new RegExp(`.{1,${w}}`, "g"))?.join("\n") || text;
}

// 子域名决定运营商：ct./cu./cm.<你的域名>（也认 dx/lt/yd）。edgetunnel 的 sub:// 会丢掉 ?参数但保留子域名，
// 所以给 Pages 项目多绑几个子域名，就能在 edgetunnel 里分别填三网订阅。
const HOST_ISP = { ct: "CT", dx: "CT", cu: "CU", lt: "CU", cm: "CM", yd: "CM" };
export function ispFromHost(hostname) {
  const label = String(hostname || "").toLowerCase().split(".")[0];
  return HOST_ISP[label] || null;
}

async function readProbeState(kv) {
  try {
    return JSON.parse((await kv?.get?.("CN_PROBE_STATE")) || "{}") || {};
  } catch {
    return {};
  }
}

// edgetunnel 拉 sub:// 时：非 2xx 会被它变成 127.0.0.1:1234 假节点，而且请求没有超时。
// 所以探测旁路永远返回 200，并缓存 5 分钟；生成失败时退回国内快照。
const EDGE_CACHE_SECONDS = 300;

// P-18: edgetunnel 旁路的响应随 n/mode/colo/rank/isp 变化，缓存键必须把这些参数带上，
// 否则第一个请求的结果会被同 isp 的后续请求误命中。
export function edgeCacheKey(url, edgeIsp) {
  const params = new URLSearchParams();
  params.set("isp", edgeIsp || "");
  for (const name of ["n", "mode", "colo", "rank", "isp"]) {
    const value = url.searchParams.get(name);
    if (value !== null && value !== "") params.set(name, value);
  }
  return new Request(`${url.origin}/__edge-cache/sub?${params.toString()}`);
}

async function edgeSnapshotResponse(env, isp, probeState = null) {
  let items = [];
  try {
    items = snapshotList(await readSnapshot(env.SUB_KV, CN_VERIFIED_KEY).catch(() => null), isp);
  } catch {
    items = [];
  }
  // P-19: 回退快照与主路径同口径——落地白名单同样过滤（没有 colo 的快照节点证明不了落地，
  // 开了白名单时剔除）；过滤后为空就显式失败，不再返回 200 空正文被缓存 5 分钟冒充可用。
  const landing = workerLanding(env, probeState);
  const landed = landing ? items.filter((item) => isAllowedLanding(item.colo, landing)) : items;
  const nodes = dropTlsPortMismatch(landed.slice(0, PROBE_MAX_NODES), EDGE_TEMPLATE);
  if (nodes.length === 0) {
    console.log(`edge snapshot fallback empty (isp=${isp || "all"} landing=${landing ? "on" : "off"})`);
    return jsonResponse(errorPayload("NO_AVAILABLE_NODES", "No available nodes"), 503);
  }
  return privateTextResponse(base64Encode(generateVlessSubscription(EDGE_TEMPLATE, nodes)), "text/plain; charset=utf-8", subscriptionHeaders("preferred-sub-edge.txt"));
}

export async function handleSub(request, env) {
  const url = new URL(request.url);
  if (!isEdgetunnelProbe(url, request)) {
    // P-09 复审：普通公开响应不再只靠 Cache-Control 头碰运气。先以公开身份定缓存键（键内含解析后的订阅格式与 cf colo），
    // Cache API 显式 match/put（与 edgetunnel 旁路同一机制）；限流仍在命中前计数，变参请求必然未命中并走限流。
    let auth = null;
    try {
      auth = await requireReadAuth(request, env);
    } catch {
      auth = null;
    }
    if (auth?.public) {
      const readRate = checkRateLimit(request, { keyPrefix: "sub-anon-read", maxAttempts: 60, windowMs: 60_000, blockMs: 60_000 });
      if (!readRate.allowed) return jsonResponse({ error: readRate.error }, readRate.status);
      const cacheKey = publicCacheKey(request, {
        extras: { __type: resolveSubType(url, request), __cfcolo: String(request.cf?.colo || "") },
        keepParams: SUB_CACHE_PARAMS,
      });
      const hit = await matchPublicEdgeCache(cacheKey);
      if (hit) return hit;
      const response = await buildSub(request, env, url, false, { skipAnonReadRateLimit: true });
      if (response?.ok && String(response.headers.get("Cache-Control") || "").startsWith("public")) {
        await putPublicEdgeCache(cacheKey, response);
      }
      return response;
    }
    return buildSub(request, env, url, false);
  }

  // P-09 复审：edgetunnel 旁路同样计入匿名读限流（命中缓存也计数），改 n/colo 等参数反复请求不会绕开限流。
  const edgeRate = checkRateLimit(request, { keyPrefix: "sub-anon-read", maxAttempts: 60, windowMs: 60_000, blockMs: 60_000 });
  if (!edgeRate.allowed) return jsonResponse({ error: edgeRate.error }, edgeRate.status);

  const cache = typeof caches !== "undefined" ? caches.default : null;
  // P-19: 默认运营商与主路径同口径——子域名 → Pages SUB_DEFAULT_ISP → China Probe 写入 KV 的 defaultIsp。
  // P-09 回退修：子域名或 SUB_DEFAULT_ISP 已给出运营商时缓存键不依赖探测状态，先算键查缓存，
  // 命中直接返回、不读 CN_PROBE_STATE；只有算不出键（须靠 defaultIsp 派生）时才先读，
  // 回退快照需要的探测状态也推迟到真正回退时再读，未命中路径口径不变。
  let edgeProbeState = null;
  let edgeIsp = ispFromHost(url.hostname) || normalizeIsp(env.SUB_DEFAULT_ISP);
  if (!edgeIsp) {
    edgeProbeState = await readProbeState(env.SUB_KV);
    edgeIsp = normalizeIsp(edgeProbeState?.defaultIsp);
  }
  const cacheKey = edgeCacheKey(url, edgeIsp);
  if (cache) {
    try {
      const hit = await cache.match(cacheKey);
      if (hit) return hit;
    } catch {
      // 缓存不可用时直接生成
    }
  }
  let response;
  try {
    response = await buildSub(request, env, url, true);
  } catch (error) {
    console.log(`edge sub failed: ${error?.message || error}`);
    response = null;
  }
  if (!response || !response.ok) {
    if (!edgeProbeState) edgeProbeState = await readProbeState(env.SUB_KV);
    response = await edgeSnapshotResponse(env, edgeIsp, edgeProbeState);
  }
  if (cache && response.ok) {
    try {
      const cached = new Response(response.clone().body, response);
      cached.headers.set("Cache-Control", `public, max-age=${EDGE_CACHE_SECONDS}`);
      cached.headers.set("Vary", "User-Agent");
      await cache.put(cacheKey, cached);
    } catch {
      // 忽略缓存写入失败
    }
  }
  return response;
}

async function buildSub(request, env, url, edgeProbe, options = {}) {
  const auth = edgeProbe ? { authorized: true } : await requireReadAuth(request, env);
  if (!auth.authorized) return unauthorizedResponse();
  // P-09: 公开模式匿名读加限流（60 次/分/isolate，给订阅客户端留余量）。
  // 普通路径的限流已在 handleSub 命中缓存前计过一次（skipAnonReadRateLimit），避免同一请求计两次；
  // edgetunnel 旁路在 handleSub 入口同样计入这只桶。
  if (!edgeProbe && auth.public && !options.skipAnonReadRateLimit) {
    const readRate = checkRateLimit(request, { keyPrefix: "sub-anon-read", maxAttempts: 60, windowMs: 60_000, blockMs: 60_000 });
    if (!readRate.allowed) return jsonResponse({ error: readRate.error }, readRate.status);
  }

  const type = edgeProbe ? "base64" : resolveSubType(url, request);
  const explicitMode = url.searchParams.get("mode");
  // 2026-10-12：mode 只支持 sample。cidr 已删除（实测证伪），显式拒绝比静默忽略诚实。
  if (explicitMode && explicitMode !== "sample") {
    return jsonResponse(errorPayload("UNSUPPORTED_MODE", `Unsupported mode: ${explicitMode}. Supported: sample`), 400);
  }
  const sampleMode = explicitMode === "sample";
  // 节点参数：URL 查询参数优先（无状态，对标其他订阅器），环境变量兜底。
  // edgetunnel 探测直接用占位模板，不需要真实节点配置（edgetunnel 只提取 IP，节点信息用它自己的）。
  let template;
  if (edgeProbe) {
    template = EDGE_TEMPLATE;
  } else {
    let nodeConfig = getNodeConfigFromUrl(url);
    // 公开模式（未设 SUB_PUBLIC=0、匿名访问）下绝不回退到服务端模板（KV TEMPLATE / VLESS_*），
    // 否则任何人不带参数访问 /sub 就能拿到真实 UUID、域名和路径。
    const serverTemplateAllowed = !auth.public;
    // KV 热替换（借鉴 baiyujun/cloudflare-top200-fixed-subscription 的思路，MIT）：
    // KV 里有 TEMPLATE 时优先用，不用改环境变量、不用重部署
    if (!nodeConfig && serverTemplateAllowed && env.SUB_KV) {
      try {
        const { readTemplate } = await import("./kv.js");
        const kvTemplate = await readTemplate(env.SUB_KV).catch(() => null);
        if (kvTemplate && kvTemplate.uuid) {
          nodeConfig = {
            uuid: kvTemplate.uuid,
            sni: kvTemplate.sni || "",
            host: kvTemplate.host || "",
            path: kvTemplate.path || "",
            port: Number(kvTemplate.port) || 443,
            type: kvTemplate.type || "ws",
            security: kvTemplate.security || "tls",
          };
        }
      } catch {
        // KV 读取失败，继续走环境变量
      }
    }
    if (!nodeConfig && !serverTemplateAllowed) {
      return jsonResponse({ error: "公开模式下请在订阅 URL 中携带 uuid/sni/host 等节点参数；服务端模板只对带只读 token 的请求生效（需设 SUB_PUBLIC=0）" }, 400);
    }
    if (!nodeConfig) {
      try {
        nodeConfig = getNodeConfig(env);
      } catch (error) {
        return jsonResponse({ error: "缺少节点配置：请在订阅 URL 中携带 uuid/sni/host 等参数，或配置 VLESS_* 环境变量，或在 KV 中设置 TEMPLATE" }, 400);
      }
    }
    const configWarnings = validateNodeConfig(nodeConfig);
    if (configWarnings.some((w) => w.level === "error")) {
      return jsonResponse({ error: configWarnings.find((w) => w.level === "error").message }, 500);
    }
    template = nodeConfigToTemplate(nodeConfig);
    // 所有生成器都只会写 WebSocket 传输；其他传输（grpc/tcp/xhttp）明确拒绝，免得生成连不上的配置
    const transport = String(template.type || "ws").toLowerCase();
    if (transport !== "ws") {
      return jsonResponse(errorPayload("UNSUPPORTED_TRANSPORT", `只支持 ws 传输，当前节点是 ${transport}`), 400);
    }
  }
  const { colos, requested: requestedColos } = parseColoFilter(url.searchParams.get("colo"), request);
  // 2026-10-12 重设计：删除 mode=cidr（Karing 真实链路验证失败，已证伪）。
  // 采样不解决"IP 是否服务你的域名"问题，删掉比留着诚实。
  let nodes;
  let scores = null;
  try {
    nodes = await readBestIps(env.SUB_KV);
  } catch (error) {
    console.log(`readBestIps failed: ${error?.message || error}`);
    nodes = [];
  }
  // P-21 续修：偏好端口在读池后立刻统一，待验证池合并、countOk、新鲜度兜底和最终选择都按输出端口查成绩，
  // 不再出现「先按原端口选中并装饰、再改成偏好端口输出」的错配。快照兜底节点没有 ports 数组、按自身端口评分，不受影响。
  const portOrder = getPreferredPortOrder(env);
  nodes = nodes.map((node) => withPreferredPort(node, portOrder));
  const rankOff = url.searchParams.get("rank") === "off";
  // ?isp=ct|cu|cm 分运营商订阅：只用该运营商探针的国内实测排序；缺省为三网综合
  // edgetunnel 的 sub:// 只取域名（url.origin），带不了 ?isp=，所以默认运营商也可用 GitHub 变量 SUB_DEFAULT_ISP 设置
  // （china-probe 写进 CN_PROBE_STATE.defaultIsp），或 Pages 环境变量同名。
  const ispParam = String(url.searchParams.get("isp") || "").toLowerCase();
  const probeState = await readProbeState(env.SUB_KV);
  // 落地白名单（SUB_LANDING）：落在白名单外的判死，没机房信息的不算实测 ok，也不拿未实测节点补位。
  // P-22 补单：rank=off 只关排序、不豁免白名单（/sub 是订阅输出面；/best?rank=off 拉全池供本机实测，不走这里）
  const landing = workerLanding(env, probeState);
  // final7 P-21：rank=off 只关排序，不得同时丢掉探测状态里的默认运营商——判死剔除须与默认排名同一路线口径
  // （显式 ?isp= / 子域名 / SUB_DEFAULT_ISP 仍优先，显式 isp=all 仍表示三网综合）。
  const isp = ispParam === "all" ? null : normalizeIsp(ispParam) || ispFromHost(url.hostname) || normalizeIsp(env.SUB_DEFAULT_ISP) || normalizeIsp(probeState.defaultIsp);
  if (!rankOff) {
    // 选节点只认最近 SUB_VERIFIED_DAYS 天（默认 3）的国内实测，太旧的实测不代表现在的线路
    try {
      ({ scores } = await loadIpScores(env, { days: env.SUB_VERIFIED_DAYS || 3, isp }));
      scores = applyLandingToScores(scores, landing);
    } catch (error) {
      console.log(`loadIpScores failed: ${error?.message || error}`);
      scores = null;
    }
    // 待验证反代池里国内实测 ok 的才并入（不在 BEST_IPS 里的）
    if (!sampleMode && scores && scores.size > 0) {
      const dropMs = readRttDropMs(env);
      const nodeKey = (node) => ipScoreKey(node.address, validPort(node.port) ?? 443);
      const known = new Set(nodes.map(nodeKey));
      const pending = (await readPendingCnIps(env.SUB_KV).catch(() => []))
        .map((node) => withPreferredPort(node, portOrder))
        .filter((node) => !known.has(nodeKey(node)) && isMeasuredOk(scoreForNode(scores, node), dropMs))
        .map(({ pendingCn, ...node }) => ({ ...node, name: node.address, source: node.source }));
      nodes = [...nodes, ...pending];
    }
    // 兜底：新鲜的国内实测 ok 不够 SUB_MIN_NODES 时，先用自己最后一次正常的国内快照，再用社区实测池
    if (!sampleMode) {
      const dropMs = readRttDropMs(env);
      const floor = readMinNodes(env);
      const countOk = () => nodes.filter((node) => isMeasuredOk(scoreForNode(scores, node), dropMs)).length;
      if (countOk() < floor) {
        ({ nodes, scores } = applySnapshotFallback(nodes, scores, snapshotList(await readSnapshot(env.SUB_KV, CN_VERIFIED_KEY), isp), { penalty: 50, source: "cn-snapshot" }));
        // 先过白名单再判断够不够，免得白名单外的快照节点把社区池兜底挡掉
        scores = applyLandingToScores(scores, landing);
      }
      if (countOk() < floor) {
        ({ nodes, scores } = applySnapshotFallback(nodes, scores, snapshotList(await readSnapshot(env.SUB_KV, CN_COMMUNITY_KEY).catch(() => null), isp), { penalty: 1000, source: "cn-community" }));
        // 社区池是别人按别人的规则测的，同样过一遍白名单
        scores = applyLandingToScores(scores, landing);
      }
    }
  }
  if (rankOff && !scores) {
    // P-22 补单 + Instinct终审：rank=off 只关排序、不豁免成绩读取——白名单开启时靠成绩证明落地，
    // 白名单关闭时靠成绩剔除输出端口判死节点（否则 rank=off 能输出默认路径已判死的节点）。
    // 只加载成绩、不并待验证池/快照兜底，rank=off 的原池顺序语义不变。
    try {
      ({ scores } = await loadIpScores(env, { days: env.SUB_VERIFIED_DAYS || 3, isp }));
      if (landing) scores = applyLandingToScores(scores, landing);
    } catch (error) {
      console.log(`loadIpScores failed: ${error?.message || error}`);
      scores = null;
    }
  }
  // P1-3: SUB_PREFERRED_PORTS 可覆盖端口顺序（portOrder 已在读池后统一应用，见上）
  // 先过滤（TLS 端口不匹配）再截断，避免坏节点占满名额后返回空
  const coloFilter = filterNodesByColo(nodes, colos);
  const colosFiltered = dropTlsPortMismatch(
    coloFilter.nodes.map((node) => withPreferredPort(node, portOrder)),
    template,
  );
  // P-22: 普通 /sub 的 colo 零命中显式 503，不再静默回退全量（/best 仍用 filter.fallback
  // 显式报告回退，口径不变）；edgetunnel 探测保留回退，靠快照兜底和 200 契约兜底。
  if (!edgeProbe && (coloFilter.fallback || (requestedColos.length > 0 && colos.length === 0))) {
    return jsonResponse(errorPayload("COLO_NO_MATCH", `No nodes match colo: ${requestedColos.join(",")}`), 503);
  }
  const limit = getLimit(url, edgeProbe ? PROBE_MAX_NODES : MAX_NODES);
  if (sampleMode) {
    // 显式 mode=sample 才随机抽样（可选玩法，不再是 edgetunnel 的默认行为）
    // P-22: 落地白名单是输出约束，sample 同样只从「已证明落地」节点里抽；一个都没有就显式空结果（503），不拿未证明节点凑数
    if (landing) {
      const dropMs = readRttDropMs(env);
      // P-22 all 单：保留手动置顶例外，与默认排名同口径——没测过或没被证明落点在外的置顶节点可抽样；
      // 已被证明落点在外（成绩带 offLanding/unreachable）的置顶照样剔除，非置顶节点仍只收已证明的。
      const proven = colosFiltered.filter((node) => {
        const score = scoreForNode(scores, node);
        return isMeasuredOk(score, dropMs) || (isPinnedNode(node) && score?.unreachable !== true);
      });
      nodes = proven.length > 0 ? sampleNodes(proven, { limit, scores, env }) : [];
    } else {
      nodes = sampleNodes(colosFiltered, { limit, scores, env });
    }
  } else if (rankOff) {
    // P-22 补单：白名单开启时 rank=off 同样只输出能证明落地的实测 ok 节点（无证明走下面显式 503）
    if (landing) {
      const dropMs = readRttDropMs(env);
      // P-22 all 单：置顶例外与 mode=sample 同口径（见上），rank=off 只关排序不豁免这条例外
      nodes = colosFiltered.filter((node) => {
        const score = scoreForNode(scores, node);
        return isMeasuredOk(score, dropMs) || (isPinnedNode(node) && score?.unreachable !== true);
      }).slice(0, limit);
    } else {
      // Instinct终审：白名单关时 rank=off 仍须剔除输出端口已判死节点（只关排序、不豁免判死剔除，
      // 与默认/抽样同口径）；未实测/无成绩节点照常按池顺序输出。成绩加载失败时无从判死，保持原输出。
      nodes = colosFiltered.filter((node) => scoreForNode(scores, node)?.unreachable !== true).slice(0, limit);
    }
  } else {
    // 默认（含 edgetunnel 探测）：固定输出 国内实测 ok > 手动置顶 > 过审池补齐，每次结果一致
    // P-22: 开了落地白名单时不允许“全部判死退回原列表”的静默回退，空结果由下面显式 503
    nodes = selectVerifiedNodes(colosFiltered, scores, { limit, env, fill: !landing, allowEmptyFallback: !landing });
  }
  // P2-6: ?ip6=1 追加未实测 IPv6（不占 limit 名额、不进排名抽样；探测旁路不混入）
  if (!edgeProbe && url.searchParams.get("ip6") === "1") {
    const v6Nodes = await readBestIpsV6(env.SUB_KV);
    // P-22: 落地白名单开启时 ip6 追加只收能证明落地的节点（带 colo 且在白名单内）；当前 v6 池条目没有 colo，就一个都不追加，也绝不拿 v6 把已空的结果「救」成 200
    let v6Candidates = landing ? v6Nodes.filter((node) => isAllowedLanding(node.colo || node.userColo, landing)) : v6Nodes;
    // Instinct终审：显式 colo 是输出约束，ip6 追加同样只收机房命中请求筛选的节点；v6 池条目无机房信息时一个都不追加（不拿无证明节点把筛选绕过去）
    if (requestedColos.length > 0) {
      const wanted = new Set(colos.map((c) => String(c).trim().toUpperCase()));
      v6Candidates = v6Candidates.filter((node) => [node.colo, node.userColo].some((c) => c && wanted.has(String(c).trim().toUpperCase())));
    }
    // P-38: ip6 追加同样过 TLS 端口过滤，非 TLS 端口的 v6 节点进不了 TLS 订阅，不混进来
    nodes = [...nodes, ...dropTlsPortMismatch(v6Candidates.map((node) => withPreferredPort({ ...node, name: `[IPv6] ${node.name || node.address}` }, portOrder)), template)];
  }
  // 多域名轮换（可选，SUB_ROTATE_HOSTS=1）：节点的 host/sni 只用该运营商国内体检没被墙的域名
  if (!edgeProbe) {
    const health = await readHostHealth(env.SUB_KV).catch(() => null);
    if (rotationEnabled(health, env)) nodes = applyHostRotation(nodes, template, health, { isp, env });
  }
  const generatorOptions = { autoTest: true };
  // 2026-10-12：url-test 常开。服务器只保证"节点活着"，最终选择交给客户端实测——
  // 客户端在 Leo 的线路上测，比服务器在美国测诚实。

  if (nodes.length === 0) {
    return jsonResponse(errorPayload("NO_AVAILABLE_NODES", "No available nodes"), 503);
  }

  // P-09：公开模式（匿名）响应允许边缘缓存 600 秒并带 Vary: User-Agent（格式可由 UA 推断），
  // 实际入缓存由 handleSub 的 Cache API put 完成；带 token 的响应保持 private 不缓存。
  const respond = (text, contentType, filename) => (
    !edgeProbe && auth.public
      ? cachedTextResponse(text, contentType, { ...subscriptionHeaders(filename), Vary: "User-Agent" })
      : privateTextResponse(text, contentType, subscriptionHeaders(filename))
  );

  if (edgeProbe) {
    return privateTextResponse(base64Encode(generateVlessSubscription(template, nodes)), "text/plain; charset=utf-8", subscriptionHeaders("preferred-sub-edge.txt"));
  }

  if (type === "vless") {
    return respond(generateVlessSubscription(template, nodes), "text/plain; charset=utf-8", "preferred-sub.txt");
  }

  if (type === "v2rayng" || type === "base64") {
    const wrap = Number(url.searchParams.get("wrap") || 0);
    const encoded = wrapText(base64Encode(generateVlessSubscription(template, nodes)), wrap);
    return respond(encoded, "text/plain; charset=utf-8", "preferred-sub-base64.txt");
  }

  if (type === "shadowrocket") {
    return respond(generateShadowrocketSubscription(template, normalizeNodes(nodes)), "text/plain; charset=utf-8", "preferred-sub-shadowrocket.txt");
  }

  if (type === "clash" || type === "mihomo") {
    return respond(generateClashSubscription(template, normalizeNodes(nodes), generatorOptions), "text/yaml; charset=utf-8", "preferred-sub.yaml");
  }

  if (type === "singbox-outbounds") {
    return respond(generateSingboxSubscription(template, normalizeNodes(nodes), { ...generatorOptions, outboundsOnly: true }), "application/json; charset=utf-8", "preferred-sub-outbounds.json");
  }

  if (type === "singbox" || type === "sing-box") {
    return respond(generateSingboxSubscription(template, normalizeNodes(nodes), generatorOptions), "application/json; charset=utf-8", "preferred-sub.json");
  }

  if (type === "surge") {
    return respond(generateSurgeSubscription(template, normalizeNodes(nodes), generatorOptions), "text/plain; charset=utf-8", "preferred-sub-surge.conf");
  }

  if (type === "loon") {
    return respond(generateLoonSubscription(template, normalizeNodes(nodes), generatorOptions), "text/plain; charset=utf-8", "preferred-sub-loon.conf");
  }

  if (type === "stash") {
    return respond(generateStashSubscription(template, normalizeNodes(nodes), generatorOptions), "text/yaml; charset=utf-8", "preferred-sub-stash.yaml");
  }

  return jsonResponse(errorPayload("UNSUPPORTED_SUBSCRIPTION_TYPE", "Unsupported subscription type"), 400);
}

export function dropTlsPortMismatch(nodes, template) {
  if (String(template?.security || "tls") !== "tls") return nodes;
  const bad = new Set(NON_TLS_PORTS);
  return nodes.filter((node) => !bad.has(Number(node?.port)));
}
