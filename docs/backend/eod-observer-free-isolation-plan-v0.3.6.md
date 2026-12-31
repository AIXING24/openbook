# 日终观察器正式数据源与 Workers Free 隔离验收方案

基线为 `758cefe`，本机三路采集及配套回归 20 项通过。这里记录正式绑定的只读核对和后续隔离云端验收方案，当前没有部署、建资源、发信或启动调度。

## 现有环境只读核对

现有 Cloudflare 会话可读账户资源元数据。Worker 列表和 D1 元数据均返回 HTTP 200，列出 2 个既有验证 Worker 和 1 个 D1。以两个候选配置名检查，正式日终 Worker 与独立观察器均未出现在列表中。两个验证 Worker 的调度查询均为 HTTP 200，计划触发数量均为 0。未查询任何 D1 数据行。

通过同一会话对一个既有验证 Worker 做限定近五分钟、最多一条记录的临时日志查询，返回 HTTP 403。资源可见不能证明运行日志可读。正式候选的日志可见性和专用只读令牌还未验收；隔离演练开始前应先用该令牌读到临时 Worker 的已知投递样本。Free 账户上限是 5 个 Cron，D1 Free 上限是 10 个数据库。执行前复核套餐和实际使用余量。 [Workers Free 限额](https://developers.cloudflare.com/workers/platform/limits/) · [D1 Free 限额与计量](https://developers.cloudflare.com/d1/platform/pricing/)

后续用专用只读令牌核验了上一轮 12 月 30 日的单条隔离投递，查询返回 HTTP 200。新隔离 Worker 的绑定和实测仍待验收。 [单条日志脱敏报告](observer-cron-log-access-v0.3.6.md)

## 正式数据源绑定

观察器通过内部 Service Binding `OBSERVER_EVIDENCE` 向采集 Worker 读取 `/cron`、`/market`、`/ledger`，继续使用独立的读凭证。隔离模拟回执通过 `OBSERVER_RECEIPTS` 绑定，隔离配置不需要外部发件端点。采集 Worker 通过下表中的私有绑定取证。采集 Worker 保持无公开域名、无公共路由及无预览。 [Cloudflare Service Bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/service-bindings/)

| 绑定 | 正式来源和最小权限 | 当前缺口 |
| --- | --- | --- |
| `WINDOW_SOURCE` | 私有 GET，读取核准的美股交易日历、观察窗口、目标日、汇率参考日、所需标的范围和旧快照探测日期。账户与日期范围由服务配置固定。 | 仓库已有交易日历和日终检查点模型。仍需实现面向观察器的窗口端点并绑定审核过的日历与目标账户。 |
| `CRON_SOURCE` | 配置预检读取目标 Worker 的 Cron 列表，用目标 Worker 范围的 `Individual Workers Metadata Read-Only`。运行时由投递采集端使用指定账户的 `Workers Observability Read` 查询实际计划调用日志，只取投递时间、调用标识和结果。 | 需验证专用令牌能读新产生的隔离 Cron 事件。日志查询使用账户级 API，服务端固定 Worker、数据集、事件类型及时间范围。过滤条件约束查询，令牌本身的资源权限以 Cloudflare 实际授予范围为准。 |
| `MARKET_SOURCE` | 私有 GET，只读日终流程已核实的每个目标日行情和参考汇率的确认状态及确认时间。校验纽约交易日、所需标的和 ECB 参考日期。观察器不持有行情源密钥。 | 候选存储有行情 `ready` 和汇率 `asOfDate`，没有每项可信确认时间的持久记录。需让日终流程附带确认时间，并由内部端点投影。读取时间不能充当数据首次确认时间。 |
| `LEDGER_SOURCE` | 私有 GET，固定账户与日期范围，只读检查点、独立发布审计和历史读取结果。返回待补状态、可读性和计数。账本服务内部使用固定参数化读取，不给观察器或采集 Worker 正式 D1 绑定、任意 SQL、交易写入或用户会话。 | 当前发布审计只在试点夹具中，正式历史服务仍待接入。需要正式发布审计同时记录插入和更新，并用历史读取路径核对可读性。单张快照行数无法证明只发布过一次。 |

Cron 控制面读到调度表达式只证明配置存在。运行态只以实际投递证据计算漏投和恢复。对数分钟内的日志保留摄取余量，按平台调用标识去重。查询遇到 403、429、超时、结果未完成、分页截断或错窗口时视为证据不可用，保留已有告警，不把未取到的日志判成零投递。当前采集候选单窗口最多处理 240 条投递证据。超过该长度的正式窗口需要保存最近一次有效恢复时刻及续接游标。 [调度读取权限](https://developers.cloudflare.com/api/workers/scripts/schedules/methods/get/) · [运行日志读取权限](https://developers.cloudflare.com/api/observability/telemetry/methods/query/) · [日志摄取与分页](https://developers.cloudflare.com/workers/observability/query-builder/)

## 隔离范围和顺序

1. 在本机为隔离候选固定提交号、临时资源名、独立 D1、SQLite Durable Object、只读采集凭证和模拟回执。所有 Service Binding 明确指向同一轮的临时服务。清单审核正式 Worker、Pages、D1、Kinde 和真实邮箱均未被引用。观察器和业务调度默认关闭。
2. 获准执行云端隔离后，先核对账号仍为 Workers Free 和剩余配额，再准备临时 Worker、隔离 D1、持久告警队列、可记录事件 ID 的模拟收信端。只用合成交易日历、标的、行情与汇率及新旧快照。模拟收信端成功记账后才回事件 ID，全程不配置 Resend 或实际邮箱。
3. 第一段在没有 Cron 的隔离配置下，逐路手动验证认证、证据字段、新鲜度和只读性。第二段只在临时观察器和临时投递发生器各打开一个短期调度，使用真实 Cloudflare 投递验证 Cron 来源。临时 Cron 生效及移除各预留最多 15 分钟传播时间；从首条确认投递开始计业务时钟。故障按执行阶段注入，避免与预设秒数严格比对。实际 Cron 延迟用平台时间，30／60／150 分钟的补齐边界用可控合成时钟另验。 [Cron 传播](https://developers.cloudflare.com/workers/configuration/cron-triggers/)
4. 结束后关闭临时业务和观察开关、移除临时 Cron，确认晚到触发无写入。按本轮清单移除临时 Worker、命名空间、隔离 D1 和专用凭证。复查无遗留调度、地址、Worker、队列、数据库或专用令牌，收集脱敏证据。只处理本轮创建的资源。

## 验收矩阵

| 场景 | 通过标准 |
| --- | --- |
| 只读边界 | 缺凭证或错凭证拒绝，POST 拒绝，异常来源或跨窗口数据不被合并。采集路径的 D1 写入为 0，响应仅含状态、时间和计数。 |
| 投递停摆与恢复 | 用真实隔离 Cron 建立正常基线，让临时投递停摆而观察仍运行。漏投达 3 分钟并有完整日志证据后，下一轮有效采样产生一条告警。投递恢复且可查时，下一轮有效采样产生一条关联恢复通知。记录从实际投递到日志可查、告警和恢复各用了多久。 |
| 行情汇率未齐 | 注入缺价、交易日不符和错误汇率参考日。到达上游等待阈值只报一次，全部数据齐备后通知恢复。未齐和补齐前旧快照内容、原发布次数均一致。 |
| 多日补齐延误 | 以合成时间覆盖单日 5／15 标的和最多 3 个积压交易日，核对 30／60／150 分钟边界。部分补齐不能提前缩短原期限。迟到后只报一次，全部目标日可读后只恢复一次；每个目标日新快照发布恰好 1 次。 |
| 错窗口、过期与权限错误 | 分别模拟跨窗口、超过证据时限、日志查询 403／429 和不完整分页。既有事件不被误清，恢复为同窗新鲜完整证据后再计算。 |
| 回执丢失及重启 | 在模拟收信端保存后丢弃回执，从同一 SQLite Durable Object 续发同 ID 和原内容，接收端只计一次。需证明运行实例已重启或重建且队列未更换。恢复通知晚于对应开告警。 |

## 计量和输出

- 逐次记录观察器、采集 Worker、持久队列和隔离投递端的调用结果。能看到 CPU 的组件分别报样本数、中位数、P95、峰值、超过 10 ms 的次数和平台 CPU 终止数，注明毫秒取整与缺失样本。Free 的 Worker 与 Cron CPU 标线为 10 ms。将超线记录与实际终止分开，任何非预期终止或关键证据缺样均需说明，不能记为通过。 [Workers Free 限额](https://developers.cloudflare.com/workers/platform/limits/) · [调用日志字段](https://developers.cloudflare.com/workers/observability/logs/workers-logs/)
- 按组件分别记录 D1 `rows_read`、`rows_written`、隔离观察队列的 SQLite 行读写及模拟回执条数。分开记录事件注入或快照写入产生的消耗，避免混入只读采集成本。预检用账户余量和预计调用量做上界，运行中对照 D1 Free 的 500 万读行和 10 万写行每日额度。 [D1 Free 计量](https://developers.cloudflare.com/d1/platform/pricing/) · [Durable Objects 限额](https://developers.cloudflare.com/durable-objects/platform/limits/)
- 报告逐阶段给出实际告警和恢复时延、旧快照抽查通过次数、逐日新快照发布计数、唯一回执计数、权限核验和清理复查。只留脱敏标识、计数和时间。平台数据与模拟时钟的结果分别标记。

## 本轮绑定预检结果

- 只读控制面查询见到 2 个既有验证 Worker、1 个 D1、0 个 Durable Object 命名空间，两验证 Worker 的 Cron 均为 0。未查 D1 内容。没有本轮新增云资源。
- 本机 Workerd 通过私有绑定连接观察器、采集 Worker 和模拟收信端，三路请求和回执均有独立鉴权，任何公网出站请求都会让测试失败。合成演练得到 3 条告警和 3 条对应恢复通知，未重复；旧合成快照内容一致，新快照发布一次。
- 云端预检尚未通过。隔离三路的服务目标还未准备好，运行期没有用于实际 Cloudflare 日志查询的专用只读凭证。此前的单条查询没有保存令牌。待隔离目标和日志读取凭证齐备后，再核对实际云端绑定、Cron、CPU、D1 和清理结果。本轮未部署、未触发云端调度、未发邮件。
