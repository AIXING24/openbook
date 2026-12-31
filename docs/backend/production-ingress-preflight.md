# GainTrace 正式入口部署前预检

本机预检基线为后端分支 `2047d4a`。结果为 **发布预检未放行**。本次只查询公开 HTTPS 和 Cloudflare 元数据，本机流程使用模拟 Kinde 与临时合成 D1。

## 入口和绑定草案

| 配置 | 草案值 | 核对结果 |
| --- | --- | --- |
| 正式前端 HTTPS 与 CORS 来源 | 页面 `https://aixing24.github.io/openbook/`；来源 `https://aixing24.github.io` | HTTPS 返回 200。CORS 配置只放来源，登录回跳使用完整页面地址。 |
| 正式 API | 拟用独立 Pages 项目 `gaintrace-ledger-api`，对应 `https://gaintrace-ledger-api.pages.dev` | 当前账户没有此项目，HTTPS 请求未获得响应，因此域名是建议值。已有 Pages 是测试项目。 |
| Kinde 登录回调 | `https://gaintrace-ledger-api.pages.dev/auth/kinde/callback`；应用回跳拟用 `https://aixing24.github.io/openbook/` | 当前已知 Kinde 租户的公开发现文档返回 200，声明支持 S256。正式应用的 Client ID、回调登记和退出回跳仍未确认。 [Kinde 回调配置](https://docs.kinde.com/get-started/connect/callback-urls/) |
| 正式 D1 | 账本 API 的 `DB`、日终 Worker 的 `DB`、观察数据源的 `OBSERVATION_DB` 使用同一个正式 UUID | 当前 Cloudflare 账户一致，唯一可见的 D1 是原验证库。正式 D1 UUID 和账本归属键保持空值。本机用同一份合成 D1 核验了三条连接。 [Cloudflare Pages D1 绑定](https://developers.cloudflare.com/pages/functions/bindings/) |

具体字段见 [配置草案](../../backend/ops/production-ingress.example.json)。`ledgerApi.account`、`eodWorker.account`、`US_EOD_ACCOUNT` 和 `EOD_OBSERVER_SCOPE.account` 使用同一正式账本归属键。日志用的 `EOD_LOG_ACCOUNT` 单独指向 Cloudflare 账号。草案不含邮箱、令牌、实际账本归属键或数据库 UUID。

## 合成账本结果

定向回归 **27/27**。合成页面及 Workerd 用现有测试入口验证了登录、备份核对后导入、断网同步与提交回执丢失重试、历史读取和切回本地。恢复前后交易无遗漏或重复。观察数据源在同一 D1 中以已登录用户的合成归属键读到迁移的旧快照；日终开关为 0、Cron 为空，手动调用本机处理函数返回停用，检查点和发布计数均无变化。

Kinde 认证适配器在模拟的双 HTTPS 来源下，能将登录结果送回指定的 `/openbook/` 页面。但实际测试 Pages 包装层只接受自己的来源。正式前端来源的会话预检返回 403，账本预检返回 401，且两者都没有允许该来源的 CORS 响应。模拟登录成功后，测试包装层仍回到 `/auth/test`。这就是现行代码不能直接接正式前端的原因。

## 发布预检仍在拦截的事项

1. 实现并验收正式 HTTPS 账本入口，接通正式前端来源的会话和账本跨域请求，保留用户认证与固定回跳。锁定正式发布提交。
2. 确认正式 Pages 域名和 Kinde 应用，再核对精确的登录回调、退出回跳及 Client ID。现有测试应用设置未改。
3. 批准专用正式 D1 和账本归属键，核对三个组件的绑定 UUID，另外核对日历、标的映射、备份和恢复证据。
4. 正式告警及停机演练仍属于后续阶段。此项继续保持未验收。

从后端仓库根目录复跑实际草案的发布预检。基于当前缺项，预期退出码为 1。

```sh
node backend/ops/production-release.mjs preflight \
  backend/ops/production-ingress.example.json \
  backend/wrangler.us-eod.example.json
```

未部署、未切 Live、未发送邮件或开启正式 Cron，未访问真实账本或历史快照数据。

## 真实交易格式本机验收

- 正式账本 API 的导入、新增和编辑使用现有交易字段校验。正式入口仍从 Kinde 会话取得账本归属，验证用入口仍只接收合成测试格式。
- 用模拟 Kinde 和临时 D1，导入按实际交易格式构造的 A 股、美股混合备份。确认交易及旧快照可读，编辑断网后可重试，提交回执丢失时只写入一次。回滚备份带回已同步交易和待同步编辑，重复导出结果一致。两套合成账户的读写保持隔离。正式 Pages 本机打包通过。
- 后端全量并行回归 608/620 通过。12 项因本机回环端口连接失败或日终测试进程停滞未通过。串行复跑覆盖这 12 项及相关用例，共 **51/51** 通过。
- 正式账本归属和 iPhone Safari 正式登录仍待核验。API 认证保持停用，未部署、切 Kinde Live、发邮件、开启正式 Cron 或改动历史快照和真实账本。 [iPhone Safari 验收清单](production-login-iphone-safari-checklist.md)

串行复跑命令从后端仓库根目录执行。

```sh
cd backend
node --test --test-concurrency=1 --test-timeout=25000 \
  tests/production-ledger-worker.test.mjs tests/ledger-link.test.mjs \
  tests/kinde-auth.test.mjs tests/kinde-pages.test.mjs tests/kinde-workerd.test.mjs \
  tests/phase-round2-workerd.test.mjs tests/phase-round3-workerd.test.mjs \
  tests/us-eod.test.mjs tests/version-hash-06.test.mjs tests/version-hash-cloud-06.test.mjs
```
