# 新轮次诊断执行器接入与本机验收 v0.3.6

2026-12-10更新：用户确认后已执行本轮，首笔HTTP401后停止，1尝试/0业务提交；临时Worker/D1及私会话已独立清理。02已消耗，不重跑或补39次；实际CPU、失败及成本见[本轮云记录](phase-round2-cloud-v0.3.6.md)。以下文字保留12-03准备时点，不能作为当前未执行状态。

2026-12-03接续[本机失败分类](phase-transport-diagnostics-local-v0.3.6.md)。新轮次执行器、目标绑定、失败分类和独立清理已完成本机接入；**没有创建Cloudflare资源、读取CLI凭据或发送云端探针。新云范围尚未获得授权。**

## 拟执行范围

- namespace `market-phase-controls-02`，仅 `gaintrace-phase-controls-02` Worker和 `gaintrace-phase-controls-db-02` D1各1个；同名资源存在或有消耗记录时停止，不接管或复跑。
- 仍为36个有效slot＋4个边界，最多40次客户端尝试，失败也计数；串行、不重试、不跳转。密钥有效期30分钟，Cron0，18合成job/1024行，不调用真实行情、不使用真实账本。
- 管理API、种子、对账、DNS/日志/CPU读取和清理不算40个Worker探针，但需另计读写和成本；不是账号总体费用承诺。
- 完成或失败后删除本轮Worker、D1及随Worker删除的测试密钥，清理本机会话/配置；清理失败保留真实残留及所有权信息，不能宣布成功。硬中断可使用受控恢复清理，不恢复业务slot或重试旧预算。

本轮没有向Cloudflare核对实际同名资源是否可用；上面是拟定名称，不是已占有/已部署状态。旧`market-phase-controls-01`及剩余38次仍不可使用。

## 接入方式

新增 `phase-round2-plan.mjs`、`phase-round2-entry.mjs`、`phase-round2-transport.mjs`、`phase-round2-engine.mjs`及CLI `scripts/cloud-phase-round2.mjs`，原文件均保留。

新的Worker外层仅接受02 namespace，再将内部namespace标记适配给原已验收handler；旧prefix被外层拒绝，原Bearer/时间/请求/DB检查仍执行，外部env不被修改。只复用原合成业务逻辑，不改变原SQL、记录校验、原子提交或吞掉异常，也不把这一层适配当CPU优化。

新HTTP传输固定02 hostname和路由，凭据仅STDIN。既有诊断解析器在真实执行器请求接缝使用：HTTP状态、curl退出码、正文/元数据/协议分类分开保留；200＋非零退出也失败。curl不重试、不跟随跳转、不绕TLS；任意目标、重复header、控制字符和未知配置指令被拒绝。

执行器实际调用既有计数器的诊断钩子，计数先持久化再发送，40和过期检查不变。失败后尽量保存部分audit/CPU证据，再进入独立清理；不会因收集不到观测数据再发业务请求。开始时间捕获一次，expiresAt精确为start＋30分钟，避免两个时钟读取使允许时长越界。

根失败阶段、资源清理阶段、报告保存阶段分开保留。清理操作与清理报告写入分离：报告文件写失败不能把已完成的物理删除改称删除失败；failure会携带已知cleanupResult。私有文件须为本轮普通文件/0600，并匹配Token和起始时间，不覆盖/删除另一轮会话。

## 可执行但尚未授权

实际云命令会先检查明确范围参数，缺少/错误参数时在读取配置和凭据前停止：

```sh
node scripts/cloud-phase-round2.mjs all --confirm-scope=market-phase-controls-02
node scripts/cloud-phase-round2.mjs cleanup --confirm-scope=market-phase-controls-02
```

**本轮没有执行这两个命令。** CLI参数是防误操作约束，不替代用户的新范围授权。官方凭据、CA验证、实际同名资源/原配置检查均只在授权后的真实运行阶段使用；不新增OAuth权限、付款、套餐或真实行情secret。

## 本机验收证据

本机模型与原生Workerd/D1都通过新02 Worker、请求STDIN/回调、分类器、计数器、种子、真实业务函数、提交对账及清理调用链；不是只孤立测试解析器。模型使用合成读写元数据，原生使用真实本机D1元数据，但两者的控制面/部署/GraphQL均为模拟，不能当Cloudflare成本或CPU验收。

覆盖9种模型流程：成功、第二笔HTML502、第二笔200＋curl92、部分部署失败、创建响应丢失、清理失败、清理报告写失败、过期、同名资源已存在。HTML502在第2尝试保留状态并停止；200＋92也停止，但可能已有服务端slot效果；清理失败不删除私有恢复信息，同名资源不被接管，原资源不被删除。

原生本机成功流程40次请求，验证18个业务提交与原算法一致、36个slot一次性消费、原对象受保护、临时runtime dispose；没有真实curl/Cloudflare传输。报告 `backend/phase-round2-preparation-local-v0.3.6.json` 已一次生成，`wx`拒覆盖；保留13个所选源SHA，原已执行Controller/Worker/诊断及历史报告SHA仍匹配。不宣称全部传递依赖或全局网络可靠性。

新增14项纯/模型检查，连同既有86共100项定向通过；另1项新本机Workerd/D1全流程通过，合计101项定向检查。非全后端回归、未复现昨天第二笔、未测云CPU/冷isolate，也不放行Free、真实日终或正式迁移。

```sh
node --test tests/phase-round2.test.mjs
node --test tests/phase-round2-workerd.test.mjs
```

原生本机仅监听127.0.0.1，fetchMock禁用外网；验收生成器 `node scripts/rehearse-phase-round2.mjs` 已运行一次，不重写报告。公共记录不保存原请求/响应、邮箱、Token或真实账本；模型私会话仅内存，成功后移除。

## 下一步

本机接入阶段可收口。用户确认上面的02资源、最多40次探针、30分钟密钥和独立清理范围后，才运行云端。实际CPU/读写/完成时效仍须从新的真实观测核定；任何失败都按新分类保存，不以本机通过代替云端通过。
