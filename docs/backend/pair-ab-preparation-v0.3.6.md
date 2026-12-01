# backend v0.3.6：两条读取候选的新隔离云对照准备

后续状态：用户已授权并完成本轮2032请求，资源已清理；两边CPU观测峰值15.253/29.919ms仍超10ms，最终GraphQL计数1014/1017与客户端不一致，不批准免费预算。真实结果见[云对照报告](pair-ab-cloud-v0.3.6.md)。本文其余部分保留授权前准备时点。

## 状态与边界

2026-12-01完成本机准备；**本轮没有创建云资源或发出云端业务请求，实际执行仍待新范围授权**。正式App v1.16.0、真实账本、默认算法/schema、main、原Worker及其Cron、行情源密钥和付费计划不变。

目标是检验既有`assembly-pair`候选在真实Cloudflare运行时中的CPU，不是再次运行已消耗的`market-upload-state-ab-01`。先保留标的读取、specific日历解析及必要generic回退，只有prices/actionChecks两条原SELECT合并为只读batch；不叠加状态投影，不放宽来源/内容校验、CAS、幂等、归属、恢复或30000B组装上限。

新入口对两边使用相同SDK计数包装，保留原逐SQL结果项计量。原`x-validation-db.queries`仍是SQL语句结果数，**不是SDK调用次数**；新增`x-validation-sdk`分别记录SDK/SQL及服务器首个作业行的phase。它不测D1返回字节，不重序列化业务body，也不推断物理往返次数。计数包装和新增应用日志有额外CPU开销；云对照将比较同一仪表化入口，不能直接等同未仪表化生产CPU。

## 固定范围

- 命名空间：`market-upload-pair-ab-01`，本机检查后仍未消耗。
- 基线：Worker `gaintrace-pair-baseline-01`，D1 `gaintrace-pair-baseline-db-01`。
- 候选：Worker `gaintrace-pair-read-01`，D1 `gaintrace-pair-read-db-01`。
- 每边独立D1、无生产表，Cron为空；只放随机短期测试token，不复制源密钥。
- 会话最长1小时；预计每边1016次、总2032次业务HTTP请求，客户端硬上限每边1200/总2400。入口拒绝超过1200的序号，但不是全局防重放计数器或账户配额。
- 固定普通流程5、50、50、5；再加50大字段有效、5大字段歧义、5个4096B UTF8 specific重复、5个3950B转义specific重复，共8个流程/模式。
- 每流程读取完成state一次，不追加旧方案的12次重复state；另有未鉴权、禁用动作、其他合成账户、非法账户4个边界。
- 双边逐请求交替先后顺序；比较完整业务响应，begin只排除随机id，最终结果逐一对照原算法。

固定请求数已由实际SQLite及原生Workerd/D1跑通：

| 流程 | 每边请求数 |
| --- | ---: |
| 普通5/50/50/5 | 41 + 266 + 266 + 41 |
| 50大字段有效 | 266 |
| 5大字段歧义 | 42 |
| 5 UTF8 / 5转义specific重复 | 45 + 45 |
| 4个边界 | 4 |
| 合计 | 1016 |

2400上限仅指业务Worker请求；官方资源清单、部署、最多3轮双解析器DNS、最多4轮双Worker GraphQL归集、9条DDL/库及1条审计SQL/库是额外控制面操作。D1设置/审计读写另记，不混入业务CPU或请求数。

## 本机结果

15项协议/SQLite/控制器检查、4项可信CA包装检查、1项归档检查、1项原生Workerd/D1检查，共**21项独立定向检查通过**，不是全回归。新用例首次把既有超大body的400契约误写为413，断言失败后仅修正测试预期；未修改原请求保护逻辑。

SQLite和原生运行各2032次合成业务请求，8个流程/模式与4个边界全部通过。SQLite行元数据是模型，不当真实扫描成本；原生使用本机D1实际返回元数据，仍不是云端成本。以下为不可覆盖准备报告的一次原生运行：

| 指标 | 基线 | 两条读取 |
| --- | ---: | ---: |
| 业务请求/边 | 1016 | 1016 |
| SDK调用 | 3467 | 3292 |
| SQL结果项 | 5042 | 5042 |
| 读行 | 25915 | 25870 |
| 写行 | 4878 | 4878 |
| assemble阶段SDK | 1255 | 1080 |

SDK减少175次，约5.05%；SQL和写行不变。读行本次有差异，但查询和索引没改、两边随机作业id/独立表布局不同，**不据此认定扫描优化或云读成本下降**。最大业务请求7983 UTF8 B，保留8192B请求及4096B记录上限。既有大字段D1返回边界证据见[两条候选本机对照](assembly-pair-local-v0.3.6.md)；本入口不重新测返回体字节。

按服务器作业行phase汇总SDK/SQL/读写和业务响应字节，`none`明确表示没有读到白名单phase，不当成某个业务阶段。完成时效为交替配对客户端墙钟时间及单请求累计时间，不是CPU或真实Cron完成时效。

当前证据：`backend/market-pair-ab-preparation-local-v0.3.6-r2.json`，checkedAt `2026-12-01T11:31:33.548Z`，SHA256 `16bb1ffc887dfa1e1582a4d95588290ede41cfbeacb817432cdc8fc59424af94`。报告保存测试源哈希、脱敏计数、大小和结果哈希，无token、行情明细或真实账本。生成器拒绝覆盖；本机runtime均释放，历史报告未回写。

首份`backend/market-pair-ab-preparation-local-v0.3.6.json`（SHA256 `5d3e4594f3b7d313c02051c73ec596907eb04702857f9cfc9fded9cc2852856d`）对应未发布提交`9e5c4bd`，完整保留。最终暂存检查发现客户端一处行尾空白，修正后另生成r2并更新归档检查，不覆盖首份证据。两轮SDK/SQL/写行一致，候选读行25810/25870变化，再次说明不能将单轮读行差异当成扫描优化。

## 执行与失败处理

本机：在`backend/`运行`node scripts/rehearse-pair-ab.mjs`，需要本机Workerd监听许可；已有证据时拒绝重跑覆盖。快速检查可运行`node --test tests/market-pair-ab.test.mjs tests/market-pair-ab-control.test.mjs tests/market-pair-ab-sqlite.test.mjs tests/market-pair-ab-report.test.mjs tests/cloudflare-trust.test.mjs`，原生独立检查为`node --test tests/market-pair-ab-workerd.test.mjs`。

**授权新云范围之后**才运行`node scripts/with-cloudflare-trust.mjs validate-pair-ab`。使用已有官方CLI授权，不重新登录；只对子进程添加经过macOS验证的临时CA，禁止关闭TLS校验或改变系统信任。

新控制器仅支持`all`和`cleanup`；`all`内部预检，不先运行会消耗命名空间的独立preflight。任何本轮报告、私有会话/config或云端同名资源都会阻止再次执行。控制器核对原Worker、原Cron0、原settings哈希、独立绑定及生产算法SHA；通过意图记录维护本轮资源归属，失败和成功都进入finally清理。纯测试只证明门禁，**尚未证明本轮云清理执行成功**。

每次发出业务请求前记录attempt；传输/协议失败保留脱敏半对和元数据，不自动重试。curl认证只经stdin，不进argv或URL；固定HTTPS、无跳转、30秒、1MiB响应上限。`.pair-ab-session.local.json`和`wrangler.pair-ab.local.json`为0600、gitignored；清理完成后删除。

GraphQL保留初始与最终观察、明确的时间窗口及scriptName。缺样或计数不一致时不放行；汇总始终不单独证明逐调用CPU、冷启动、阶段归因或Free预算。后续需要官方逐调用证据时，必须区分调用与两类应用日志：每边最多1016调用+1015原计量+1015新计量，混合记录可能超过2000导出上限，不能把混合行数当请求数或在截断数据上宣称齐全。

## 下一步判据

先执行已授权的新对照并核对所有流程、隔离清理、CPU峰值和真实D1读写，再决定是否继续优化。即便本批峰值小于10ms，也不能直接宣称完整产品满足免费额度：真实行情获取、定时触发、估值流水、源许可/就绪时间及正式迁移仍未完成验收。本轮不启用正式后端、不迁移个人数据。
