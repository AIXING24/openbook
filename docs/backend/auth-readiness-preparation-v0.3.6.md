# 无数据库鉴权与部署就绪候选 v0.3.6

后续更新：本轮已完成实际8次云检查及独立清理，6合法观测200、缺鉴权头401、错误路由400。命名空间已消耗，不重跑；以下保留本机准备时点，实际边界见[云端验收](auth-readiness-cloud-v0.3.6.md)。

2026-12-10接续[第二轮401中止记录](phase-round2-cloud-v0.3.6.md)。本轮只做本机实现、模型、原生Workerd及dry-run编译；没有读取真实Cloudflare凭据、部署Worker或发出云探针。02执行源和报告继续保持不变，也没有认定历史401的具体根因。

## 已完成

- `phase-auth-status.mjs`直接读取六个已知字段，不依赖环境对象展开；保留模式、命名空间、版本标记、时钟/有效期、令牌格式和匹配的布尔结果。未知环境字段和字段原值不进入诊断。
- 新`phase-auth-entry.mjs`只接受固定模式/命名空间/版本标记及固定512B以内请求；没有D1、账本、用户认证或行情接口。它返回鉴权状态及已知字段的own/enumerable/readFailure计数，并以官方version_metadata绑定计算实际命中版本的SHA256，不返回原版本ID或密钥。
- `phase-auth-client.mjs`有六个不同序号的就绪观测及两个边界请求，计数先保存；传输/协议失败立即停止，不自动重试或恢复已消耗客户端。就绪观测中的结构正确401可记录为尚未就绪；它不算鉴权成功。
- 控制面取得部署列表中的当前100%版本哈希，客户端要求最后两个正常观测同时鉴权成功、版本匹配，才标记ready。即使authReady=true，没有预期版本或版本不匹配仍不通过；始终不宣称全网传播完成。
- 新云执行器/CLI已经接入部署、密钥、绑定/版本核验、计数、诊断与独立清理。所有权标记不匹配时不删除未知Worker；清理失败保留私有恢复信息，报告写入失败不改写物理删除事实。恢复清理使用独立带时间的报告名，不覆盖原失败记录。

## 拟云范围（尚未执行）

| 项目 | 范围 |
| --- | --- |
| 命名空间 | market-auth-readiness-01 |
| Worker | gaintrace-auth-readiness-01，临时1个 |
| 数据库 | 0个，不调用D1 API |
| Worker客户端请求 | 最多8次；6次就绪观测＋缺鉴权头/错误路由2次边界 |
| 六次观测偏移 | 0、5、15、30、60、90秒；不含部署准备时间 |
| 密钥 | 随机测试密钥，10分钟有效期 |
| 定时任务 | Cron0 |
| 清理 | 成功/失败后删除本轮Worker及随之删除的密钥，移除私有会话/配置，核验原配置不变 |

管理API、DNS解析及部署/密钥/清理不是上述8个Worker请求，也不等于账户总体费用承诺。客户端上限不是跨所有来源/全网的服务器计数器；该入口没有业务写入或可访问的数据库。不能复用02或其39剩余预算。

只使用现有官方Wrangler授权；Token保持内存/STDIN，临时文件0600，TLS使用已验证CA，不修改系统信任或忽略证书。DoH只查询固定新Worker主机名，临时--resolve保留原HTTPS主机验证，不修改系统DNS。

真实同名资源尚未核查，当前只是拟定名称。实际执行须在用户已授权的Cloudflare模拟排查范围内并通过沙箱审批；这份文档和CLI参数不能扩大为真实数据、正式应用或套餐变更。以上记录保留本机准备时点，后续云端结果单独归档。

## 本机验收

共24项新增定向检查：13项鉴权/客户端纯测试、10项生命周期模型测试及1项原生Workerd测试。原生测试为3个无D1实例、10次请求，禁外网且全部dispose；没有测云CPU。生命周期10模型涵盖成功、绑定逐步就绪、200+curl92、错版本、部分部署、已有目标、报告失败、过期、所有权不符及清理失败；控制面是模拟。

红色反馈入口已运行一次：

```sh
AUTH_READINESS_REFERENCE=legacy node --test --test-name-pattern='actual legacy wrapper' tests/phase-auth-readiness.test.mjs
```

旧代码在合成非枚举环境下401≠400；显式字段读取候选及非法条件保护通过。这只证明应用在该输入下的行为，不证明当次Cloudflare env不可枚举。

`phase-auth-readiness-local-v0.3.6.json`记录13纯+1原生、6814B dry-run bundle及7个所选源码hash；`phase-auth-cloud-local-v0.3.6-r2.json`记录格式修整后10模型、执行器所选来源hash及前一验收文件hash。原`phase-auth-cloud-local-v0.3.6.json`保留，对应8cdfcbe准备时点；其重放源及生成器按该Git版本核对。报告均一次生成、wx拒覆盖，不宣称全部传递依赖；旧02的13个来源hash仍匹配。

```sh
cd backend
node --test tests/phase-auth-readiness.test.mjs tests/phase-auth-cloud.test.mjs
node --test tests/phase-auth-readiness-workerd.test.mjs
```

## 后续执行入口

在新范围明确允许后，实际CLI可运行：

```sh
cd backend
node scripts/cloud-auth-readiness.mjs all --confirm-scope=market-auth-readiness-01
```

若发生硬中断且留有本轮私有恢复信息，只恢复清理，不恢复探针：

```sh
node scripts/cloud-auth-readiness.mjs cleanup --confirm-scope=market-auth-readiness-01
```

本轮没有执行这两个命令。下一步先用实际拒绝条件与命中版本缩小401原因，再准备原业务CPU复测；本机通过不放行Free、历史日终或正式迁移。
