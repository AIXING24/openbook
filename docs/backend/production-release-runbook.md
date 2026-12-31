# 个人美股首版发布与紧急停机

这份流程随正式后端候选使用。当前发布草案指向仅支持合成账本的接口，本机预检会拦截。已验收的混合账本同步可以保留，但个人美股日终 Worker 仅能调度符合条件的美股账本。A 股混合账本的日终自动发布仍待补齐对应行情和估值。

## 发布顺序

1. **定版并核对配置。** 在私有发布配置中填入正式 HTTPS 入口、前端来源、Kinde 应用及精确回调、发布提交、账户和 D1 绑定。当前模拟入口仍需替换成正式读写入口，再核对跨来源会话及权限。账本 API 和日终 Worker 必须指向同一账户及 D1。Massive 密钥和登录白名单通过平台 Secret 绑定。核对纽约交易日历、ECB 参考日、标的映射和第一天检查点。正式切换前用合成备份演练导入与恢复。
2. **部署时保持停用。** 从日终配置样例起步，保留 `US_EOD_ENABLED=0`、`triggers.crons=[]`、`workers_dev=false`、`preview_urls=false`，日终 Worker 无公开路由。部署后核对版本、数据库绑定、实际触发器和历史读接口。
3. **先接告警并演练停机。** 观察任务应独立于日终 Cron，凭只读权限查看平台计划投递记录、目标检查点、发布审计和旧快照读结果。先在合成环境验证告警能到达指定接收端，以及停机后写入确实停止。通知渠道尚未配置，接收人需在正式启动前确认。
4. **最后启用日终。** 正式入口和告警均验收后，另行确认真实账本备份、对账和授权。从最后已确认快照的下一交易日开始，核对第一轮投递、当前快照可读和逐日唯一发布。历史回填日期单独审核。

## 正式账本 API 本机候选

正式 API 入口为 [production-ledger-worker.mjs](../../backend/production-ledger-worker.mjs)。[Pages 配置草案](../../backend/wrangler.ledger-production.example.json) 默认使用 `AUTH_MODE=disabled`。授权启用前核对正式 D1、HTTPS API 主机、Kinde 应用与邮箱许可名单。如获准启用正式入口，使用 `AUTH_MODE=kinde-production` 并通过 Secret 提供 `AUTH_ALLOWED_EMAILS`，不要将其写入仓库。

- `AUTH_FRONTEND_ORIGIN` 填正式前端来源，`AUTH_RETURN_URL` 填该来源下的完整 `/openbook/` 地址。Kinde 应用登记 `AUTH_API_ORIGIN` 加 `/auth/kinde/callback`。账本请求仅接受该前端来源及有效应用会话，账本归属由会话决定。
- 从 `backend` 目录运行 `node scripts/build-production-ledger-pages.mjs` 可生成本机 Pages API 包；运行 `node scripts/build-local-frontend-sync.mjs <输出 HTML> <API HTTPS 来源>` 可建立分开来源的本机前端验收页。两个命令只生成本机文件。
- 候选已用模拟 Kinde、临时 D1 和真实客户端会话及同步模块验证跨域预检、登录回到 `/openbook/`、导入、回执丢失重试、历史查询及账户隔离。相关定向回归 29 项通过；后端全量 619 项、前端全量 35 项通过。发布预检仍要求核对正式入口、应用及回调、D1 和账本归属。

## 告警初值

| 触发条件 | 动作 |
| --- | --- |
| 旧快照读失败、同日重复发布 | 立即告警。保留现场，检查是否需要停写。 |
| 交易日的观察窗口开始后 3 分钟没有 Cron 投递，或连续 3 次运行失败 | 告警并检查平台运行结果和当前检查点。Cron 停用时不报漏投。 |
| 行情查询窗口开始后 15 分钟，行情或汇率仍未确认就绪 | 标记上游等待并告警，保留旧快照。15 分钟是本机草案的预警初值。 |
| 上游就绪且调度恢复后仍未补齐 | 5 标的单日 30 分钟，15 标的单日 60 分钟，至多 15 标的积压 2–3 个交易日 150 分钟。达到时限时仍无法从历史接口读到新快照则告警。记录首次失败到恢复的总耗时。 |

观察窗口以交易日历与美东 20:15 行情开放时点为准。告警观察的数据至少包括版本、目标交易日、最后一次计划投递、上游就绪时间、调度恢复投递时间、近几次结果和逐日发布计数。`publicationCounts` 来自独立发布审计；单次表行数无法证明历史上只发布过一次。

## 紧急停机与切回本地

1. **止写。** 关 `US_EOD_ENABLED` 并撤下 Cron，确认控制面显示 `0` 和空列表。检查已开始的调用结束以及租约释放或到期。以确认停用为起点，至少观察 3 分钟，覆盖样例中的 2 分钟租约和一次原计划投递间隔。
2. **核验静止。** 在排空后读取两次最后投递检查点和发布计数，确认一致，确认在途为 0，旧快照仍可读。两次观察之间留出一个原计划投递间隔。如仍有新进展或发布，保持停机并检查旧部署或其他触发器。
3. **保留恢复材料。** 保留 D1 当前状态、最后确认日期和待同步队列。仅日终故障时保留账本的读取能力。需要切回本地时先暂停同步写入，再导出含已同步交易和待同步编辑的回滚备份，核对交易 ID 后用本地导入恢复。服务不可读或两边有冲突时，保留队列与备份，核对后再切换。
4. **恢复。** 故障排除后先在停用配置下复验版本、绑定、旧快照读取和告警，再从保存的检查点续跑。临时排查不覆盖已确认历史。

## 本机工具

从项目根目录运行以下命令。预检读取发布草案和日终样例，当前预期退出码为 1。`observe` 和 `verify-stop` 只读取本机 JSON，不会连接或修改 Cloudflare、Kinde 或数据库。

```sh
node backend/ops/production-release.mjs preflight backend/ops/production-release.example.json backend/wrangler.us-eod.example.json
node backend/ops/production-release.mjs observe /path/to/observer-sample.json
node backend/ops/production-release.mjs verify-stop /path/to/stop-sample.json
node --test backend/tests/production-release.test.mjs
```

本机独立观察器演练使用 `node --test backend/tests/local-eod-observer.test.mjs`。测试启动单独的观察进程、仅监听 `127.0.0.1` 的样本和回执端及临时 D1。模拟漏投后，期望收到一条告警；首次回执失败后用同一事件 ID 重试。投递恢复后应收到同一事件的恢复通知。随后关闭调度，让在途调用结束，再模拟三个延迟到达的触发，分别核对未增加业务写入、未向行情源发请求、旧快照内容一致。

本机观察器启动时需传入 SQLite 状态文件路径：`node backend/ops/local-eod-observer.mjs <样本地址> <回执地址> <间隔毫秒> <状态文件>`。打开或关闭告警与写入待发表在同一个事务中；只有收到对应事件 ID 的有效回执才移出待发表。重启时沿用同一状态文件，收信端按事件 ID 去重。不要为正常重启清空状态文件。正式接收渠道、采集器和观察进程部署仍待配置。

本机合成验收在已推送的 `7b23944` 基线上通过 13 项发布、停机与日终回归。漏投 3 分钟时收到告警，首次回执返回 503，接收端按原事件 ID 只记一条。恢复投递后收到同一事件的恢复通知。关闭开关与调度并排空在途调用后，三个迟到触发均返回 `disabled`，没有新增业务写入或行情源请求，旧快照内容一致。

重启回归 `node --test backend/tests/observer-outbox-restart.test.mjs` 直接断开回执连接，在确认告警仍在待发表后强制终止观察进程。新进程从同一文件原样续发，收信端保留一个开告警。有效回执落账后第二次重启，持续中的同一故障不再重发；恢复投递时发出原事件的恢复通知。

## 正式告警接入配置草案

配置模板为 [eod-observer.production.example.json](../../backend/ops/eod-observer.production.example.json)。默认停用。先用 `node backend/ops/eod-observer-service.mjs check backend/ops/eod-observer.production.example.json` 检查配置。模板缺少真实端点和状态路径，因此当前预检退出码为 1。预检只检查配置结构。

| 配置项 | 接入时需要提供 |
| --- | --- |
| `collection.deliveryLogUrl` | 独立读取平台计划投递记录和交易日历，返回 `expectedRunning`、`windowOpenAt`、`lastTickAt`、`cronResumedAt` 和 `consecutiveFailures`。 |
| `collection.marketReadinessUrl` | 读取行情和汇率就绪证据。两项均确认后提供 `inputsReadyAt`，未确认时返回空值。 |
| `collection.ledgerHealthUrl` | 只读查询检查点、待补交易日和发布审计，经历史读取入口核对新旧快照。返回 `symbols`、`backlogDays`、`previousReadable`、`newSnapshotReadable` 和 `publicationCounts`。 |
| `delivery.receiptUrl` | 已确认接收人的 HTTPS Webhook。收信端按 `Idempotency-Key` 持久去重，成功接收后返回 `{"id":"对应事件 ID"}`。恢复通知有自己的事件 ID，并关联原故障的 `incident`。 |
| `schedule` | 独立于业务 Cron 运行的常驻进程，每 60 秒采集。将 SQLite 队列放在重启后仍可访问的绝对路径，同一份队列只运行一个观察实例。 |

三个采集端点只接收 GET，共用独立的只读凭证。仅授权查看指定环境的投递、就绪、快照读取结果和发布计数，响应中避免传输持仓明细。每次合并要求三个结果有相同 `windowId`，并带各自的 `observedAt`（Unix 毫秒，最长允许滞后 120 秒）。故障期遇到过期或跨窗口数据时，记录采集失败并保留已有告警状态。发送凭证通过另一个环境变量注入，只用于接收端 POST。

本机运行 `node --test backend/tests/eod-observer-service.test.mjs`。本机命令的演练模式仅接受显式的回环 HTTP 地址。独立子进程在合成 Cron 停摆时寄出一条告警，接收端首次回错 ID 后原样重试，同一 ID 只计一次。过期或跨窗口证据都没有误发恢复通知。投递恢复后收到一条关联原故障的恢复通知，持续采样没有重复送达，合成账本只读校验一致。正式采集端点、接收人和 Webhook、凭证及独立运行环境仍待绑定和核验。

基于干净的 `3c24a84` 加本次改动，告警预检、三路采集与送达、观察器停机、丢失回执后重启续发、发布预检和日终共 16 项定向回归通过。验收使用本机回环、合成输入及临时数据库。

### Workers Free 观察器候选

[Worker 配置草案](../../backend/wrangler.eod-observer.example.json) 使用独立 Worker 和 SQLite Durable Object。草案的观察器开关为 `0`，Cron 为空，公开域名和预览均关闭。启用前单独确认观察器调度和发送渠道。业务日终的开关、绑定和 Cron 不参与观察器的触发。

- 观察器端点由 `OBSERVER_CRON_URL`、`OBSERVER_MARKET_URL`、`OBSERVER_LEDGER_URL`、`OBSERVER_RECEIPT_URL` 提供。两个凭证分别用于三路只读 GET 和告警 POST。只接受 HTTPS，并拒绝跟随重定向。
- SQLite 在同一事务写入活跃事件和待发通知。每次触发最多尝试八条待发通知，收到匹配回执后才删除。保留同一 Durable Object 绑定和对象名即可在运行时重启后续发未确认事件。观察器仅写自己的队列，无业务 D1 绑定。
- 本机 Workerd 测试使用合成数据和可持久化的临时目录。首次回执失败后重启，观察器以原 ID 和原内容续发，接收端只记一次。收到有效回执后再次重启，旧告警不重发。跨窗口证据和重定向未关闭告警，有效恢复证据到达后只收到一条关联通知。测试未测量 Cloudflare Free 的实际 CPU。
- 告警与发布定向回归 11 项通过。隔离副本全量运行 609 项，604 项通过。日终恢复的三项设置断言在未修改的 `9b9ad55` 上同样失败；Kinde 前端联动需要 Git 历史，补用完整工作副本后通过。

原生 Cloudflare Email Sending 仍需接入发件域名，Free 只向已验证的地址发送。没有自有域名时，Resend 的共享测试地址可以发往自己的注册邮箱，幂等键有效期为 24 小时。个人 Google 账户的 Apps Script MailApp 可作为长期备选。 [Cloudflare 邮件限制](https://developers.cloudflare.com/email-service/platform/limits/) · [Resend 测试收件范围](https://resend.com/docs/guides/neon-integration) · [Resend 幂等键时限](https://resend.com/changelog/idempotency-keys) · [Google MailApp](https://developers.google.com/apps-script/reference/mail/)

Resend Free 已用本机 CLI 验证实际进箱和重试去重。观察器的 Resend 适配仅用模拟 API 回执验证。选用该渠道时设置 `OBSERVER_DELIVERY=resend`，提供 `OBSERVER_RESEND_FROM` 和单一 `OBSERVER_RESEND_TO`，以及独立的发件密钥 `RESEND_API_KEY`。收到 Resend 邮件 ID 表示 API 已接收，实际到达收件服务器应查送达记录。默认配置继续停用。

SQLite 在首次出站前保存发送内容和时间。重启以原事件 ID 和原请求内容续发。发件账户应保持相同，已有待确认事件时先核对再切换渠道。首次尝试满 23 小时 59 分钟后，队列停止自动重发该事件及其关联通知，保留在 `resend_attempts.needs_review` 核对清单，其他事件继续处理。核对时以 Resend 送达记录为准。 [合成送达脱敏报告](resend-free-synthetic-delivery-v0.3.6.md)

在干净的 `4c68f4e` 基线上加入本次适配后，告警、重启、发布预检、停机和日终共 19 项定向回归通过。模拟接收后缺失回执和缺少邮件 ID，重启续发沿用原 ID 和请求内容，开告警与恢复各接收一次。超期事件及其恢复保存在队列中供核对，无关告警仍可处理。本次适配验收未再次发邮件。

### 三路只读采集的本机联动

[采集 Worker](../../backend/ops/eod-evidence-worker.mjs) 为观察器提供三个鉴权 GET 端点，无写入路径，也不返回持仓和快照内容。共用的 `WINDOW_SOURCE` 给出交易日历确定的观察窗口、待核对交易日、所需标的、汇率参考日与旧快照日期。其余三个绑定按同一窗口 ID 取证，使用来源时间判断新鲜度。

| 观察器读取 | 内部来源及判断 |
| --- | --- |
| `/cron` | `CRON_SOURCE` 返回窗口内的投递时间与结果。按时间重建最后一次投递、三分钟以上断档后的恢复时刻和连续失败数。 |
| `/market` | `MARKET_SOURCE` 返回已核验的日线与汇率证据。每个待核对交易日的所需标的及对应汇率参考日齐全后，取最后一项核验时间。 |
| `/ledger` | `LEDGER_SOURCE` 返回检查点、历史读取探测结果和逐日发布审计计数。剩余积压用当前状态计算，补齐期限仍按窗口选定的待核对天数计算。 |

本机用合成投递、行情和汇率证据，以及以只读连接读取的临时 SQLite 验收。依次触发漏投、行情或汇率未齐、补齐逾期三条告警，投递恢复、数据齐备和新快照可读后，各收到一条带原故障编号的恢复通知。过期或跨窗口证据保持原告警状态。旧合成快照的内容一致，新快照仅发布一次。发送只走本机模拟 Resend 回执。

运行 `node --test backend/tests/eod-evidence-worker.test.mjs` 可复验。在干净的 `53f865d` 基线上加入本机采集改动后，20 项采集、告警、重启、发布和日终定向回归全部通过。正式接入仍需绑定交易窗口、Cloudflare 投递记录、行情汇率证据和受限账本健康接口。投递记录来源需提供完整的当前观察窗口序列，候选单次最多接受 240 条。未核验正式数据源权限及 Free 云端 CPU。

正式绑定、最小权限、控制面只读核对及隔离验收步骤见 [Workers Free 隔离验收方案](eod-observer-free-isolation-plan-v0.3.6.md)。

所有时间戳均为毫秒。样本字段及临界时间用例见 [本机回归](../../backend/tests/production-release.test.mjs)。 [日终入口](personal-us-eod.md) · [迁移与回滚方案](migration-plan.md)

### 正式只读数据源本机候选

观察器通过 `OBSERVER_EVIDENCE` 访问采集 Worker，采集 Worker 的四个内部绑定统一指向正式来源 Worker。三份 [观察器配置](../../backend/wrangler.eod-observer.example.json)、[采集配置](../../backend/wrangler.eod-evidence.example.json) 和 [数据源配置](../../backend/wrangler.eod-sources.example.json) 均关闭公开入口、预览和 Cron。观察器与采集 Worker 不绑定账本 D1。只有数据源 Worker 持有账本 D1 绑定，其请求路径以固定参数执行查询，没有写入或任意 SQL 端点。

- `EOD_OBSERVER_SCOPE` 是经审核的 JSON，包含 `account`、`startDate`、`endDate`、`previousDate`。日期范围含显式闭市行，最多 14 个日历日、3 个交易日，`endDate` 必须是交易日。观察窗口从该日美东 20:15 开始。窗口 ID 与账本版本和持仓证据绑定，跨窗口请求失败。当前候选使用审核过的固定窗口，连续运行需要安排窗口轮转。新窗口不得跳过日终检查点仍指向的待补日。需要轮转时，先保留待补日期在范围内，或等当日补齐后再移出。旧窗口 ID 无法读取新窗口，三路混合证据不用于更新告警。
- Cron 证据限定 Cloudflare 账号、目标 Worker、计划调用类型和窗口。数据源保存独立的 `EOD_LOG_READ_TOKEN`，仅需所选账户的 Workers Observability Read；只读查询留一分钟摄取余量。证据不完整、超出 240 条或窗口超过四小时均返回不可用。生产方案如需跨越此边界，须先落实续接和恢复时间持久化。业务 Worker 必须开启投递日志。
- 行情只有在摘要与日线核对通过、终价写入且一致后才记录确认时间。ECB 汇率在参考日及完整性核验后记录确认时间。采集检查所需持仓、终价和参考日。旧记录缺核验时间时视为未就绪。
- 账本检查复用常规历史页读取逻辑。待补状态取自日终检查点，重复发布由 [独立审计迁移](../../backend/schema-us-eod-observation.sql) 统计。同日再次写入已确认快照也会增加计数。审计在首次受观察发布前安装，已有确认快照缺审计时返回不可用。审计安装前已存在的快照后来被重写，或被删除后又重新插入，仍保持发布基线未知。安装和重复安装均不重写已有历史。
- `GAINTRACE_OBSERVER_READ_TOKEN` 仅用于观察器到采集 Worker，`GAINTRACE_EVIDENCE_SOURCE_TOKEN` 仅用于采集 Worker 到数据源。保留独立的日志凭证和发送凭证。先用合成数据验证三路来源，再单独核对正式账户、D1、窗口配置及实际日志访问。

本机正式来源回归经合成 Worker、D1 和实际日终入口，覆盖漏投、日志 403、行情摘要与日线冲突、汇率参考日、新旧快照可读、相同内容重复发布和跨账户访问拒绝。后端全量 614 项通过，三个 Worker 配置的 Wrangler 本机打包均通过。后续的窗口轮转、审计迁移及相关定向回归 19 项通过，覆盖跨周末的纽约时差切换、不得跳过待补检查点、拒绝混用窗口证据、迁移重复执行和失败事务回滚。正式配置、权限、调度及邮件发送仍需另行验收。
