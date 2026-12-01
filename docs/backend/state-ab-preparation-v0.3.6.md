# 状态投影云对照准备 v0.3.6

## 重试进展（2026-12-01）

本次正规审批已恢复：归档 `d7ca6c0` 自行推送成功，并以 `git ls-remote` 核验既有开发分支；main 仍为 `fc3a72ac7e1bb10c309af92bf6797dda17531676`。下面保留的初始准备段落与 JSON 是此前时点的记录，不改写历史未执行标记。

- 原生 `node --test backend/tests/market-state-ab-workerd.test.mjs` 本次实际执行：1项通过，完整1816次配对业务请求、两套临时Workerd/D1、禁止源出网、最终释放；测试总耗时19.91秒，不是云端CPU。加上纯/SQLite/控制器10项，当前定向共11项通过，非全后端回归。
- 新增独立 `diagnostics/state-ab-control.mjs` 和 `scripts/cloud-state-ab-control.mjs`，固定新命名空间，不执行或修改旧控制器。创建意图及数据库ID逐步记录到忽略提交的0600会话；检查新名称未用、原Worker及空Cron、原数据库不复用。验证最终模式/时窗/DB/测试secret绑定及空Cron，部署失败也进入独立清理；失败时保留会话，不冒称清理成功。
- 官方GraphQL对两个独立scriptName分别采集CPU，微秒换算为毫秒，保留第一轮及延迟归集、检查客户端attempt计数，不把桶最大值当某一调用或某阶段CPU。没有改变安全门禁、没有叠加组装候选，没有新增入口字节编码profiling。
- 有界 `all` 云测命令已获准并尝试，但停在 `official-cli-auth`，尚未进入preflight。第二次60秒官方CLI检查返回退出1、无可解析token、包含登录提示、没有超时/网络/证书错误特征。这里只记录分类，不保存CLI原文或令牌；不猜测是过期还是凭据位置变化。
- 本次没有创建新Worker/D1/测试secret/会话/config，也没有合成Worker请求或新的云CPU、D1计费实测。仍不能批准免费额度或采用候选。恢复官方CLI授权后，才能继续同一未使用的新云命名空间；无需重复注册Cloudflare或给出密钥。

四项新增控制器测试覆盖资源冲突/原Cron、清理身份（含过期/部分创建）、最终绑定/禁止源secret/模式组合、CPU缺样及超线。纯测试不调用Cloudflare；真正创建/清理尚未在云端验证。

## 初始准备记录（保留）

日期：2026-12-01。用户已在知悉运维报告可能随仓库公开的风险后明确同意继续。归档提交 `d7ca6c0` 已在既有 `dev/gaintrace-backend` 本机保存；本轮推送命令仍未执行，审批服务返回 `stream disconnected ... content_filter`。原生Workerd演练也遇到相同审批服务异常，未执行。没有换协议、工具或目的地绕过拦截，也没有要求用户手动推送或重新登录。

**本轮仅完成云测入口与客户端的本机准备，不是云端CPU或免费预算验收。** 新云资源尚未创建；正式App、main、真实账本、Cloudflare源密钥和原Cron不变。新代码尚未提交或推送。

## 有限范围方案

- 新命名空间 `market-upload-state-ab-01`，不覆盖旧upload/probe/date云报告。
- 仅两模式：baseline、state-projection。不包含assemble候选、日期缓存或其他优化。
- 两个独立临时Worker：`gaintrace-state-baseline-01` / `gaintrace-state-projection-01`；计划使用两个不同临时D1：`gaintrace-state-baseline-db-01` / `gaintrace-state-projection-db-01`。不是当前已存在/已部署资源的声明。
- 同一 `diagnostics/state-ab-entry.mjs`、同一原SDK计量和日志。只有窄列投影不同；不启用IO字节profiling，避免把新增JSON/编码测量开销混入CPU对照。
- 每个逻辑请求两边配对，基线先／候选先交替；重复运行普通5/50/50/5，再加有效填充50。每流程结果对原函数深度核验，额外在当轮50和填充50完成后各查状态12次；轮次结束前查，不在新begin失效旧context后查旧job。
- 补401未授权、405禁用动作、其他fixture owner和无效账户4项边界。每模式908次，总1816次；客户端上限每模式1000、总2000。序号上限不是服务端全局频控或防重放承诺；受保护测试secret与最长一小时窗口仍必需。
- 请求最多8192 UTF8 B，响应缓冲最多1MiB，curl每次最多30秒且不跟随重定向。保留HTTPS/TLS验证，不读Massive或认证账户信息。

## 已实现文件

- `backend/diagnostics/state-ab-entry.mjs`：显式双模式/序号边界，继续走原服务器时钟、鉴权、合成账户和action白名单，禁止从HTTP开启组装组合。
- `backend/diagnostics/state-ab-plan.mjs`：固定名称、不同数据库ID、HTTPS且无URL凭据/查询参数、会话时间与内存测试token检查。它不调用Cloudflare API，也不证明资源归属或数据库实际新建。
- `backend/scripts/run-state-ab-checks.mjs`：可注入传输的完整配对客户端；默认CLI只读取gitignored测试会话，明确拒绝已用报告命名空间。curl配置与Bearer仅从stdin传入，不进argv/URL，不打印原响应、账本或凭据。可选地址仅接受IPv4并保留原hostname TLS；正式地址准备必须另用可信来源核实，不能拿用户输入的IP冒充官方DNS结果。
- 每笔发送前保存attempt，失败也保留未完成配对；无法完成的样本不冒称请求全部闭合。完整结果仅保存哈希和核对布尔，报告不保存输入/结果明细。
- 记录HTTP业务JSON字节、SDK查询与读写meta、各调用客户端耗时及配对完成观察时间。时间包含客户端、TLS、D1等待及配对顺序的影响，整体还包含本机保存报告耗时；不是Worker CPU，也不是生产调度完成时效。云D1返回字节若需核验，须另作明确排除在Worker CPU采样外的合成只读审计，不能额外在入口加大载荷编码。

## 已验证和未执行

`node --test backend/tests/market-state-ab.test.mjs backend/tests/market-state-ab-sqlite.test.mjs`：最终6项通过。

1. 固定目标、双数据库、最长一小时及HTTPS等会话边界；拒绝错模式、错资源名、同数据库、错误URL/地址/token或超限时间。
2. 原鉴权与窄列选择、未知组合与高序号在查询前拒绝；没有去掉header重试内容比较或CAS。
3. curl stdin保密、TLS/不重定向与请求/响应大小限制。
4. 第二笔传输失败时保留两个attempt，不把半个pair计成完成。
5. 取消时在发出任何请求前停止。
6. 不申请监听权限的Node SQLite直接Request/Response演练：908对、1816次实际算法调用，5个完整流程/模式、普通与填充各12次重复state、4个边界通过，原结果一致，gt_*表为0，数据库关闭。

SQLite演练仅以结果行数/写入changes构造协议检查meta，**不是实际D1扫描/索引写计费数据**。该适配器保持Node SQLite的同步事务语义。演练首次因异步测试包装让batch得到Promise而失败，修正测试适配器，不改业务；随后最终无效账户begin被误要求返回id，修正为只对HTTP200 begin要求id，并保持HTTP400断言。两类初始失败不是云运行错误，也没有据此削弱门禁。

本机报告 `backend/market-state-ab-preparation-local-v0.3.6.json` 显式标注：`nativeWorkerdExecuted=false`、`cloudRequests=0`、`cloudCpuMeasured=false`、`realD1MetadataMeasured=false`、`deployed=false`、`githubPushCompleted=false`。只保存源码SHA、数量、范围和核对布尔，不记录模型读写数字或把本机总时间用作CPU结论。

`node --test backend/tests/market-state-ab-workerd.test.mjs` 已准备，但本轮审批拒绝使其**未运行**。该测试将使用临时D1和两个原生runtime、禁源出网，验证同1816请求并finally dispose；不能将SQLite演练作为它的通过结果。没有用其他执行器偷偷运行被拒的Workerd命令。

## 还需完成的接入与顺序

1. 审批服务恢复且获准执行后，先重试已有GitHub归档推送，核验开发分支，不推main。用户已确认报告外发风险，不要求再次注册/登录或发送密钥。
2. 获准复跑原生测试。新代码当前只有纯/SQLite验证，不先以云部署代替被拒的本机原生验证。
3. 接入安全的创建/部署/清理控制器和官方CPU采集：检查新名称未被使用、数据库不在原生产绑定中、原Worker在且Cron为0，再创建新资源、注册随机测试secret并验证最终绑定/空Cron。现有控制器仍属于旧命名空间，**不得直接改旧prefix并重跑**。
4. 另经工具审批，运行上述有限合成批次、核验SDK读写/HTTP时效、官方CPU单位与计数；计数不闭合则保留inconclusive，初始缺样不覆盖。需要更精确调用关联时只在明确窗口补官方日志，不增付费服务。
5. finally按登记ID清理新Worker/D1/secret/本机会话，核验原Worker/Cron没变。记录失败或不确定结果，不自动采用候选或批准整个免费产品。

旧16.32ms、10.588ms等云超线及计数缺口仍有效。本准备阶段无新云CPU；正式行情就绪、日终调度、现有App联动及真实数据迁移尚待后续。

## 后续云执行记录

2026-12-01官方授权恢复后，新命名空间已执行1816请求/908对并完成独立清理；基线/投影峰值15.985/14.724ms，最终官方913/896计数不闭合，Free CPU仍不放行。18项定向纯/SQLite/控制器/汇总检查通过。详见[实际云验证](state-ab-cloud-v0.3.6.md)，不将本准备JSON的历史未执行标记回写为云完成，不覆盖本轮或旧命名空间重跑。
