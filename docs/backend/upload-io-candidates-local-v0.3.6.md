# 独立IO候选本机验证 v0.3.6

日期：2026-11-30。接续实际阶段IO测量，只做两个不叠加的本机候选。使用临时合成 `diag_*` 数据库，外部请求关闭；没有云调用、部署、提交或推送，真实账本、前端、原Worker/Cron与生产schema不变。

## 结论与取舍

1. **状态投影值得优先云复测**：完成后的大字段50标的状态查询，D1返回行从205659B降至447B，约减少99.78%。普通50标的上传每次返回行从1743—1843B降至389—455B。不再读取状态响应不消费的metadata/header/result；完整结果接口保留，不删除或截断历史结果。
2. **组装合并仍只是候选**：普通单标的组装由7次SDK/8条SQL变为4次SDK/5条SQL，SDK调用约减少43%；但合并查询增加返回行中的分组/排序字段，扫描行数和单次返回体积可能上升。不能据此认定读成本或云CPU降低。
3. 本机结果、顺序、所有权、内容冲突、字节上限、封口、CAS竞争、失败回滚、失效与重开检查通过。**旧云16.32ms及其他超线记录仍有效，Free CPU仍未验收通过**。

## 红到绿反馈

可重复命令，约半秒：

```sh
UPLOAD_CANDIDATE_BASELINE=1 node --test --test-name-pattern='IO budget' backend/tests/market-upload-candidates.test.mjs
node --test --test-name-pattern='IO budget' backend/tests/market-upload-candidates.test.mjs
```

基线实跑两项失败：`assembly SDK calls: 7`；`state returned row bytes: 205637`。Node固定时钟的数字比原生Workerd少22B，不混用两个口径。候选两项通过。它们检查实际额外SDK调用/返回字节，不是云CPU复现器；云CPU红反馈仍来自历史云报告。

## 两个候选的实现边界

`backend/diagnostics/upload-io-candidates.mjs`：

- `assembly-read`：先按原方式读取当前instrument，再用一条带分组的UNION ALL读取sessions/prices/actionChecks。每分支维持ordinal顺序和LIMIT 2；specific存在时，NOT EXISTS条件排除generic，避免解析原版不读取的fallback。非字符串tc仍不匹配；没有JOIN笛卡尔积或全批读取。结束组装的缺失/count检查、30000 UTF8 B上限和原guard＋INSERT原子batch不变。
- `state-projection`：仅匹配既有通用current查询的完整固定SQL，将 `j.*` 和 `u.header` 换为实际消费的列。绑定参数、JOIN、所有权/版本/有效期判定及所有写入不改；其他SQL原样透传。begin重试的独立header内容比较不变，必须仍拒绝同key不同内容。这个适配器仅用于本机诊断；若原SQL文本演进，开销预算测试会发现不再命中，不能当通用SQL优化器发布。
- `evidence-shards.mjs` / `upload-runtime.mjs` / `upload-cloud.mjs`仅增加显式函数接缝，默认保持原路径。没有把候选切成默认，也没有将客户端字段变成可注入函数。
- 新本机入口同时要求 `LOCAL_PROFILE_MODE=isolated-upload-io-only` 和恰好一个候选名。继续走原鉴权、服务器时钟、1小时上限、序号/路径/方法、8192B请求、合成账户和action白名单。不能经HTTP启用两个候选组合或云端故障注入动作。

生产 `market-evidence.mjs` / `market-validation.mjs` 的SHA仍分别为 `23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822` / `434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af`。接缝文件已改变源码哈希，不能拿新入口哈希冒充历史部署入口；新报告保存实际测量源码哈希。

## 原生Workerd/D1实测

新报告：`backend/market-upload-candidates-local-v0.3.6.json`。定稿脚本测量时间为2026-11-30T06:56:19.332Z。

每个模式独立新建原生Workerd/D1；常规5/50/50/5/5/50，加填充有效50、填充歧义5及完成后state，各1223次请求，共3669次。每个完整结果与原 `assessValuationEvidence(input)` 深度一致；两候选逐次action、阶段、业务HTTP、请求/响应大小和写入行数与本轮基线一致。合成来源出网禁止、gt_*表为0、每个runtime均dispose。

| 定稿测量合计（每模式1223次） | 基线 | 仅合并组装 | 仅状态投影 |
|---|---:|---:|---:|
| SDK调用 | 4258 | 3598 | 4258 |
| SQL语句/结果计数 | 6173 | 5513 | 6173 |
| D1报告rows_read | 33218 | 34102 | 33068 |
| D1报告rows_written | 5955 | 5955 | 5955 |
| SDK结果行数组UTF8 JSON合计B | 5762588 | 5777252 | 3456836 |
| 有效填充50完成后state返回行B | 205659 | 205659 | 447 |

SDK中的整个batch算1次，SQL按batch内语句分别计数，不是物理网络往返。字节为SDK可见结果数组的UTF8 JSON编码，不是线上的原始传输报文。rows_read/rows_written为本机D1返回的meta，**不是云计费验收，也不能把返回行数当扫描行数**；语句数量减少不代表查询内部扫描/排序计算减少。

重要负面结果与限定：

- 定稿组装模式SDK共减少660次，但rows_read增加884，约2.66%，总返回行字节增加14664B。填充有效50的组装最大单次读取由4084B升至11621B；歧义5由7715B升至23229B。虽然完整payload/输出未变，合并使同次读取更大，可能抵消桥接次数收益；先不批准采用。
- 首次原生对照在“状态投影扫描行数应完全相同”这一**测试假设**上失败：观测12对11。没有改业务绕过失败；修正为保留两边真实扫描成本，仍严格断言写入、协议和结果一致，并增加负面测试。首轮完整执行的终端汇总为：基线33143、组装34030、投影33158个读取行，三者写入均5955。定稿新执行的数字见表，说明不能把投影视为必然同扫描数、或据一次样本承诺持续降低扫描成本；差异原因未唯一定位。首轮只有终端汇总留在执行记录，不伪造逐次旧样本。
- state不再误取整份result，但真正result接口仍返回197477B，业务完整结果约194817B；聚合增长边界仍待另行分页/大小策略设计，未在这一轮一起改。
- 每模式完整路径HTTP次数、上传条数和处理步数不变。未测本轮云CPU或云端完成时效，不拿本机测试总用时、SQL duration或减少SDK次数估算云加速比例。

## 验证范围

本轮34项纯/SQLite检查、3项原生Workerd检查最终通过，非全部后端回归；首次原生对照的扫描行数假设失败如实保留。

- 新12项SQLite检查：584个固定/种子场景中441个可上传场景分别跑基线与两候选（1323个完整流程），最终结果和逐个组装payload字符串完全一致；143个在共享有界上传验证处拒绝。另比对specific覆盖generic、空/null/数字tc和market、缺记录、乱序、重复取前两条及未选generic/第三条坏JSON不解析。
- CAS/恢复：两个模式分别核验组装回滚、并发cursor保护、上下文失效、重试header冲突、owner隔离、过期、单条上传与seal竞争、SQLite文件关闭/重开、未完成结果不可见、UTF8超限不推进。
- 新3项纯检查：报告拒绝源哈希/协议/结果/写入变更、不完整运行和未知组合；单独保留扫描成本差异；本机候选入口在错误授权/模式/序号/账户/动作/超限body时不碰D1。
- 既有19项纯/SQLite检查通过，默认上传、原鉴权/SDK计量与旧CPU归因边界未失效。既有差分测试会刷新 `market-upload-differential-local-v0.3.6.json` 的本机摘要，本轮复跑确实刷新了该文件；不是新增云证据。旧实际IO、IO关联及所有云报告未覆盖。
- 新原生候选对照1839次请求（每模式613），加原生基线IO/入口回归各一项。测试不生成或覆盖旧云报告；完整3669请求的定稿测量另行保存新报告。

复跑命令：

```sh
node --test backend/tests/market-upload-candidates.test.mjs backend/tests/market-upload-candidate-comparison.test.mjs
node --test backend/tests/market-upload-candidates-workerd.test.mjs backend/tests/market-upload-cloud-workerd.test.mjs backend/tests/market-upload-io-workerd.test.mjs
node backend/scripts/compare-upload-candidates.mjs
```

后两项需要本机监听权限；均非Cloudflare部署命令。源码/报告敏感扫描、测量SHA与差异空白检查通过，报告不含SQL绑定内容、真实账本、邮箱、真实token或行情key。私人PROGRESS不上传。

## 下一步

先讨论/批准有限范围的独立云对照，优先比较原基线与状态投影；组装候选因扫描/单读体积增加仍需单独对照，不能未经测量就组合两者或直接发布。新云批次须独立资源/名称、有界合成请求、官方CPU调用计数及完整D1成本/完成时效、最后清理；原始CPU超线与缺样不被本轮覆盖。定稿候选、记录和报告目前仅在既有开发分支工作区，尚未提交或推送。
