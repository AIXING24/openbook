# 云端 CPU 开销隔离对照 v0.3.6

日期：2026-11-26。目标是缩小全流程16.32ms峰值的来源范围，不是免费预算或生产修复验收。只用独立测试资源与固定合成数据，不访问原账本、邮箱认证记录或行情密钥。

## 假设与反馈信号

此前全流程官方CPU峰值16.32ms，超过10ms门槛；917客户端调用与最终923官方归集不闭合。原报告保留。本轮以官方`workersInvocationsAdaptive.max.cpuTime`（微秒）为峰值信号，每条件固定独立`scriptName`，而不是把客户端墙钟或SQL执行时间当CPU。

1. D1 SDK桥接和多次调用：若为主要来源，db1/db4应比无DB条件出现更多CPU开销，四读更易出现峰值。
2. 指标/响应包装：若为主要来源，meter4应比db4更易出现峰值；该条件包含现有all/first适配、WeakMap计数、console日志和响应header，不能把差异全归给日志。
3. JSON/校验：若业务计算为主要来源，json4或gate应在没有DB时也出现相近峰值。
4. 载荷/写入：若数据体积或写入桥接是主要来源，large4或write4应比db4更高。32KB四读和两条固定UPDATE仅是代表性操作，不代表真实JOIN/CAS/assembly。

## 固定实验

八个独立`gaintrace-cpu-probe-*` Worker，共用一个全新`gaintrace-cpu-probes-db` D1，只有`diag_probe`（两个固定JSON行）和`diag_probe_counter`（一个计数行）。各Worker使用相同入口与模块图、相同D1绑定、observability配置、固定HTTP输入和响应；只有固定PROBE_MODE不同。一小时secret鉴权，0Cron；测试结束独立检查删除本轮Worker/D1/secret、原Worker存在且Cron仍0。

| 条件 | 每次操作 | 区分的问题 |
|---|---|---|
| control | 鉴权、固定请求解析、基础响应，无DB | 入口基础包装 |
| json4 | 四次约1KB JSON解析，无DB | 解析开销 |
| db1 | 一次约1KB固定SELECT+解析 | 一次SDK桥接 |
| db4 | 四次约1KB固定SELECT+解析 | 调用次数 |
| meter4 | db4+既有计数包装、数值日志/header | 整体统计包装 |
| large4 | 四次约32KB固定SELECT+解析 | 返回载荷 |
| write4 | db4+一个batch含两条固定UPDATE | 简单写桥接 |
| gate | 单标的prepared门禁，无DB | 纯业务检查，不含Intl转换 |

每条件24请求，总192：前12轮正序、后12轮逆序，每调用间隔约一秒。仅驱动有此请求上限，服务端还要求合法序号1—200和secret；序号不是全局防重放计数器，不宣称服务端严格限制累计192次。请求均经TLS验证，DoH只临时定向测试hostname，不代表正常手机DNS验收。官方CPU最多四次有限归集，初始与最终报告分别保存，计数不闭合保留为不确定，不把不同Worker首用当已证明冷启动。

## 本机验证与复现

`node --test backend/tests/market-upload-cpu-probes.test.mjs backend/tests/market-upload-cpu-summary.test.mjs`：五项纯检查通过，覆盖各条件操作数、原样prepared门禁、鉴权、红灯/计数缺口及汇总拒绝混合script身份。`node --test tests/market-upload-cpu-probes-workerd.test.mjs`在backend目录运行：八条件一个原生测试通过，真实内存D1的读/两写计数、无生产表、鉴权/非法JSON/流式1024字节/序号边界和禁止外网均检查。

原生首次暴露诊断工具两个问题，已修正后重跑：Workers入口不能导出字符串常量，改为只有default导出的薄入口；非法JSON应400而非500。没有改生产算法。

云脚本：在backend目录运行`NODE_EXTRA_CA_CERTS=/etc/ssl/cert.pem node scripts/cloud-cpu-probes.mjs all`，须现有官方授权及新资源名称不存在；01命名空间已消费后拒绝重跑覆盖。`node scripts/summarize-cpu-probes.mjs`离线重算脱敏结论。授权token仅进程内存/ignored私有临时配置，curl secret通过stdin，不记录API正文、CLI原始输出或请求headers。

## 解释边界

- 同条件独立scriptName可以归属操作条件，不能把峰值精确拆成“DB占X毫秒、解析占Y毫秒”。不同Worker/isolate、首用顺序和平台噪声仍混杂。
- 单请求桶的峰值中位数只描述这些桶，不是把多个官方P50/P99拼成整体分位数；计数相等也不是逐调用ID证明。
- 全部探针低于10ms也不能宣布旧全流程峰值已修复；全部成功也不证明真实持仓50标的、补算、日终调度或免费余量。
- 原行情/日计算/storage/生产schema不变，main/前端不动，本轮不提交/推送。

## 云端结果

01首轮八个Worker和D1部署完成，但在客户端准备阶段中断，没有生成checks文件，固定探针循环未开始，因此没有192请求的CPU证据。11:27:46.820 UTC独立确认八Worker、D1和secret均已清理，原Worker仍存在/Cron0。原部署、初始化D1元数据和清理文件保留，不把此失败当CPU峰值。

随后只读排查：官方workers/subdomain接口HTTP200、success=true、子域格式正确；对已删除的control测试hostname查询Cloudflare DoH，HTTP200但DNS Status=2（SERVFAIL）、没有IPv4。这是连接层证据，不是CPU读数；不能据此百分之百追溯首轮瞬时错误。02重试新增每个测试域最多三次有界解析等待与脱敏状态记录、固定失败phase记录，仍最多192客户端请求，使用新报告前缀，不覆盖01；运行中未改变Worker探针代码。

02最终通过有限等待恢复：json4在第二次、db1在第三次Cloudflare DoH查询恢复，其余第一次成功。独立只读对照曾观察到json4在Cloudflare DNS为SERVFAIL、Google DNS为成功，因此脚本事后补官方Google解析备用；**本次192探针实际使用的仍是运行时已加载的Cloudflare-only重试版**，没有运行第三批，也没有改变运行中的探针代码。备用解析与03前缀为未执行的工具准备，不是本次网络/CPU证据。

已消费02云批次命令为`node scripts/cloud-cpu-probes.mjs all --retry-02`，不能覆盖重跑；离线可用`node scripts/summarize-cpu-probes.mjs --retry-02`（在backend目录）。

### CPU实测

客户端窗口11:35:58.842—11:40:11.756 UTC，192/192 HTTP200且固定响应/模式/序号符合预期，墙钟252.914秒含人为间隔和网络，不是CPU或Cron完成时效。官方第一次/第二次归集172，第三次补齐192，每条件24个单请求桶、0运行时错误，初始与最终报告分别保留。计数闭合不自动证明所有独立invocation ID、同一isolate或冷启动。

| 条件 | 单请求桶CPU中位数ms | CPU峰值ms | 超10ms桶/已观测调用 |
|---|---:|---:|---:|
| control | 0.8325 | 3.669 | 0/24 |
| json4 | 1.121 | 2.097 | 0/24 |
| db1 | 2.455 | 6.386 | 0/24 |
| db4 | 3.282 | 8.291 | 0/24 |
| meter4 | 4.699 | 8.676 | 0/24 |
| large4 | 5.915 | **10.588** | **1/24** |
| write4 | 5.104 | 8.802 | 0/24 |
| gate | 1.4745 | 3.988 | 0/24 |

large4唯一超标桶11:37:30 UTC。按该script和秒级时间窗，只匹配客户端sequence70（round8，零基；11:37:29.913—11:37:30.309），即该条件第九次驱动请求，而非本轮首次调用。这只是时间候选关联，不是请求ID追踪，仍不能排除平台新建/轮转isolate。

审计确认固定payload两行、counter增加48、生产gt_*表0；审计额外读8行/写0，只记录实际SDK元数据，不根据操作数臆测全部D1账单。11:42:50.390 UTC独立清理确认八Worker/D1/secret移除、原Worker存在/Cron0。临时session/config均删除，没有后台服务或第三轮云任务。

### 能定位什么

**本轮在“大载荷D1读取+JSON处理”条件实际复现10ms红灯，并把优先排查方向缩到数据库绑定桥接、返回体积及解析处理的组合。** 从无DB、一次DB、四次DB的桶中位数看，重复D1调用是明显开销来源；32KB四读比1KB四读更高，并出现唯一超标桶。包装和简单写入也增加了观测开销，不是零成本。

本轮没有证据支持把日期校验或日志单独当作根因，也不能宣布它们永远不超标。gate是不含Intl的prepared单标的门禁；meter4包含多个包装步骤；large4没有32KB纯解析对照，不能分辨其差异有多少来自D1序列化/桥接、多少来自JSON解析。不同isolate和有限样本又不能直接相减得到精确CPU份额。

**尚未完整解释旧全流程16.32ms。** 32KB固定JSON不是实际assembly返回大小，当前1/24峰值也不是确定性复现。下一步先在本机按原装载各阶段记录实际D1调用数和返回字节，选出真实高开销组合，再做必要的有界云对照；不盲目叠缓存、删安全校验、改生产或升级套餐。免费门槛继续未验收。

证据：`backend/market-upload-cpu-probes-02-{preflight,deployment,checks,cpu-initial,cpu,audit,cleanup,summary}-v0.3.6.json`及八份DNS状态文件；01的三份失败部署/预检/清理证据保留。最终22项定向纯检查加1项覆盖八条件的原生测试通过，非全后端回归。
