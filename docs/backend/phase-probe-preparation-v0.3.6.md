# 小规模阶段云探针：本机准备 v0.3.6

后续状态：2026-12-02用户已明确授权并执行本轮，但第二次控制请求失败后中止，临时资源已清理，未完成业务阶段。见[实际云结果](phase-probe-cloud-v0.3.6.md)。以下保留准备时点。

2026-12-02接续[本机阶段控制](phase-local-controls-v0.3.6.md)。新入口、合成种子、一次性槽位及原生D1兼容性已在本机验证；**尚未部署或发送云端探针请求**。CPU根因、Free和真实迁移仍不放行。这不是新的生产实现，也没有修补历史冻结算法。

## 待授权范围

- 新namespace：`market-phase-controls-01`；仅创建 `gaintrace-phase-controls-01` Worker及 `gaintrace-phase-controls-db-01` D1，各1个。创建前检查同名资源与消耗记录；存在则停止，不接管/覆盖、不重跑旧namespace。
- 36个有效探针：固定包装、固定JSON解码、真实D1读取/解码、原上传、原组装、原标的校验六种模式，各普通/填充、各3次。另4次边界：无认证、错误路由、超长体、重复已消费槽位。客户端总尝试上限40，串行、不重试、不跟随跳转。
- 只使用18个合成业务job，不读取或迁移个人账本，不调用Massive/腾讯/汇率源，不使用真实行情密钥、Kinde、Zero Trust或付款页面。Worker没有Cron，临时随机访问密钥最多有效30分钟。
- provisioning、日志/指标只读查询、提交后D1对账和独立清理是管理操作，**不包含在40个Worker探针请求里**；其D1读写和存储仍须计入成本。40不是整个账号的流量限制或费用保证。
- 完成、失败或取消后删除本次Worker、D1及随Worker删除的临时密钥，并清理本机会话；需要保留的脱敏报告先保存。若清理失败，明确报告残留与资源ID，不能宣布完成。观测数据不可用时也清理，不靠多跑一轮补采样。

## 对照变量与界限

| 模式 | 固定输入 | 业务SDK / SQL | 可观察信号 |
| --- | --- | --- | --- |
| control | 无业务计算，普通/填充标签只作控制 | 0 / 0 | 共同包装及采样噪声 |
| json-result | 预构造1024 / 4096B JSON | 0 / 0 | 固定JSON解码和校验 |
| d1-result | 同样1024 / 4096B JSON从D1读取 | 1 / 1 | 真实单次D1结果处理 |
| upload | 原50标的流程actionChecks ordinal48 | 2 / 4 | 原上传哈希、校验、提交 |
| assemble | 原5标的流程cursor1 | 7 / 8 | 原组装读取、解析、提交 |
| instruments | 原5标的流程cursor2 | 5 / 6 | 原单标的校验与提交 |

上传输入编译为固定合成part，并与原打包器逐字段核对；不是从D1读取大part后再调用上传，避免把输入大小的控制变成额外DB返回大小。真实三阶段均采用原基线，不叠加两条读取或其它候选。seed保留完整阶段前状态，不造仅能应付几条查询的残缺记录；每slot独立job，执行后与未包装原函数的实际提交逐字段对照。

所有有效请求另有共同准入/释放开销：**2次SDK、5条SQL**。控制组亦经过该包装；共同写入/扫描不是各组完全相同，不能以control耗时相减求“纯业务CPU”。记录admission/business/release三个数据库计量段，但这些标签不是Cloudflare函数CPU分段。

## 一次性槽位和并发保护

请求体只能是固定probe与1—36序号，头部序号必须一致；不能由请求提供SQL、账户、job或模式。模式/大小/轮次由预先固定的序号表决定。1024 UTF8 B流式上限、认证、时间、namespace及路径均在DB准入前验证。

原子D1 batch获取全局执行锁、消费未用slot、切换该合成job的账本上下文，并释放未能消费slot的临时锁。成功消费后，不论业务成功或失败，slot都不可重跑；finally释放本次锁。另一请求不能释放已有锁或切换上下文。若运行时硬终止导致锁无法释放，本批停止并清理，不自动重置锁重试。

服务器硬限制的是**最多36个可消费业务slot**，不是总HTTP请求数：重复/错误请求仍可能触发准入开销；40总尝试上限由未来云端执行器落实。候选入口与本机演练已准备，部署/管理控制脚本和实际云端预算仍须在授权后按此范围实现、验收，不能把本机循环视为已部署的云客户端。

## 本机证据

新增 `phase-probe-plan.mjs`、`phase-probe-entry.mjs`、`phase-probe-preparation.mjs`及生成器。准备工具只在新空库创建diag表；发现已有gt/diag表便停止、不写入。原生Workerd外部网络禁用，监听仅127.0.0.1临时端口，finally dispose。

报告 `backend/market-phase-probe-preparation-v0.3.6.json`：模型及原生各36正常+4边界，均验证提交、SDK/SQL、一次性槽位和释放。合成seed共1024行、序列化JSON 464017B；这是种子文本大小，**不是D1实际存储、索引页或计费写行**。

原生D1业务返回行数组UTF8 JSON合计（普通/填充）：D1单读1044/4116B、上传1829/1829B、组装1745/5592B、标的校验1836/5683B。上传准入返回大小也相同；这些是重新序列化的行数组，不是云wire字节或完整SDK envelope。记录这些字节需要额外JSON stringify/UTF8编码，观察者开销包含在未来CPU里；所有模式共享模块初始化，首次样本不代表已证明冷isolate。

本机11项新定向检查与既有46项共**57项通过**；另原生40请求全流程已执行并归档。覆盖认证/大小/固定输入、重复slot、并发锁、业务失败释放、batch回滚、生产库拒绝、原提交相等与归档SHA。不宣称全后端回归、云CPU通过或已找根因。最初原生调用遇到Node/Undici Request品牌不兼容，已仅在本机适配层转换URL/headers/body并复验，未改云业务算法。

```sh
node --test tests/market-phase-probe.test.mjs tests/market-phase-local-controls.test.mjs tests/market-assembly-pair.test.mjs tests/market-pair-baseline-high-cpu-telemetry.test.mjs tests/market-pair-high-cpu-telemetry.test.mjs tests/market-pair-selected-telemetry.test.mjs tests/market-pair-ab-cloud-evidence.test.mjs tests/market-pair-ab-summary.test.mjs
node --test tests/market-phase-probe-workerd.test.mjs
```

生成器 `node scripts/rehearse-phase-probe.mjs` 已执行一次（需要本机监听权限），`wx`拒覆盖，存在先停止；不要重写归档。报告不保存原seed行、job/claim ID、邮箱、Cookie、令牌或真实数据，只存计数、计量、轮次、边界及来源SHA。被冻结的市场算法及旧归档哈希未变。

## 云端判定要求

获上述范围明确授权后才创建资源。先实现并检查40尝试、不重试及finally清理的控制器，再部署验证入口；云端必须另核对设置/Cron、seed成本、每条请求状态与提交结果、实际CPU及入口/SQL计量。日志/GraphQL只能按明确身份关联，不由同秒或组均值猜测单条CPU。

即使本批所有样本低于10ms，也只能给本批有限观测，不覆盖既有超线或证明生产长期安全。没有完整证据、清理核验及真实日终/来源验证，不批准免费额度或正式迁移。当前main、前端、原Worker/Cron与真实账本不变，未打开授权/付款页面。
