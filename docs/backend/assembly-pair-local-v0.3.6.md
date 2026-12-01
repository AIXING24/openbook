# 两条组装读取本机对照 v0.3.6

日期：2026-12-01。接续[三条batch的负面边界](assembly-batch-local-v0.3.6.md)，只做独立本机assembly-pair，不叠加状态投影，不启用生产。**大返回峰值降低，但调用节省变小，扫描没有下降；云CPU仍未验收。**

## 改动与检查

新模块 `backend/diagnostics/assembly-pair.mjs`：原instrument、specific sessions及必要generic fallback读取/解析顺序保持不变，随后仅将prices与actionChecks两条原SELECT放进一次只读batch。每条payload投影、ORDER BY ordinal、LIMIT 2、绑定参数不变；不引入额外扫描SQL或匹配列。

30000 UTF8 B组装限制、原来源/内容判断、CAS与原子提交、缺失/count、同内容重试、归属/有效期、封口、失败回滚与断点恢复保持。读batch与提交batch虽都是两条语句，故障测试用SELECT身份区分，分别验证读失败/缺结果、提交失败，以及读后另一推进/版本失效。选中session损坏必须在价格/行动batch前抛错；未选generic和第三重复仍不解析。

可重复反馈：

```sh
ASSEMBLY_PAIR_REFERENCE=triple node --test --test-name-pattern='pair IO budget' backend/tests/market-assembly-pair.test.mjs
node --test backend/tests/market-assembly-pair.test.mjs
node --test backend/tests/market-assembly-pair-workerd.test.mjs
```

第一条已实跑旧三条参考失败：`read batch width: 3`。两条候选通过；generic单标的SDK7→6，specific路径6→5；SQL仍8/7条。此反馈证明batch边界与SDK工作量，不是云CPU复现器。

## 本机原生D1结果

新生成脚本 `backend/scripts/compare-assembly-pair.mjs`，报告 `backend/market-assembly-pair-local-v0.3.6.json`，checkedAt=2026-12-01T09:53:13.852Z；SHA256=`f71da4d1783f20d0eb56e4018eae69b287948e4393c3d2571e345feb9ee42e29`。仅新文件，拒绝覆盖已有归档。旧三条/UNION/云报告均未重写。

每模式常规5/50/50/5/5/50，填充有效50、填充歧义5，再加两个specific重复的大字段完整流程。各1313请求、共3939。基线/三条/两条在独立原生Workerd/D1中，外部fetch关闭、gt_*表为0、每个runtime均dispose。每次HTTP/action/phase/响应大小、SQL数量、返回行字节与写入保持一致，完整结果对照原算法。

| 本轮合计/观测峰值 | 基线 | 三条batch | 两条batch |
| --- | ---: | ---: | ---: |
| SDK调用，batch算1次 | 4526 | 4066 | 4296 |
| SQL语句/结果项 | 6579 | 6579 | 6579 |
| D1 rows_read | 34207 | 34147 | 34220 |
| D1 rows_written | 6365 | 6365 | 6365 |
| 返回行数组UTF8 JSON合计B | 6436850 | 6436850 | 6436850 |
| SDK完整结果JSON合计B | 7596024 | 7596948 | 7596750 |
| 组装单请求SDK最多 | 7 | 5 | 6 |
| 组装单SELECT行数组峰值B | 15523 | 15523 | 15523 |
| 组装单SDK读行数组合计峰值B | 15523 | 46345 | 30886 |
| 组装单SDK完整读结果JSON峰值B | 15700 | 46880 | 31243 |

两条方案相对基线减少230次SDK（约5.08%），比三条方案多230次调用；并非同时获得两者的节省。扫描比基线增加13（约0.038%），没有更低读成本证据。assemble＋5、append＋3、seal＋1、finalize＋4，其余阶段合计不变；保存全部逐请求扫描差异，不假定同SQL扫描必相等或归因随机ID/物理布局。未测云完成时效，不将本机测试时长或SQL duration当云CPU。

## 接近上限的原生大字段

新增 `backend/diagnostics/assembly-return-fixtures.mjs`，同一标的specific sessions/prices/actionChecks各两条。UTF8版每条4096B，达到原record上限；转义版每条3950B，避免外层请求JSON先超8192B。**全部通过真实HTTP入口和原组装限制**，本轮最大请求7983B；模型组装分别28734/27712B，与原payload一致。

| 原生fixture | 基线SDK读行峰值B | 三条batch峰值B | 两条batch峰值B |
| --- | ---: | ---: | ---: |
| specific重复＋4096B UTF8 | 8307 | 24877 | 16582 |
| specific重复＋3950B转义 | 15523 | 46345 | 30886 |

大字段三条→两条的批读峰值约降低三分之一，但仍约为基线两倍。这次将上轮模型的集中载荷风险补成原生D1证据；不将数值当线上wire bytes，也不宣布所有合法输入都低于32KB。本轮SDK完整JSON最高31243B仅是观测值，尚无理论全局返回体上限证明。

## 验收和下一步

41项纯/SQLite/归档检查＋2项原生检查，共43项定向通过，非全后端回归。441个边界内固定/seeded场景跨基线、旧UNION、三条、两条、状态投影五个独立模式，完整结果与每条组装payload一致；143超界显式拒绝。另覆盖近上限HTTP、字节编码、错误/回滚/CAS、选中session错误先于价格读取、恢复和隐私隔离。摘要 `backend/market-assembly-pair-checks-v0.3.6.json`。

生产market-evidence.mjs / market-validation.mjs SHA仍为`23026240118998159573f87ac8f1d6388149892506e22a9a650bdd3c5527f822` / `434a9edb023cbf9951a69655a3a4160ff2cb3b88a923af7873ee70974f7b57af`。原Worker/Cron、正式App v1.16.0、真实账本、main、源secret与付费方案未变；本轮云请求为0。

两条方案可作为更保守的**下一轮云CPU对照候选**，不是已修复版本。下一步应先明确新namespace、基线/候选、请求上限、大字段边界、官方逐调用CPU/SDK/SQL/读写和独立清理，再取得新范围授权；不自动重跑已用state-ab批次。原云15.985/14.724ms超线、append/instruments峰值及真实日终调度仍未解决。
