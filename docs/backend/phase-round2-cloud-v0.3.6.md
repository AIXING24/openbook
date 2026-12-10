# 第二轮阶段云验证：401中止与独立清理 v0.3.6

2026-12-10用户在确认范围后推进第二轮：`market-phase-controls-02`，一个临时Worker和一个独立D1，仅模拟数据，最多40次尝试、不重试，30分钟密钥，成功或失败均独立清理。实际采用8d7e621对应执行器，没有改动已执行源或正式账本。准备记录见[本机验收](phase-round2-preparation-v0.3.6.md)。

## 实际结果

- 云端目标为空、原配置及Cron0核验通过；18个合成job/1024行种子建立，临时Worker部署与绑定存在性检查通过。
- 2026-12-10 05:29:04 UTC（北京时间13:29:04）第1个普通control请求收到HTTP401；curl退出0，完整响应框架及JSON正文，传输402.519ms、客户端435ms。没有业务计量头。失败分类为`http-unexpected-status`，不是TLS、DNS或HTTP正文解析错误。
- 按规则仅1次尝试，0成功，后续39次不发送、不复用。审计：消费槽位0、业务提交0、lease已释放、gt_*表0。失败原因尚不能细分为密钥、时间窗口、部署传播或环境变量复制。
- 官方GraphQL前两次无调用，第3次观察到1次调用，峰值0.774ms、运行时错误0。HTTP401与运行时错误是不同维度；该调用没有执行目标业务阶段，不构成业务CPU、冷启动余量或免费额度验收。计数相同也不证明调用ID及完整日志覆盖。
- 05:31:19.922 UTC清理报告落盘：API核验临时Worker/D1删除、私有配置与会话删除、原配置/Cron0不变、failures为空。落盘时间不冒称具体每项API删除时间。CLI结束退出1是本轮业务验证失败，独立清理成功。

## 已观测读写与时效边界

| 环节 | SQL结果项 | D1读取行 | D1写入行 |
| --- | ---: | ---: | ---: |
| 管理API种子 | 118 | 53 | 3884 |
| 管理API审计 | 3 | 60 | 0 |
| 已知管理小计 | 121 | 113 | 3884 |

1024条合成输入不等于D1写行计量；上表保留官方meta。失败Worker请求没有返回D1计量，因此不填猜测值，也不将管理小计当账号完整账单。0.402519秒为该失败请求的HTTP传输时间，未开展业务全流程，不提供日终任务完成时效结论。

## 证据及验证

原始公开数值报告保留在`backend/market-phase-controls-02-{preflight,seed,deployment,dns,checks,audit,cpu-sample-1,cpu-sample-2,cpu-sample-3,cleanup,lifecycle,failure}-v0.3.6.json`。不含Token、Cookie、原响应正文或合成seed行。每份保留13项已执行来源hash；旧报告和旧执行器未修改。

`backend/market-phase-controls-02-summary-v0.3.6.json`通过独立汇总器读取11份相关输入，保留输入及汇总器hash；DNS报告单独保留。汇总器拒绝继续失败后的请求、混合本机证据/版本、跨Worker CPU、虚假清理或将CPU样本标成免费审批。

```sh
cd backend
node --test tests/phase-round2-cloud-summary.test.mjs
```

新增8项归档验证通过。生成命令`node scripts/summarize-phase-round2.mjs`已运行一次，输出使用wx，不覆盖既有结果。这不是原生Workerd回归或云业务验收。

## 下一步

先定位401鉴权分支并补齐部署生效/时间窗口/环境读取的安全诊断，再准备新的受控轮次；不重跑02或补39次。普通非枚举/继承属性的本机反例说明对象展开可能丢字段，但尚未证明Cloudflare当次env具有该结构，不能当云根因。

一次只读Cloudflare公开API Date头与本机同期UTC相差约0.25秒，仅降低当下主机整体时钟偏差的可能性，不证明05:29请求的Worker时钟。调用日志页面会话已过期，未重新登录；官方CLI认证仍可用，不需要重复授权CLI。Free、旧CPU峰值根因、真实日终、调度及正式迁移继续待验收。
