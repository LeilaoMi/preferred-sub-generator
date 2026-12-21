# 参考手册

日常使用看仓库首页的 [README](../README.md)。本文汇总接口参数、KV 键、候选源格式和脚本参数，内容以代码为准（`src/`、`functions/`、`scripts/`、`.github/workflows/`）。

- [接口](#接口)
- [鉴权模型](#鉴权模型)
- [KV 键](#kv-键)
- [候选源格式](#候选源格式)
- [脚本](#脚本)
- [脚本内部参数](#脚本内部参数)

## 接口

所有接口由 `functions/` 下的 Pages Functions 提供，实现位于 `src/api/`。

### `GET /sub`

订阅主接口。鉴权见 [鉴权模型](#鉴权模型)。

| 参数 | 说明 |
|---|---|
| `type` | 输出格式：`vless`（明文链接列表，默认）、`v2rayng` / `base64`、`clash` / `mihomo`、`stash`、`singbox` / `sing-box`、`singbox-outbounds`、`surge`、`loon`、`shadowrocket`。缺省时按 UA 识别（Stash、Clash/Mihomo、sing-box、Surge、Loon、Shadowrocket、v2rayNG），识别不出用 `vless` |
| `isp` | `ct` / `cu` / `cm` 只用该运营商的国内实测排序；`all` 强制三网综合。缺省时依次看子域名、`SUB_DEFAULT_ISP` |
| `n` | 节点数，最多 50 |
| `ip6=1` | 在末尾追加 IPv6 独立池（未实测，不占 `n` 名额）；开落地白名单时只追加能证明落地的节点；请求带显式 `colo` 筛选时只追加机房命中筛选的 v6 节点（无机房信息的不追加） |
| `colo` | 只保留指定落地机房，逗号分隔（最多 10 个），`auto` 表示请求者当前接入点；`/sub` 无匹配返回 503 `COLO_NO_MATCH`（不再回退全量），`/best` 则回退并在 `filter.fallback` 标明；edgetunnel 探测豁免此显式失败 |
| `rank=off` | 关闭按实测排序，按候选池原顺序输出（仍受最多 50 个上限）；仍受落地白名单约束（只输出已证明落地的节点，无证明节点返回 503；手动置顶例外见下方落地白名单口径）；白名单关闭时仍剔除输出端口已被实测判死的节点，未实测节点照常按池顺序输出；判死判定与默认排名同一路线口径（探测默认运营商不因关排序丢失，显式 `isp=` 仍覆盖） |
| `mode=sample` | 从候选池加权随机抽样（有实测的权重更高）；开落地白名单时只从已证明落地的节点抽样（未被实测的手动置顶保留抽样资格，见下方落地白名单口径）；其他 `mode` 值返回 400 |
| `wrap` | `v2rayng` / `base64` 输出按固定宽度换行 |
| `t` | 只读 token（也可用 `Authorization: Bearer`） |
| `uuid` `sni` `host` `path` `port` `net` `security` | 节点参数。带 `uuid` 时使用 URL 里的参数；`net` 为传输方式（只支持 `ws`） |

响应头带 `Subscription-Userinfo`（象征值，避免客户端显示空白）和 `Profile-Update-Interval: 6`。

**edgetunnel 探测旁路**：请求同时满足 `host=example.com`、`uuid=00000000-0000-4000-8000-000000000000`、UA 含 `edgetunnel` 时，免 token 返回 base64 占位订阅（最多 30 个节点），按「子域名 → Pages `SUB_DEFAULT_ISP` → China Probe 写入 KV 的默认运营商」决定排序用的运营商，在边缘缓存 5 分钟；生成失败时退回国内快照（同样过落地白名单与默认运营商口径）；快照过滤后为空时返回 503 `NO_AVAILABLE_NODES` 且不缓存，不再返回可缓存 5 分钟的 200 空正文。

错误码：`NO_AVAILABLE_NODES`（503，无可用节点：落地白名单下全判死、全部节点在输出端口被实测判死或快照为空；判死端口不通过任何回退名单输出）、`COLO_NO_MATCH`（503，`/sub` 的 `colo` 零命中）、`UNSUPPORTED_MODE`（400）、`UNSUPPORTED_TRANSPORT`（400，非 ws 节点）、`UNSUPPORTED_SUBSCRIPTION_TYPE`（400）。

**落地白名单口径（`SUB_LANDING`）**：开启时是输出约束——默认排名只输出能证明落地在白名单内的实测 ok 节点，`mode=sample` 只从已证明节点抽样，`/sub?rank=off` 同样只输出已证明节点，`ip6=1` 追加只收带机房信息且证明在白名单内的 v6 节点（当前 v6 池没有机房信息，开白名单时不追加）；约束下无可用节点返回 503，不退回全量。例外：未被实测的手动置顶在默认排名、`mode=sample`、`rank=off`（含 sample 与 rank=off 同开）下都保留；已被实测证明落点在白名单外、或在该输出端口被判死的置顶剔除。`/sub?rank=off` 只关排序、不豁免白名单，白名单关闭时同样剔除输出端口判死节点（不要求实测 ok）；`/best` 不应用落地白名单（只按实测排序与 `colo` 参数过滤，`rank=off` 拉全池供本机实测）。

### `GET /best`

返回候选池 JSON，鉴权同 `/sub`。

| 参数 | 说明 |
|---|---|
| `n` | 默认 20，最多 50；`rank=off` 时最多 300 |
| `rank=off` | 不按实测重排、拉全量池（`probe-ips.js --pool` 用它全量实测）；不应用落地白名单，与 `/sub?rank=off` 口径区分 |
| `version` | 读取历史版本：短 id（如 `20260603T000000Z`）、完整键名 `BEST_IPS_<短id>` 或 `last`（最近一次快照）；其余值返回 400 `INVALID_VERSION`，且必须是真实日历日期时间（2/31、非闰年 2/29 等不存在日期拒绝，闰年 2/29 可用）；对应快照缺失或内容损坏时降级为空列表。只有 `/best` 接受 `version`，`/sub` 无此参数 |
| `colo` | 同 `/sub`，带上时返回 `filter` 说明命中情况 |

返回 `nodes`、`total`、`version`、`measured`（带实测的节点数），以及可能的 `droppedUnreachable`、`filter`。节点实测字段中，来自国内快照兜底（非本轮实测）的延迟带 `userRttStale: true`，订阅节点名显示「快照」而非「实测」。

### `GET /versions`

鉴权同 `/sub`。返回最近的 `BEST_IPS_*` 版本索引，`n` 默认 30、最多 100。默认保留 30 个版本。新返回形状：`{versions: [{key, version, ...}], total}`——每项 `key` 为完整键名（如 `BEST_IPS_20260603T000000Z`），`version` 为短 id，可直接拼 `/best?version=<version>`；写入端存的完整键名字符串与旧对象条目（保留其 `updatedAt`/`total` 等已有字段）统一归一为此形状，非法条目丢弃。

### `GET /status`

公开。主要字段：

| 字段 | 说明 |
|---|---|
| `updatedAt` `ageSeconds` `status` | 最近一次 Update 的时间与语义状态：`ok` / `stale`（超 12 小时）/ `unhealthy`（超 24 小时）/ `fallback` / `error` / `missing`（`STATUS` 缺失或不可解析，同时 `missing: true`、`stale: true`；空池 `available=0` 报 `error`，不论时间戳新鲜与否） |
| `available` `newAvailable` `checked` `sourceCount` | 候选池规模、本轮新扫描可用数、初筛通过数、源数量 |
| `fallbackActive` `lastError` | 本轮过审节点少于 20 时保留上次结果（未过审手动条目不计入这 20 个；回退轮不刷新 `updatedAt`、不新建版本键、也不覆写旧版本快照键（失败轮旧快照不进写入清单）、不追加趋势，`STATUS.verifiedAvailable` 为过审数；旧成功时间戳不可解析时 `updatedAt` 留空并报 `missing`，无有效旧版本索引时不造新版本键、版本索引为空） |
| `speedtestLocation` `averageLatency` `averageSpeed` | 美国初筛视角的数据，仅供参考，不参与排序 |
| `cnProbe` | 最近一轮国内实测：时间、测试数、结果数、通过数、是否被限流、三网已验证节点数；`ageSeconds` / `stale` / `unhealthy`（12 / 24 小时口径）、`failed` / `failureReason`（整轮限流 / 全部创建失败 / 零结果 / 无可测目标，包括空池 `targets=0` 与创建/等待成功但零条有效结果；这类轮次不推进游标、不刷 `lastRunAt`） |
| `cnHosts` | 域名体检：每个域名在 CT / CU / CM 下的 `ok` / `unstable` / `blocked` / `unknown`；匿名访问时域名打码；`ageSeconds` / `expired` / `unhealthy`、`dataStale` / `lastAttemptAt` / `lastError`（全失败轮旧健康只标过期，`checkedAt` 不刷新，快照缺某个运营商列表按 0 个算并告警）；打码只作用于本响应，公开仓库 `config/instance.json` 的节点域名与 `wrangler.toml` 的 KV/D1 id 仍可见（id 不是凭据） |
| `sources` | 数据源健康计数 `total` / `ok` / `failed`（HTTP 200 但解析出 0 个候选算失败）；只给计数，不回显源名或地址 |

### `GET /cn-verified`

社区实测池，默认 404。Actions 或 Pages 设 `PUBLIC_CN_VERIFIED=1` 后开放，返回 `updatedAt` 及每网发布时间戳 `allAt` / `CTAt` / `CUAt` / `CMAt`（对应名单无有效时间戳或已过期被剔除时为 `null`）与 `all` / `CT` / `CU` / `CM` 四份名单，每项只含 `address`、`port`、`rtt`、`colo`、`successRate`。发布前先按各网时间戳剔除过期名单（超 7 天或时间戳缺失/无效即剔除，源快照只有合法 `updatedAt` 的旧格式仍按其回退口径）；导入方（update 的 community 导入器）原样保留每网时间戳、保留名单里沿用的旧条目不续命，过期名单导入时同样剔除，过期名单不得借新一轮发布复活。带 CORS 与 10 分钟缓存，可供他人填入 `COMMUNITY_POOL_URL`。

### `GET /health`、`GET /health/full`

`/health` 公开，只返回 `{ ok }`。健康要求候选池非空且 `STATUS` 新鲜（12 小时内）：池为空、`STATUS` 缺失 / 损坏或过期都返回 503。`/health/full` 需管理 token，额外返回 `bestIpsCount`、`configOk`、`configWarnings`（服务端 `VLESS_*` 模板的校验结果），以及 `statusUpdatedAt`、`statusAgeSeconds`、`statusStale`。漏跑盲区靠 `/status` 的 `missing` / `stale` 与本接口的 503 发现（本 PR 不新增外部推送通道）。

### 管理接口

| 接口 | 鉴权 | 说明 |
|---|---|---|
| `GET /api/read-token` | 管理 token | 匿名只返回 `{ configured }`；带管理 token 时返回只读 token（开启轮换时为当期派生值） |
| `GET /api/template` | 管理 token | 只读展示 Pages 的 `VLESS_*` 节点配置及风险提示（如 SNI 为 `workers.dev`） |
| `POST /api/template` | 管理 token | 已停用，返回 410。节点配置请改 Pages 环境变量 |
| `GET /api/admin-setup` | 公开 | 返回是否需要设置、网页设置是否开启 |
| `POST /api/admin-setup` | 设置码 | JSON `{ setupCode, token }`；token 12–128 位，KV 只存 SHA-256；已设置或已配 `SUB_TOKEN` 时拒绝；15 分钟窗口内错满 5 次锁定 15 分钟（429，锁至窗口内最早一行时间+15 分钟）、锁满自动过期；计数必须绑 `SPEED_DB`（D1）：`setup_failures` 单语句条件插入原子门控（跨 isolate 硬保证），成功顺序是 claim（独占门控）→ 条件已发行标记落库（独立永久行，单语句条件插入：本次 claim 行仍在且在 D1 语句执行瞬间仍在 TTL 内（服务端时钟判定，不用客户端冻结时刻）、场上无任何已发行标记、窗口内失败 <5 才落标记，这是发 token 的线性化点；条件插入回执已确认即继续、无需回读，抛错时按本请求 claim 派生的精确标记值回读认领（只认己值，他人标记不认领并按已发行/在途分流，无标记才重试，读不懂先撤可能已落的标记行再回 503）；标记确认前绝不写 KV token）→ 写 token（同值重试，终极失败不撤标记+释放 claim 回 503（报错证明不了 KV 没落字，撤标记会丢跨实例发行凭据；失败行此时从未被删、计数天然不丢，真没落字时标记同样留守，只能经显式人工恢复后重发））→ 写成功后删 claim 行并条件清理失败行（清理再失败只告警，标记与 token 已成立、留待 prune）：两个正确请求并发至多一个 claim 落库、至多一个标记落地，在途的另一个正确请求回 409、已发行后回 403，不依赖最终一致的 KV 有没有读到新 token；已发行标记不会随年龄或单次 KV miss 自动删除（KV 跨位置传播没有硬上限，单次读不到 token 不能证明未落字）：发行中断或写 token 结果不明时标记留守，后续正确请求一律回 403 不重发，只有部署者显式人工恢复后才可重新发行；标记门控被拒（锁在 claim 与标记之间成立）回 429，锁回读出错保守回 429；如需重置网页设置，须同时删掉该已发行标记行（或直接改用 `SUB_TOKEN` 环境变量）；未绑 D1 时回 503 拒绝、不回退 KV 计数，见 cloudflare-setup.md |
| `POST /api/ip-feedback` | 管理 token | 回传逐 IP 实测 `{ results: [{ address, port, rtt, colo, region, speed, ok }] }`，单次最多 200 条 |
| `GET /api/ip-feedback` | 管理 token | 按 IP+端口聚合的评分（成绩键 `IP\|port`；无端口的旧记录键为裸 IP，只在没有精确端口成绩时兜底），`days` 默认 14、最多 90 |
| `POST /api/speedtest-feedback` | 公开 / 管理 token | 浏览器测速结果 `{ speedMbps, colo, ipCountry }`。绑定 D1 时公开写入（匿名限流 3 次/分钟，表最多 5000 行，满员时批量删最旧 500 行；90 天清理只在手动 prune 时执行）；未绑定 D1 时只接受管理 token，匿名请求返回 202 且不落库。访客 IP 只存加盐哈希，盐只认部署级环境变量里 trim 后至少 16 位的值（优先 `IP_HASH_SALT`，未设/空白/过短时回退同样至少 16 位的 `SUB_TOKEN`，空白/过短盐不覆盖有效 `SUB_TOKEN`），不读 KV 预置盐、也不自行铸盐；两处都不达标时回 503、不落库 |
| `GET /api/speedtest-feedback` | 管理 token | 测速汇总与按天趋势，`days` 默认 14、最多 90，`limit` 默认 100、最多 1000 |

已发行标记的人工恢复：`setup_failures` 中 `at < -4000000000000` 的行不会随年龄或单次 KV miss 自动删除（编码 `at = -(4000000000000 + claimAtMs)`，内嵌那次 claim 的 epoch 毫秒）。发行中断或写 token 结果不明时标记留守、后续正确请求回 403，只能由部署者按 cloudflare-setup.md 第 3 节的显式步骤（先查 KV 的 `ADMIN_TOKEN_SHA256` 是否有值，再按精确 at 值删一行）恢复，或直接改用 `SUB_TOKEN` 环境变量。

`/api/template`、`POST /api/admin-setup`、`POST /api/ip-feedback`、`POST /api/speedtest-feedback` 带基础限流（每 IP 每分钟 10 次，超出封禁 5 分钟），限流计数在单个 isolate 内存里、跨 isolate 不共享。匿名测速回测另有 3 次/分钟严限流；公开模式下匿名 `/sub`、`/best`、`/versions` 读另有 60 次/分钟限流，`/sub` 响应可边缘缓存 600 秒（带 token 时不缓存）。缓存键白名单：`/sub` 含 `n/type/net/mode/colo/rank/isp/ip6/wrap/version` 与模板参数 `uuid/sni/host/path/port/security`（不同模板不共键）；`/best`、`/versions` 不含模板参数（垃圾 `uuid` 不另开键），`/versions` 按解析后的 `n` 值共键（非法/超上限的 `n` 与其默认值同键）；白名单外的参数不进键。

## 鉴权模型

| 角色 | 来源 | 用途 |
|---|---|---|
| 只读 token | Pages `SUB_READ_TOKEN`（轮换期 `SUB_READ_TOKEN_NEXT`） | `/sub`、`/best`、`/versions`；`/status` 显示完整域名 |
| 管理 token | Pages `SUB_TOKEN`（轮换期 `SUB_TOKEN_NEXT`），或 `/setup.html` 写入 KV 的哈希 | 管理接口；同时也被只读接口接受 |

- `SUB_PUBLIC` 未设置时为公开模式：没有有效 token 的请求也放行，但**不能使用服务端节点模板**（KV `TEMPLATE` 或 `VLESS_*`），只能用 URL 里自带的节点参数。
- `SUB_PUBLIC=0`（或 `false` / `no` / `off`）时，只读接口必须带有效 token。例外：edgetunnel 探测请求（占位参数 + UA 含 `edgetunnel`）仍可匿名拿到候选 IP，返回内容只含占位模板，不含服务端节点模板。
- 只读 token 可用 `?t=` 或 `Authorization: Bearer`；管理 token 默认只接受 `Authorization: Bearer`，`ALLOW_QUERY_TOKEN=1` 时额外接受 `?token=`。
- `SUB_TOKEN_ROTATE_DAYS=N` 时，有效只读凭证为以 `SUB_READ_TOKEN` 为密钥、对消息 `read-token-v1:${period}` 计算的 HMAC-SHA256（十六进制小写），其中 `period = floor(Date.now() / (N × 86400000))`；当期与上一期均有效，静态 `SUB_READ_TOKEN` 只作为密钥，不再直接作为凭证；`SUB_READ_TOKEN_NEXT` 在此模式下既不参与派生也不被接受（管理 token `SUB_TOKEN` / `SUB_TOKEN_NEXT` 仍有效）。
- `SUB_ALLOWED_IPS` 限制 token 鉴权的来源 IP。

## KV 键

绑定名 `SUB_KV`。D1（绑定名 `SPEED_DB`）可选，用于测速反馈和逐 IP 实测；未绑定时回退 KV（各保留最近 500 条）。

| 键 | 写入方 | 内容 |
|---|---|---|
| `BEST_IPS` | Update | 候选池（初筛通过，按地址聚合，最多 300，含手动置顶） |
| `BEST_IPS_V6` | Update | IPv6 独立池（未实测，最多 100） |
| `CN_PENDING_IPS` | Update | 待国内验证的反代 IP（上限 `CN_PENDING_MAX`） |
| `BEST_IPS_<时间>` `BEST_IPS_LAST` `BEST_IPS_LATEST_VERSION` `BEST_IPS_VERSION_INDEX` `BEST_IPS_EXPIRED_VERSIONS` | Update | 版本快照与索引 |
| `BEST_IPS_TREND` `STATUS` `SOURCE_HEALTH` `LAST_RUN_*` `ALERT_STATE` | Update | 刷新趋势（只记真实刷新，回退轮不追加）、状态（含 `verifiedAvailable`；`STATUS.dropped` 含当轮候选过滤计数，如 `nonPublic` 非公网字面量丢弃数）、各源健康、运行成败（`LAST_RUN_OK` 在回退保留旧池时为 `false`）、告警状态 |
| `CN_PROBE_FEEDBACK` | China Probe / Host Check | 国内三网实测与手机实测记录（保留最近 3 天，最多 10000 条，按时间倒序留最新） |
| `CN_PROBE_STATE` | China Probe | 最近一轮概况、游标、`defaultIsp`、`landing`、`publicVerified`、`failed` / `failureReason`（失败轮游标与 `lastRunAt` 不推进） |
| `CN_VERIFIED` | China Probe / Host Check | 国内已验证快照（`all` / `CT` / `CU` / `CM`） |
| `CN_COMMUNITY` | China Probe | 从 `COMMUNITY_POOL_URL` 拉取的社区池 |
| `CN_HOST_HEALTH` `CN_HOST_ALERT_STATE` | Host Check | 域名体检历史（每域名每运营商最近 12 次；全失败轮标 `stale` 并记 `lastAttemptAt` / `lastError`，`checkedAt` 不刷新）与告警状态 |
| `IP_FEEDBACK` | `/api/ip-feedback` | 未绑定 D1 时的逐 IP 实测 |
| `SPEED_FEEDBACK` | `/api/speedtest-feedback` | 未绑定 D1 时的浏览器测速 |
| `ADMIN_TOKEN_SHA256` | `/api/admin-setup` | 网页设置的管理 token 哈希 |
| `TEMPLATE` | 手动写入（无写入接口） | 可选的服务端节点模板（`vless://` 链接或含 `uuid` 等字段的 JSON），优先于 `VLESS_*`，只对带 token 的请求生效；只能在 Cloudflare KV 编辑器或 `wrangler kv key put` 手动写入，没有 API 写入入口（写接口已下线，`POST /api/template` 返回 410） |

## 候选源格式

### `sources/edge/manual.txt`

每行一个 `IP`、`IP:端口`、`域名:端口` 或 IPv4 CIDR，`#` 开头为注释。手动条目即使美国初筛不通过也保留在池里，订阅时排在国内实测节点之后。`npm run validate:sources` 会校验格式。

> Update 工作流会在运行时用仓库主人自己的 `<owner>/cf-termux-pick` 仓库的 `best-ips.txt` 替换本文件中的 IP 行（不提交），拉不到时沿用本文件。按该文件最后变更时间算（秒级精度）：超过 14 天（1209600 秒）未更新（恰好满 1209600 秒仍同步）、时间取不到、或时间戳在未来（本轮时钟异常）时一律跳过同步、沿用本文件（日志打 warning）——无法确认新鲜度时不让可能陈旧的快照覆盖 `manual.txt`。

### `sources/edge/remote.json`

数组，每项一个远程或本地源：

| 字段 | 说明 |
|---|---|
| `name` | 源名称；以 `cmliu` 或 `relay-` 开头的视为反代源 |
| `url` | 远程地址（与 `dir` / `file` 二选一） |
| `dir` / `file` | 仓库内的本地目录 / 文件；目录会读取全部 `.txt` / `.csv` / `.gz`；单个坏文件只跳过并记进该源健康，目录不存在或没有可读文件时该源记 `ok:false` |
| `type` | `text`、`csv`、`scrape`（从任意文本中提取 IP）；缺省时按扩展名判断 |
| `cidrSamples` | 每个 CIDR 抽样的 IP 数 |
| `minSpeed` | CSV 源的速度下限 |
| `cfOnly` | 只保留落在 Cloudflare 官方 IPv4 段内的 IP |
| `repo` | 只在这个仓库（`owner/name`）启用，Fork 自动跳过；用于作者自建的私有接口 |
| `relay` / `relayOnly` | 反代源；`relayOnly` 会剔除混入的 Cloudflare 官方段 IP |
| `country` | 只保留注释中带该国家代码的行（如 `#US`）；`US` 同时认 `USA`、`UNITED STATES`、`美国` |
| `ports` | 只保留这些端口（未写端口的按 443） |

处理规则：

- 普通源（非反代）在 GitHub Actions 上做美国初筛：用 `VLESS_HOST` / `VLESS_SNI`（缺省 `speed.cloudflare.com`）作 SNI 请求 `/cdn-cgi/trace`，要求 2xx 且带 `cf-ray`，每个 IP 测全部 TLS 端口，通过的按地址聚合进 `BEST_IPS`。
- `cmliu*` 反代源在美国大多连不上，跳过初筛直接进 `CN_PENDING_IPS`。
- `relay-*` 源在美国测 443 的 trace（SNI 优先用 `VLESS_SNI`，没配用 `VLESS_HOST`），存活且落地在 `SUB_LANDING` 内的按「西海岸优先、再按延迟」排在 `CN_PENDING_IPS` 前面。
- `scrape` 源丢弃的 IPv6 行数记进该源健康的 `droppedIpv6`（只计数，不影响收录）；`1.1.1.1:443` 这类 IPv4:port 不计入。
- 候选地址为非公网 IP 字面量时在入门过滤丢弃，并计入汇总 `dropped.nonPublic`（同时写入当轮 `STATUS.dropped`）：覆盖私网、保留、组播、文档段，以及 `2001::/23` 特殊段（含 Teredo / ORCHID / ORCHIDv2 / 基准测试子段）、6to4 `2002::/16`、`3fff::/20` 后文档段。带点尾的 IPv6 文本形式（含 `::ffff:<ipv4>` mapped 与 NAT64 写法）在解析阶段规范化为内嵌 IPv4 或标准 IPv6 形式后同样过滤、同样计数；主机名不受此规则影响（不做 DNS 解析后校验）。
- 本地 relay 源按日期命名的快照只保留最近若干份（见脚本内部参数 `RELAY_SNAPSHOT_KEEP`，默认 3），无日期文件全保留，被裁掉的文件名记进源健康的 `droppedFiles`。
- 只有国内实测通过的待验证 IP 才会进入订阅。

## 脚本

| 脚本 | 运行位置 | 作用 |
|---|---|---|
| `scripts/cf-bootstrap.js` | Actions | 查找或创建 KV（`preferred-sub-generator-kv`）、D1（`speed-feedback`）、Pages 项目，改写 `wrangler.toml` 并导出 `CLOUDFLARE_NAMESPACE_ID`、`PAGES_PROJECT` |
| `scripts/update-kv.js` | Update | 汇总候选源、美国初筛、带宽抽测（前 30 个）、写 KV、告警 |
| `scripts/china-probe.js` | China Probe | 国内三网实测、合并手机实测与社区池、更新快照 |
| `scripts/china-host-check.js` | Host Check | 域名体检（每域名三网各 2 个探针）、IP × 域名组合测、告警 |
| `scripts/probe-ips.js` | 本机 / Termux | 本机实测候选 IP 并回传 `/api/ip-feedback` |
| `scripts/termux-probe.sh` | Termux | `probe-ips.js` 的手机封装，见 [termux.md](termux.md) |
| `scripts/preflight.js` | 本地 / CI | 部署前检查 |
| `scripts/validate-sources.js` | 本地 / CI | 校验 `manual.txt` |

### `probe-ips.js` 参数

```text
--site <url>        站点地址（默认 env SITE_URL）
--token <token>     管理 token（默认 env SUB_TOKEN；无 token 时配合 --no-submit）
--n <count>         探测节点数，默认 50
--pool              拉整个候选池（最多 300）逐个实测
--samples <n>       每个 IP 的握手采样次数，默认 3，成功过半才算可用
--speed <MB>        下载测速大小，默认 2；0 只测延迟
--sni <host>        探测 SNI（默认取 /api/template 的域名，取不到用 speed.cloudflare.com）
--colo <list>       只探测指定机房，auto 为当前接入点
--concurrency <n>   并发，默认 8
--timeout <ms>      单项超时，默认 5000
--json <file>       另存结果
--force             跳过「出口是否在国内」检查
--no-submit         只打印不回传
```

## 脚本内部参数

以下变量由脚本读取，但工作流没有传入，需要时得自行在工作流的 `env:` 中添加：

| 变量 | 默认 | 作用 |
|---|---|---|
| `CHECK_TIMEOUT_MS` | `2500` | 美国初筛单次超时 |
| `CHECK_CONCURRENCY` | `64` | 美国初筛并发 |
| `FETCH_TIMEOUT_MS` | `20000` | 脚本内网络请求的全局超时 |
| `SOURCE_MAX_BYTES` | 5 MB | 单个远程源最大读取量 |
| `REQUIRE_CF_RAY` | `1` | 初筛要求返回 `cf-ray` |
| `ALLOW_TCP_ONLY` | `0` | 允许只 TCP 可达的结果 |
| `VERSION_RETENTION` | `30` | 保留的版本快照数 |
| `RELAY_SNAPSHOT_KEEP` | `3` | 本地 relay 源只读最近 N 份日期快照（无日期文件全保留）；单个源也可配 `keepSnapshots` |
| `KV_TITLE` | `preferred-sub-generator-kv` | 自动创建 / 查找的 KV 命名空间名称 |
| `SUB_PREFERRED_PORTS` | 空 | 初筛测试的端口列表（Pages 端同名变量控制订阅端口顺序） |
