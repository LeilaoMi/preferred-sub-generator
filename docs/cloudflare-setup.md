# Cloudflare 配置说明

正常情况下不需要手动配置 Cloudflare：Fork 后填好 `CLOUDFLARE_API_TOKEN` 和 `CLOUDFLARE_ACCOUNT_ID`，工作流里的 `scripts/cf-bootstrap.js` 会自动准备所有资源（见 [README 快速开始](../README.md#快速开始)）。

本文用于：确认 API 令牌权限、理解自动创建了什么、在 Pages 上设置环境变量、手动部署和排错。本文不含任何真实密钥或资源 ID。

## 1. API 令牌权限

在 Cloudflare「我的个人资料 → API 令牌」创建自定义令牌，资源范围选你的账户：

| 权限 | 是否必需 | 用途 |
|---|---|---|
| 账户 → Cloudflare Pages → 编辑 | 必需 | 创建 Pages 项目、部署 |
| 账户 → Workers KV 存储 → 编辑 | 必需 | 创建 / 读写 KV |
| 账户 → D1 → 编辑 | 可选 | 创建 D1；没有时测速反馈和逐 IP 实测改存 KV |

令牌填到 GitHub 仓库的 Secret `CLOUDFLARE_API_TOKEN`（旧名 `CLOUDFLARE_API_TOKEN_2` 也兼容，工作流会统一注入为环境变量 `CLOUDFLARE_API_TOKEN`；本地手动执行 `node scripts/...` 时只读这个环境变量名，旧名需自行映射）。

## 2. 自动创建的资源

每个工作流开始时都会运行 `cf-bootstrap.js`：

| 资源 | 名称 | 行为 |
|---|---|---|
| KV 命名空间 | `preferred-sub-generator-kv` | 按名称查找，没有就创建。已设 Secret `CLOUDFLARE_NAMESPACE_ID` 时直接用它 |
| D1 数据库 | `speed-feedback` | 按名称查找，没有就创建；失败只告警，不影响运行 |
| Pages 项目 | `preferred-sub-generator`（Actions 变量 `PAGES_PROJECT` 可改） | 仅 Deploy 工作流会创建，生产分支 `main` |

脚本会在运行时重写 `wrangler.toml`，写入当前账户的 KV / D1 ID（绑定名分别为 `SUB_KV`、`SPEED_DB`）。仓库里提交的 `wrangler.toml` 是上游实例的配置，Fork 无需修改；ID 不是密钥，公开没有风险。

## 3. Pages 环境变量

在 Cloudflare 控制台：**Workers 和 Pages → 你的 Pages 项目 → 设置 → 变量和机密**。可用变量见 [README · Cloudflare Pages 环境变量](../README.md#cloudflare-pages-环境变量)，最常用的是：

| 变量 | 说明 |
|---|---|
| `SUB_TOKEN` | 管理 token |
| `SUB_READ_TOKEN` | 只读 token |
| `SUB_PUBLIC` | 设 `0` 关闭匿名订阅；以仓库变量 `vars.SUB_PUBLIC` 为持久来源，部署时 bootstrap 写进运行时配置的 `[vars]` 并随部署生效，Pages 仪表盘变量仅作同值镜像 |
| `SETUP_CODE` | 开启 `/setup.html` 网页设置管理 token（至少 8 位，16 位以上随机串为部署清单必勾项；15 分钟窗口内错满 5 次锁定，锁至窗口内最早一行失败时间 +15 分钟）。计数必须绑 D1（`SPEED_DB`）：`setup_failures` 单语句条件插入门控（错误落行与正确码发 token 前的占位同语句原子判定，跨 isolate 硬保证；成功顺序是 claim（独占门控）→ 条件已发行标记落库（独立永久行，单语句条件插入：本次 claim 行仍在且在 D1 语句执行瞬间仍在 TTL 内（服务端时钟判定，不用客户端冻结时刻）、场上无任何已发行标记、窗口内失败 <5 才落标记，这是发 token 的线性化点；条件插入回执已确认即继续、无需回读，抛错时按本请求 claim 派生的精确标记值回读认领（只认己值，他人标记不认领并按已发行/在途分流，无标记才重试，读不懂先撤可能已落的标记行再回 503）；标记确认前绝不写 KV token）→ 写 token（同值重试，终极失败不撤标记+释放 claim 回 503（报错证明不了 KV 没落字，撤标记会丢跨实例发行凭据；失败行此时从未被删、计数天然不丢，真没落字时标记同样留守，只能经显式人工恢复后重发））→ 写成功后删 claim 行并条件清理失败行（清理再失败只告警，标记与 token 已成立、留待 prune）：两个正确请求并发至多一个 claim 落库、至多一个标记落地，在途的另一个正确请求回 409、已发行后回 403，不依赖最终一致的 KV 有没有读到新 token；已发行标记不会随年龄或单次 KV miss 自动删除（KV 跨位置传播没有硬上限，单次读不到 token 不能证明未落字）：发行中断或写 token 结果不明时标记留守，后续正确请求一律回 403 不重发，只有部署者显式人工恢复后才可重新发行；标记门控被拒（锁在 claim 与标记之间成立）回 429，锁回读出错保守回 429；如需重置网页设置，须同时删掉该已发行标记行（或直接改用 `SUB_TOKEN` 环境变量））；未绑 D1 时网页设置回 503 拒绝，不回退 KV 计数（KV 最终一致、无全局原子锁） |
| `IP_HASH_SALT` | 测速/回传中访客 IP 哈希的盐；候选值先 trim，只有 trim 后至少 16 位才可用——`IP_HASH_SALT` 空白/过短视为未配置、回退到同样要求 trim 后至少 16 位的 `SUB_TOKEN`，绝不覆盖有效的 `SUB_TOKEN`。只认这两个部署级环境变量，两处都不达标时拒绝本次反馈回 503、不落库；不读 KV 预置盐、不自铸盐（KV 最终一致证明不了各 PoP 同盐）。部署 bootstrap 只认它本次运行环境里的盐，盐仅写在仓库已提交的 `wrangler.toml` 里不计入、也不会随生成文件部署，请配到 Pages 环境变量（机密）。老部署若此前靠 bootstrap 预置的 KV 盐运行，升级前请先填本变量并重新部署（换盐后历史访客哈希不可比，属预期） |

注意：

- 改完变量需要重新部署才生效（push 到 `main` 跑 CI、CI 成功后自动部署，或在 Actions 手动运行 **Deploy to Cloudflare Pages**）。
- 部署使用仓库里的 `wrangler.toml`，它是 Pages 项目配置的唯一来源，绑定（KV、D1）以文件为准。文件里没有 `[vars]`，控制台中的明文变量可能在部署时被清除，加密变量不受影响，因此建议所有变量都以「机密 / Secret」类型添加。例外是 `SUB_PUBLIC`：部署工作流把它从仓库变量 `vars.SUB_PUBLIC` 传给 bootstrap，渲染进运行时 `wrangler.toml` 的 `[vars]`，所以关闭匿名订阅时以仓库变量为准（Pages 仪表盘变量如设置须与仓库变量同值，且只设仪表盘明文变量会被部署清除）。
- 如果发现部署后管理 token 失效，可以改用 `/setup.html` 把管理 token 的哈希存进 KV，KV 不受重新部署影响。

### 网页设置发行中断的显式人工恢复

自动路径不会删已发行标记：标记行不随年龄失效，单次 KV miss（stale miss）也不能证明 token 未落字。若某次设置中断或回 503 后页面提示已发行，按下面步骤由部署者显式处理：

1. 先在 Pages 绑定的 KV 命名空间里查管理 token 的键 `ADMIN_TOKEN_SHA256` 是否有值。有值说明已经落字，不要删标记重发——当时提交的明文就是管理 token；明文丢失改走 `SUB_TOKEN` 环境变量重置。
2. 确认没有值、且要放弃那次发行后，在 D1 控制台执行 `SELECT at FROM setup_failures WHERE at < -4000000000000` 定位已发行标记行（正常至多一行）。编码为 `at = -(4000000000000 + claimAtMs)`，解码 `claimAtMs = -at - 4000000000000` 即那次 attempt 的 epoch 毫秒。注意区分其他行：claim 行的 at 在 `(-4000000000000, 0)`，失败尝试行为正数，不要误删。
3. 按精确值删这一行：`DELETE FROM setup_failures WHERE at = <该行 at 值>`（不要无条件批量删该值域）。
4. 重新打开 `/setup.html` 用 `SETUP_CODE` 设置新的管理 token，或改配 `SUB_TOKEN` 环境变量后重新部署。

## 4. D1（可选）

D1 用于保存浏览器测速反馈（`speed_feedback` 表）和逐 IP 实测回传（`ip_feedback` 表），支持 `/admin.html` 的按天趋势。未绑定时自动回退 KV（各保留最近 500 条），并且匿名的浏览器测速不会落库。绑定 D1 时测速表最多 5000 行：插入以 `MAX(id)-MIN(id)+1` 估计单语句原子封顶（MAX/MIN 拆为两个标量子查询；本地 SQLite EXPLAIN 实测走主键端点查找、单聚合写法则扫覆盖索引，真实 D1 rows_read 未测、禁调生产不宣称个位数读行），满员才批量修剪最旧 500 行（清理/写入失败则本次不落库并回 503）；保留窗口与可读窗口对齐（加载只读最近 90 天）。匿名回测限流 3 次/分钟（单 isolate 内存计数，硬限流请另加 Zone/WAF 规则）。

自动创建失败时，先确认 Actions 使用的令牌带有「账户 → D1 → 编辑」权限；补上权限后重新运行 **Deploy to Cloudflare Pages**，`cf-bootstrap.js` 会找到或创建数据库，并在 `wrangler.toml` 中写入 `SPEED_DB` 绑定。

也可以手动创建：

```bash
npx wrangler d1 create speed-feedback
```

然后在 Pages 项目 **设置 → 绑定 → 添加 → D1 数据库**，变量名填 `SPEED_DB`。表结构会在首次写入时自动创建，无需手动建表。

## 5. 手动部署

需要 Node.js 和 Wrangler 4：

```bash
npm test
npm run preflight
CLOUDFLARE_API_TOKEN=你的令牌 CLOUDFLARE_ACCOUNT_ID=你的账户ID \
  npx wrangler pages deploy public --project-name=preferred-sub-generator --branch=main
```

手动部署前请确认 `wrangler.toml` 里的 KV / D1 ID 属于你自己的账户（可参考 `wrangler.example.toml`）。

## 6. 上线验证

```bash
curl https://你的域名/status
curl https://你的域名/health
curl -H "Authorization: Bearer 你的SUB_TOKEN" https://你的域名/health/full
curl https://你的域名/api/read-token          # 匿名只返回 { "configured": ... }
curl -H "User-Agent: edgetunnel" \
  "https://你的域名/sub?host=example.com&uuid=00000000-0000-4000-8000-000000000000"
```

最后一条模拟 edgetunnel 的拉取，应返回 base64 文本。各接口说明见 [reference.md](reference.md)。
