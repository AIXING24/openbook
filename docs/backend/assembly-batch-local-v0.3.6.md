# 独立组装批量读取本机验证 v0.3.6

日期：2026-12-01。接续[逐调用CPU核查](state-ab-log-correlation-v0.3.6.md)，仅本机合成账本与diag_* SQLite/原生D1，外部fetch关闭。没有新云业务请求、部署或生产配置变化，不与状态投影叠加。**SDK调用减少已验证，读成本没有明显降低，云CPU仍未验收。**

## 实现与保护

新增 `backend/diagnostics/assembly-batch.mjs`，仅显式assembly-batch本机诊断开关启用，默认路径不变。instrument仍单独读取；将原specific sessions、prices、actionChecks三条SQL放进一次只读D1 batch。每条仍只返回payload、按ordinal排序、LIMIT 2，不增加JOIN、分组列或全批扫描。specific无结果才单独读generic，不额外读取未选中的generic或解析第三条重复记录。SQL一起执行，但JSON解析顺序仍为sessions（含必要fallback）、prices、actionChecks。

tc/market类型、来源/内容校验、完整结果、30000 UTF8 B组装上限、缺失/count检查、原CAS及guard＋INSERT原子写入不变。batch失败、缺少或显式失败结果不得写入。读取不替代CAS：读后另一推进或版本失效仍返回conflict；提交失败整体回滚，文件断点恢复、归属和封口保护保留。本机SQLite模型补SELECT batch结果顺序，但不伪造D1扫描元数据；原生D1另测。

## 反馈与失败记录

```sh
ASSEMBLY_BATCH_BASELINE=1 node --test backend/tests/market-assembly-batch.test.mjs
node --test backend/tests/market-assembly-batch.test.mjs
node --test backend/tests/market-assembly-batch-workerd.test.mjs
```

基线预算实跑失败：`assembly SDK calls: 7`；新候选generic路径5次、specific路径4次，仍分别为8/7条SQL。测试逐条对照实际SELECT文本、绑定参数、返回列/行字节与完整组装payload。这是SDK开销反馈，不是云CPU复现器。

首次原生比较另失败于`rowsRead: 11 !== 12`。同SQL不保证不同实例逐请求扫描元数据相同；该失败保留，后续报告保存每次前后扫描及所有非零delta，不宣传扫描相等。SQL/结果/写入一致仍强制检查，SDK元数据封装字节另测。既有差分测试自动改动三份历史JSON的checkedAt；只有时间变化，已恢复原值，不覆盖历史证据。

## 原生D1三模式结果

报告 `backend/market-assembly-batch-local-v0.3.6.json`，checkedAt为2026-12-01T08:06:10.900Z，SHA256为`b43362471f36685417acac7a5c161b9a720093ea592340056330aeac2852b0ea`。生成脚本 `backend/scripts/compare-assembly-batch.mjs` 拒绝覆盖已有报告，重测应另选新输出路径。

各模式独立原生Workerd/D1；常规5/50/50/5/5/50，另填充有效50、填充歧义5及完成态state，各1223请求，共3669。HTTP状态、action/phase、请求/响应大小、完整结果和每次写入与基线一致，所有结果对照原算法；gt_*表为0，全部runtime已dispose。

| 合计/本组观测峰值 | 基线 | 旧UNION组装 | 新只读batch |
| --- | ---: | ---: | ---: |
| SDK调用，batch算1次 | 4258 | 3598 | 3818 |
| SQL语句/结果项 | 6173 | 5513 | 6173 |
| D1 rows_read | 33128 | 34042 | 33158 |
| D1 rows_written | 5955 | 5955 | 5955 |
| 返回行数组UTF8 JSON合计B | 5762588 | 5777252 | 5762588 |
| SDK完整结果JSON合计B | 6849835 | 6748540 | 6850711 |
| 组装单请求SDK最多次数 | 7 | 4 | 5 |
| 组装单SELECT返回行最多B | 7715 | 23229 | 7715 |
| 组装单SDK读返回行数组合计最多B | 7715 | 23229 | 15400 |

新候选generic单标的组装SDK下降约28.6%，全流程下降440次（约10.3%），SQL、每次写入和返回行总字节不变。旧UNION本轮扫描增加914（约2.76%），重现负面方向；不能替换2026-11-30的独立测量数字。

新候选扫描反而增加30（约0.09%）：assemble＋12、append＋6、seal＋2、finalize＋10，也有逐请求正负变化；其余阶段合计不变。变化也出现在未改动阶段，**原因未单独证明**，不能归因于batch、随机ID或物理布局，亦无读成本降低证据。字节是SDK可见JSON编码，不是传输报文或物理网络往返；SDK封装包含元数据，不据其字节/SQL时间推导云CPU。

## 大返回体负面边界

原生fixture的batch峰值15400B大于基线7715B、低于旧UNION23229B；只是这组fixture观测值，**不是所有合法输入上限**。

追加Node SQLite模型：同一标的specific sessions/prices/actionChecks各两条，七个选中对象每个3800 UTF8 B，组装26662B仍在30000B内，SQL/结果/payload完全一致，但批读集中载荷：

| 模型fixture | 单独SDK读峰值B | 三条SELECT batch读行合计峰值B |
| --- | ---: | ---: |
| UTF8大字段＋specific重复 | 7715 | 23101 |
| 反斜杠转义大字段＋specific重复 | 14923 | 44545 |

外层JSON再次转义会增大返回体。44545B是模型编码实测，不冒充原生D1或云载荷。新增单SELECT、单SDK、diag_records单读/批读独立峰值度量，汇总保留max而非相加。**调用减少可能集中大返回体，不能据本机7→5宣布超10ms修复。**

## 检查与后续

60项纯/SQLite/报告定向检查＋2项原生检查，共62项通过，非全后端回归。441个边界内固定/seeded场景跨基线、旧组装、新batch、状态投影四个独立模式，完整结果及每条组装payload一致；143超界显式拒绝。覆盖specific/generic、重复/null、异常/缺失batch、读后竞态、提交回滚、归属/有效期/封口/重试、版本失效和文件重开；原生另验实际SELECT batch顺序、失败及CAS。检查摘要 `backend/market-assembly-batch-checks-v0.3.6.json`。

生产market-evidence.mjs / market-validation.mjs SHA仍为`23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822` / `434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af`。前端v1.16.0、main、原Worker/Cron、真实账本、源secret及付费计划未改。

下一步建议先本机比较**更小的两条只读batch**，纳入specific/转义大字段，再决定是否值得新范围云复测。新云测仍需新namespace、请求上限与独立清理授权，不重跑已用state-ab批次。原云15.985/14.724ms超线、append/instruments风险、聚合计数差异及真实日终调度时效仍未解决。

## 历史计量口径更正

代码核对与独立测试确认：upload-cloud.mjs的meteredDatabase.record在batch中逐SQL结果递增database.queries，**不是SDK batch调用次数**。例如本机基线组装7次SDK、8条SQL，对应历史云queries=8，不是云端额外发生一次SDK调用。

旧state-ab报告的“SDK/SDK查询”标签，包括历史JSON字段sdkQueries，应按SQL语句/结果项理解。数值、CPU、请求关联、读写及失败证据仍有效，本轮不重写旧JSON；新报告SDK/SQL分别计数。908/模式的云HTTP请求次数不受此口径更正影响。
