# 组装状态与标的合并查询本机对照 v0.3.6

2026-12-10接续[第三轮逐调用CPU补验](phase-round3-visible-cpu-v0.3.6.md)，仅本机合成SQLite/原生Workerd与D1。候选将组装的作业状态及当前标的一次读取合成一个LEFT JOIN；通用交易日路径每个标的的SDK调用7→6、SQL结果项8→7。两模式各744次请求、7场景完整结果一致，但候选全流程读行增加128、返回行JSON增加4090B，**尚未证明CPU优化，不能放行Free10ms**。

## 选择与反馈

原先拟进一步合并关联读取；代码核对发现三条只读batch已经存在于`assembly-batch.mjs`，且历史大返回边界不利，故不重复实现或叠加它。保留上一轮三个假设的排序：多SDK与大返回组合、重复解析/内存分配、共同初始化/诊断路径。本轮只验证第一项中的一次状态/标的读取合并，其余变量保持原函数。

实际红反馈：

```sh
ASSEMBLY_JOIN_BASELINE=1 node --test --test-name-pattern='joined assembly query budget' tests/market-assembly-join.test.mjs
```

原路径失败于`7 !== 6`。候选随后通过预算及等价检查。这是SDK/SQL反馈，**不是本机复现云端CPU红绿**；云端填充组装29/19/19ms和control12ms仍是有效未修复证据。按诊断流程，本轮不宣称完成云CPU最小化或修复。

## 候选接缝

`assembly-join.mjs`继续调用原`diagnosticEvidenceStep`及原`assembleDiagnosticUpload`，不复制来源校验、内容解析、LIMIT 2选择或CAS。仅替换一个已知的作业查询：保持j.*、活跃版本/作业字段，按job、kind=instruments、ordinal=cursor、phase=assemble关联唯一当前标的。schema唯一约束防止多行放大。

查询返回的标的payload在每次调用的WeakMap中暂存，原assembler的那次标的读取从同一个作业对象获取缓存；绑定ID/cursor必须匹配且只能消费一次。其余SELECT与guard＋INSERT批量提交仍由原函数执行。缺少缓存字段拒绝继续，SQL NULL按缺失标的处理，文本`null`仍按原JSON解析处理。没有跨请求缓存、权限或校验放宽。

专属session优先、generic兜底、重复LIMIT 2、未选generic不解析、prices/actions完整保留、30000B组装上限、缺失输入、归属、到期、版本/游标冲突和提交回滚均保持。候选依赖已知SQL字符串作为临时诊断接缝；正式接入应建立显式job-reader接口，不能在原查询变化后默默使用缓存。

新运行入口`assembly-join-runtime.mjs`为本机受控比较专用，两模式使用同一模块图、请求限制、计量包装和原upload-runtime。LOCAL_DIAGNOSTICS、合成账户、POST/路径限制仍保留。原已执行入口、生产市场源、历史报告不改。

## 原生全流程

命令已执行一次，原生runtime在finally全部dispose，禁止外部fetch，仅127.0.0.1临时端口；报告使用wx拒覆盖：

```sh
node scripts/compare-assembly-join.mjs
```

7场景为generic5/generic50、单字段填充5、专属session5、重复专属session5、缺价格5、转义近请求上限5。每模式744次请求，共1488；同一场景两边HTTP状态、推进阶段、处理数、完整组装payload及最终结果相同，最终结果还与原`assessValuationEvidence`一致。原生另核对未上传完成、其他合成账户、完成后重复step、版本失效、真实流式请求超限及gt_*表为0。

| 本机原生全流程 | 原路径 | 合并查询 |
| --- | ---: | ---: |
| SDK调用 | 1940 | 1853 |
| SQL结果项 | 2732 | 2645 |
| 读取行 | 10723 | 10851 |
| 写入行 | 2436 | 2436 |
| 返回行数组UTF8 JSON B | 1282457 | 1286547 |

87个组装step（含阶段结束时的空标的/count分支）各少1次调用和SQL项。普通完整标的SDK7→6、SQL8→7，专属session6→5、SQL7→6。**调用少不等于扫描少**：原生组装读取6395→6400，其余阶段4328→4451，保留全部观测差异，不将同输入当成相同物理扫描或证明具体原因。

组装返回行JSON323130→323764（＋634B），其余959327→962783（＋3456B）。合并查询保留原job列并新增`assembly_payload`字段；非组装phase条件不匹配时也返回该NULL列，这是额外返回开销。候选只读一个当前标的，没有集中session/price/actions批体；本轮测的是每请求返回行JSON合计，**没有单SDK完整返回体、wire峰值或云CPU数据**。

因此候选只通过等价与调用数减少门禁，未通过读/返回成本改善证明。未来如做云对照，须限定组装阶段并保留共同control，检查真实CPU、峰值与读取开销，不能把它直接接入正式日终全流程。

## 检查与归档

7项SQLite定向测试通过，覆盖预算、generic/specific/重复/填充/null完整payload、所选与未选坏JSON、缺失、CAS、归属/到期、读取失败/缺列、原子提交回滚；2项原生归档检查通过，核验全部来源hash、负面读/字节数据和原执行源冻结。原生完整执行器单独实跑一次，不重复用于计时。

```sh
node --test tests/market-assembly-join.test.mjs tests/market-assembly-join-evidence.test.mjs
```

`market-assembly-join-local-v0.3.6.json`只保存数值、完整结果/组装内容hash及11执行源hash，不保存合成记录、UUID、真实数据或凭据。检查摘要另保存测试源和输入hash。全后端回归、云CPU、冷启动、根因、真实日终和迁移未在本轮完成；前端v1.16.0/main、原Worker/Cron0与真实账本保持。

下一步准备仅组装＋共同控制组的小规模独立云对照，确认候选是否值得继续；新命名空间与有界请求不可复用03。若CPU仍超线，回到独立解析/内存和共同路径测量，不继续叠加批读微优化。
