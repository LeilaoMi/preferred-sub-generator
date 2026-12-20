#!/usr/bin/env node
// 零门槛部署：复刻者只需要在仓库填 CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID 两个 secret。
// 本脚本在 Actions 里自动：找到或创建 KV 命名空间 / D1 数据库 / Pages 项目，
// 并把它们的 id 写进 wrangler.toml（部署用）和 $GITHUB_ENV（后续步骤用）。
// 已手动配置 CLOUDFLARE_NAMESPACE_ID 的老部署照常使用原命名空间，不会新建。
import fs from "node:fs/promises";

const API = "https://api.cloudflare.com/client/v4";
export const DEFAULTS = {
  project: "preferred-sub-generator",
  kvTitle: "preferred-sub-generator-kv",
  d1Name: "speed-feedback",
};

async function cf(path, { token, method = "GET", body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json().catch(() => ({}));
  return { status: response.status, ok: response.ok && data.success !== false, result: data.result, errors: data.errors };
}

export async function ensureKv({ account, token, title, presetId, fetchImpl }) {
  if (presetId) return { id: presetId, created: false };
  for (let page = 1; page <= 10; page += 1) {
    const list = await cf(`/accounts/${account}/storage/kv/namespaces?per_page=100&page=${page}`, { token, fetchImpl });
    if (!list.ok) throw new Error(`列出 KV 失败 ${list.status}：请确认 token 有 Workers KV Storage 编辑权限`);
    const hit = (list.result || []).find((ns) => ns.title === title);
    if (hit) return { id: hit.id, created: false };
    if (!list.result || list.result.length < 100) break;
  }
  const created = await cf(`/accounts/${account}/storage/kv/namespaces`, { token, method: "POST", body: { title }, fetchImpl });
  if (!created.ok) throw new Error(`创建 KV 失败 ${created.status}`);
  return { id: created.result.id, created: true };
}

// D1 是可选的（没有时测速回传走 KV），所以失败只告警不中断
export async function ensureD1({ account, token, name, fallbackId, fetchImpl }) {
  const list = await cf(`/accounts/${account}/d1/database?name=${encodeURIComponent(name)}`, { token, fetchImpl });
  if (list.ok) {
    const hit = (list.result || []).find((db) => db.name === name);
    if (hit) return { id: hit.uuid, created: false };
    const created = await cf(`/accounts/${account}/d1/database`, { token, method: "POST", body: { name }, fetchImpl });
    if (created.ok) return { id: created.result.uuid, created: true };
  }
  if (fallbackId) return { id: fallbackId, created: false, assumed: true };
  return { id: "", created: false, skipped: true };
}

export async function ensurePagesProject({ account, token, project, fetchImpl }) {
  const got = await cf(`/accounts/${account}/pages/projects/${project}`, { token, fetchImpl });
  if (got.ok) return { created: false };
  if (got.status !== 404) return { created: false, unknown: true };
  const created = await cf(`/accounts/${account}/pages/projects`, { token, method: "POST", body: { name: project, production_branch: "main" }, fetchImpl });
  if (!created.ok) throw new Error(`创建 Pages 项目失败 ${created.status}：请确认 token 有 Cloudflare Pages 编辑权限`);
  return { created: true };
}

// P-33 all 单：共享哈希盐在部署时由 bootstrap 生成并回读确认后写入 KV，运行时只读不铸。
// KV 值接口走原始文本 body（cf() 的 JSON 序列化不适用）。
export async function ensureHashSalt({ account, token, kvId, fetchImpl = fetch }) {
  const accountId = String(account || "");
  const kvNamespaceId = String(kvId || "");
  // Cloudflare account/KV id 都是 32 位十六进制；先按白名单校验再拼固定 host 的 URL，避免段内字符改写请求路径
  if (!/^[a-f0-9]{32}$/i.test(accountId) || !/^[a-f0-9]{32}$/i.test(kvNamespaceId)) {
    throw new Error("读 KV 哈希盐失败：account 或 kv id 格式无效");
  }
  const url = `${API}/accounts/${accountId}/storage/kv/namespaces/${kvNamespaceId}/values/${encodeURIComponent("SPEEDTEST_CLIENT_HASH_SALT")}`;
  const headers = { Authorization: `Bearer ${token}` };
  const read = async () => {
    const res = await fetchImpl(url, { headers });
    if (res.status === 404) return "";
    if (!res.ok && res.status !== 404) throw new Error(`读 KV 哈希盐失败 ${res.status}`);
    return (await res.text()).trim();
  };
  const existing = await read();
  if (existing.length >= 16) return { provisioned: true, created: false };
  const generated = crypto.randomUUID();
  const put = await fetchImpl(url, { method: "PUT", headers: { ...headers, "Content-Type": "text/plain" }, body: generated });
  if (!put.ok) throw new Error(`写 KV 哈希盐失败 ${put.status}`);
  // 回读确认（KV 传播后应读到刚写入的值）；读不到时明确标记未确认，调用方告警——
  // 运行时 feedback 会在无共享盐时拒绝（503），不会拿未确认的盐落库。
  // 必须连续两次回读一致才算确认：单次回读可能撞在另一并发写覆盖的窗口里读到中间值，
  // 双读一致才说明该值已在 KV 稳定（后写者胜出时采纳其盐，adopted）。
  let candidate = "";
  let candidateReads = 0;
  for (let i = 0; i < 4; i += 1) {
    const current = await read();
    if (current.length >= 16) {
      candidateReads = current === candidate ? candidateReads + 1 : 1;
      candidate = current;
      if (candidateReads >= 2) {
        return current === generated
          ? { provisioned: true, created: true, confirmed: true }
          : { provisioned: true, created: true, confirmed: true, adopted: true };
      }
    } else {
      candidate = "";
      candidateReads = 0;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return { provisioned: false, created: true, confirmed: false };
}

export function renderWrangler({ project, kvId, d1Id, d1Name, compatibilityDate = "2026-06-03", vars = {} }) {
  let text = `name = "${project}"\npages_build_output_dir = "public"\ncompatibility_date = "${compatibilityDate}"\n\n[[kv_namespaces]]\nbinding = "SUB_KV"\nid = "${kvId}"\n`;
  if (d1Id) text += `\n[[d1_databases]]\nbinding = "SPEED_DB"\ndatabase_name = "${d1Name}"\ndatabase_id = "${d1Id}"\n`;
  // P-10: 非密钥变量（如 SUB_PUBLIC=0）要写进 [vars] 持久化，否则 wrangler 部署会清掉只设在仪表盘的明文变量、保护静默失效。
  const varEntries = Object.entries(vars || {}).filter(([key, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && value !== undefined && value !== null && String(value).trim() !== "");
  if (varEntries.length > 0) {
    text += "\n[vars]\n" + varEntries.map(([key, value]) => `${key} = ${JSON.stringify(String(value).trim())}`).join("\n") + "\n";
  }
  return text;
}

function readCommitted(toml, key) {
  const match = toml.match(new RegExp(`${key}\\s*=\\s*"([^"]+)"`));
  return match ? match[1] : "";
}

export async function bootstrap({ env = process.env, fetchImpl = fetch, wranglerPath = "wrangler.toml" } = {}) {
  const account = env.CLOUDFLARE_ACCOUNT_ID;
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!account || !token) throw new Error("请在仓库 Settings → Secrets → Actions 里填 CLOUDFLARE_API_TOKEN 和 CLOUDFLARE_ACCOUNT_ID");
  const project = env.PAGES_PROJECT || DEFAULTS.project;
  const committed = await fs.readFile(wranglerPath, "utf8").catch(() => "");

  const kv = await ensureKv({ account, token, title: env.KV_TITLE || DEFAULTS.kvTitle, presetId: env.CLOUDFLARE_NAMESPACE_ID, fetchImpl });
  // 哈希盐预置（失败不挡部署，但会告警：无共享盐时测速/IP 反馈回 503，直到配 IP_HASH_SALT 或下次部署补齐）
  let salt = { provisioned: false };
  try {
    salt = await ensureHashSalt({ account, token, kvId: kv.id, fetchImpl });
  } catch (error) {
    console.warn(`KV 哈希盐预置失败：${error.message}（无共享盐时反馈接口将拒绝请求，请人工用 wrangler kv put 写入 SPEEDTEST_CLIENT_HASH_SALT 或配置 IP_HASH_SALT）`);
  }
  if (salt.created && !salt.confirmed) {
    console.warn("KV 哈希盐已写入但回读未确认（KV 传播中）：运行时无盐感知时将拒绝反馈，请稍后核查该键是否已生效");
  }
  // 只有原作者账号里才有仓库里写死的 D1 id；复刻者账号查不到会自动新建
  const d1 = await ensureD1({ account, token, name: DEFAULTS.d1Name, fallbackId: env.CLOUDFLARE_NAMESPACE_ID ? readCommitted(committed, "database_id") : "", fetchImpl });
  const pages = env.BOOTSTRAP_PAGES === "1" ? await ensurePagesProject({ account, token, project, fetchImpl }) : { created: false };

  // SUB_PUBLIC 来源优先级：本次 bootstrap 的环境（deploy 工作流传入的仓库变量 vars.SUB_PUBLIC）> 仓库 wrangler.toml 里已写好的 [vars]
  const committedSubPublic = (committed.match(/SUB_PUBLIC\s*=\s*"([^"]*)"/) || [])[1] || "";
  const subPublic = String(env.SUB_PUBLIC || "").trim() || committedSubPublic.trim();
  const vars = subPublic ? { SUB_PUBLIC: subPublic } : {};
  if (!subPublic) {
    console.warn("未检测到 SUB_PUBLIC 持久化配置（仓库变量 vars.SUB_PUBLIC 或 wrangler.toml [vars]）：只设在 Pages 仪表盘的明文变量可能被本次部署清掉，设 SUB_PUBLIC=0 前请同时把它放进仓库变量");
  }
  await fs.writeFile(wranglerPath, renderWrangler({ project, kvId: kv.id, d1Id: d1.id, d1Name: DEFAULTS.d1Name, compatibilityDate: readCommitted(committed, "compatibility_date") || undefined, vars }));
  if (env.GITHUB_ENV) {
    await fs.appendFile(env.GITHUB_ENV, `CLOUDFLARE_NAMESPACE_ID=${kv.id}\nPAGES_PROJECT=${project}\n`);
  }
  console.log(`KV ${kv.created ? "已新建" : "已就绪"}；D1 ${d1.skipped ? "未启用（回传改用 KV）" : d1.created ? "已新建" : "已就绪"}；Pages 项目 ${pages.created ? "已新建" : "已就绪"}`);
  return { kv, d1, pages, project, vars, salt };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  bootstrap().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
