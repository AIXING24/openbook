# 组装查询有界云对照准备 v0.3.6

2026-12-10接续本机合并查询候选。准备新命名空间`market-phase-controls-04`：1临时Worker `gaintrace-phase-controls-04`、1独立D1 `gaintrace-phase-controls-db-04`、30分钟随机密钥、Cron0、不重试，最多26客户端尝试。仅模拟数据，原01/02/03与鉴权命名空间不复用，正式前端与真实账本不接入。

## 固定比较

4次鉴权/版本就绪观测先于种子写入，最后两次必须就绪且版本匹配。之后12个独立组装job、332行种子；每个job来自旧原路径已验证的5标的cursor1快照，只分别替换作业UUID与唯一upload_key，普通/填充payload及原提交预期保持。

18有效槽位：control、baseline、joined，各普通/填充3轮。正向、反向、轮转交错，候选和原版始终使用相同模块图、计量、准入和释放包装，单一变化为`joinedAssemblyStep`。真实原门禁、原assembler、来源/日期/FX校验、LIMIT2、大小限制与原CAS不改；一请求只推进一个标的。另4边界为401/400/400/409，共22业务/边界＋4就绪＝26。

控制组不做组装，但仍包含准入和释放；业务组的job上下文准入与control存在既有读写差异。模式标签、实际版本hash、`X-Run-Attempt`1—26、每阶段SDK/SQL结果项/读写/返回行JSON字节均记录。不能相减推算纯算法CPU，首次调用也不证明冷启动或同isolate。

## 执行与保护

新的执行器复用已验证的生命周期、版本就绪、传输分类与清理结构，以独立文件保留全部旧执行源码。空D1绑定部署后就绪通过才写种子。22次客户端尝试逐笔预登记，失败即停止；审计12原提交、18已消费槽位、锁释放与gt_*表为0。成功/失败均独立核验Worker/D1/密钥/本机私会话移除、原配置/Cron0保持；恢复入口只清理，不恢复已消费请求。

私有session/config命中仓库`*.local.json`忽略规则，0600保存。CLI确认范围错误时在读取凭据前拒绝；curl正文/凭据仅stdin、不跳转、不关闭TLS。目标主机04、sequence≤18和总序号≤26均固定。原API权限不扩大，Workers Observability REST403仍报告不可用；必要时使用已有控制台只读日志按平台ID关联，缺值不当0。

## 本机验收

13纯/模型检查＋1实际Workerd/D1完整重放通过，26原生请求、12原提交、18槽位、全部runtime dispose，11模型覆盖正常/错版本/缺secret/传输/部分创建/部署/清理/报告/过期/已有资源。Wrangler dry-run编译通过。模型控制面不是Cloudflare、原生低耗时也不是云10ms验收。

准备中发现克隆两个模式的同源job保留旧upload_key会撞唯一约束，已为12job分配固定独立key，实际SQLite种子及原生D1都通过。超限头部反例是同步拒绝，测试改用同步断言，不放宽26上限。

`assembly-cloud-preparation-local-v0.3.6.json`一次wx保存模型、原生、编译和16来源hash；旧第三轮和join原生源hash全部一致。独立客户端验证baseline7SDK/8SQL、joined6SDK/7SQL及control0/0，扫描差异保留，不强制读行相等。

归档空白检查发现新解析模块末尾多一个空行，已修整并生成独立`assembly-cloud-preparation-local-r2-v0.3.6.json`：最终仍13纯＋1原生/26请求/12提交与编译通过，17项当前来源hash匹配。首次报告不覆盖，唯一区别模块的原字节以`diagnostics/archive/assembly-transfer-analysis-preformat-v0.3.6.b64`保存，解码hash与首次报告对应；不以修整后的文件冒充第一次执行源。

最终末尾空行收口另保存`assembly-cloud-source-format-proof-v0.3.6.json`和r2解析模块Base64快照。当前模块与r2的全部非空源行完全一致，语法/空白检查通过；只有该模块的当前hash由格式证明连接到r2执行hash，其余来源不变。未为最后的空行再重复原生业务流程；真实CLI将记录最终执行字节。

```sh
cd backend
node scripts/cloud-assembly-query.mjs all --confirm-scope=market-phase-controls-04
```

实际执行按用户持续授权的模拟CPU排查范围及沙箱审批推进。管理API/种子/审计/日志查询和清理另计；26仅指Worker客户端请求。新云结果另归档，当前准备不能当CPU改善、Free、真实日终或迁移通过证明。
