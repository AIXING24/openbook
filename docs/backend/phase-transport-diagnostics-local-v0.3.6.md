# 传输失败分类与阶段保留：本机候选 v0.3.6

2026-12-03接续[中止的阶段云测](phase-probe-cloud-v0.3.6.md)，仅补本机采集缺口。新增Node侧传输解析和客户端/生命周期钩子，不修改已执行Controller、Worker、冻结算法或历史报告；**没有新的Cloudflare/行情请求、云资源、授权或部署，也没有查明昨天第二笔的具体原因。**

## 已复现的是信息丢失，不是原云故障

先从已归档Controller提取原解析语句，其源码SHA必须匹配deployment。以固定非JSON HTTP502样例运行：

```sh
PHASE_TRANSPORT_REFERENCE=legacy node --test --test-name-pattern='non-JSON HTTP failure retains status' tests/phase-transport-observability.test.mjs
```

实跑结果：1失败，`null !== 502`。原路径先解析响应JSON，异常时HTTP状态尚未交给调用方；取出并保留状态的候选随后在同类样例通过。这个最小反馈锁定的是采集缺口，不能由它断言昨天收到502、TLS错误或CPU超限。没有历史原始错误，且旧namespace已消耗，因此不重跑原云请求来猜原因，也不把该离线红绿环冒称云故障修复。

三个独立判定信号：非JSON已知HTTP必须保留状态；子进程非零退出必须保留退出码且不能被HTTP200掩盖；业务失败后清理成功必须保留原失败阶段，而不是改写为cleanup。

## 新接口及记录

`phase-transport-diagnostics.mjs`增加固定write-out分隔标记，先读HTTP/时间，再独立解析响应体和DB元数据。记录闭合枚举、字节数、HTTP状态、curl数值退出码、有限进程码/信号及头部存在布尔；不保存stderr内容、原响应、URL/IP、Cookie、令牌或任意错误message，亦不对原响应做可能泄露低熵私密值的摘要。

| 类别 | 保存的区别 | 不作的推断 |
| --- | --- | --- |
| DNS/连接/curl超时 | 6/7/28等报告的curl退出码 | 不猜是哪段网络/哪个运营商 |
| TLS/证书 | 35/60等报告码 | 不猜具体根证书或安装证书 |
| 接收/HTTP2 | 56/92等报告码，并保留可读HTTP | 不因HTTP200就当请求完全成功 |
| 进程启动/输出上限/终止 | 允许名单码、信号、字节数 | SIGTERM不自动等于超时 |
| 非预期HTTP状态 | 先保留502/500等状态，再标记体是否JSON | 不把非JSON响应称为CPU超线 |
| 正文/元数据/协议解析 | 分开标记JSON、UTF8、计量shape及完整性 | 不把它们全部归为连接失败 |

`phase-client-diagnostics.mjs`包装而非复制现有40次计数器和finally生命周期。失败分类与HTTP先进入计数器的失败记录；网络中断即使伴随HTTP200/合法正文也仍停止，不重试。根失败阶段、清理阶段、报告保存阶段分开记录；清理成功不会覆盖原根阶段，报告保存失败也不等同于资源删除失败。

默认curl仍固定HTTPS、30秒网络/35秒子进程上限、2MB输出界限，密钥仅经stdin配置，不进argv；拒绝未知配置指令、重复/任意header、其它目标、重试、重定向或TLS绕过。安全DTO严格白名单，未知错误只记录invocation-exception；所有候选错误均保留`rootCauseEstablished=false`。

这两个模块是**本机Node侧钩子**，不是Worker业务模块。默认目标绑定沿用历史测试名作为离线接口约束，不能据此恢复已消耗轮次；新namespace及执行器目标绑定/接入还未实施。当前旧云Controller仍原样保留，新钩子只在离线计数器/生命周期接缝验收中调用。

## 验收与归档

本机报告 `backend/phase-transport-diagnostics-local-v0.3.6.json` 已一次生成，`wx`拒覆盖。16类合成样例、3个真实Node子进程模拟curl输出/退出、40次完整离线计数器及1次失败停止均通过。子进程为本仓库fixture，不是curl真的遇到HTTP2/TLS故障；它验证callback/stdin/Buffer和错误保留接缝，不验证网络可靠性。

```sh
node --test tests/phase-transport-observability.test.mjs
```

新增15项定向检查：状态保留、退出码、UTF8/截断、元数据白名单、配置安全、真实子进程流、失败不重试、40预算/过期、根阶段/清理/报告错误区分及不可变来源。连同既有71项，共**86项定向通过**，非全后端回归，也未再跑原生Workerd或云业务。

报告保存11项所选源码/历史来源SHA，不宣称全部传递依赖摘要；所有已执行Controller及部署算法SHA仍匹配旧证据。原真实账本、前端、main、Cron、既有认证配置未改，未读取CLI凭据或新建账号。

## 下一步

本机可观测性补全已完成，但新云执行器接入和复测未完成。下一阶段先准备新目标的受控执行器，接入新解析器及失败阶段钩子，再做本机预算/异常清理验收；实际云测试仍需新的namespace、请求上限和清理范围授权。不修改/补写昨天第二笔记录，也不复用旧轮次或剩余38次预算。

历史第二笔原因、云CPU根因、Free、真实日终与正式迁移继续为未通过。
