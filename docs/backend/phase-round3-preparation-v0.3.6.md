# 业务阶段接入就绪门禁 v0.3.6

2026-12-10实际云执行已完成：4就绪＋40阶段/边界均符合预期、18提交一致，最终官方CPU44/44、峰值29.372ms超过10ms；逐调用REST403，归因未完成。独立清理全部临时资源和私文件、原Cron0保持。见[第三轮云结果](phase-round3-cloud-v0.3.6.md)。以下保留执行前准备记录。

本轮接续鉴权就绪云验收，准备`market-phase-controls-03`：1临时Worker `gaintrace-phase-controls-03`、1独立D1 `gaintrace-phase-controls-db-03`、30分钟密钥、Cron0、最多44个客户端请求（4就绪＋原36有效阶段＋4边界），不重试。原01、02及auth-readiness-01不复用；正式应用和真实账本不接入。

## 接入顺序

创建空D1并部署带版本元数据的Worker；四个固定就绪观测验证实际命中版本及鉴权，最后两次同时通过才写入18合成job/1024行。随后执行原上传/组装/标的校验及控制组，审计18个提交、36个消费槽位、释放锁和gt_*为0；成功/失败均独立清理。

`stage-cloud-engine`复用原阶段函数、计数器和生命周期诊断，保留新的总预算与就绪/业务分段计数。入口按已知字段直接读取绑定，再映射到原handler要求的内部命名空间；原SQL、候选校验和历史执行源不修改。每次响应带实际版本hash，并通过固定`X-Run-Attempt`生成对应平台调用的应用标记。

业务测量含共同准入/释放、鉴权、版本hash和日志开销；不能相减推导纯算法CPU。四次就绪也不证明后续请求属于同一isolate或冷启动。

## CPU与读写

头部计量保留每阶段SDK次数、SQL结果项、读写行及返回行UTF8 JSON字节，不当作完整SDK/网络封套。GraphQL窗口包含就绪和业务共44请求；另用官方Workers Observability REST事件查询，通过平台`$metadata.requestId`关联CPU、固定客户端序号及业务计量。仅保存数值、枚举及ID哈希，不保存原日志/请求头/Token。

日志CPU为向下取整的ms；0合法，缺失不能补0，版本/Worker/计量冲突不能按时间猜配。现有OAuth对新查询的实际权限尚未验证，403保留未就绪而不扩权限。官方Free HTTP/Cron限额仍10ms，偶发超线成功属于平台flexibility，不能用来放宽预算。

## 本机证据

13纯/模型检查＋1原生Workerd/D1检查共14项通过；原生4就绪＋40阶段/边界、18提交一致、runtime dispose通过。11模型覆盖就绪错版本/缺密钥时不seed、传输失败停止、部署/清理/报告异常及原资源保护。模型控制面不是Cloudflare。

原生启动检查曾发现Node客户端断言被带入Worker加载路径，已分离服务端与客户端模块。Miniflare的Node侧与Worker侧version_metadata插件会分别生成UUID，本机控制面使用明确的合成版本绑定；不放宽真实版本校验。旧失败本机重放进程已关闭。

`phase-round3-preparation-local-v0.3.6.json`一次生成，wx拒覆盖，含原生/模型、dry-run编译及14所选来源hash。未测云CPU，Free仍未验收，旧02和auth-only所选源保持字节一致。

```sh
cd backend
node scripts/cloud-phase-round3.mjs all --confirm-scope=market-phase-controls-03
```

实际执行遵循用户已授权的模拟排查范围及沙箱审批，结果另行归档。管理API、种子、日志查询与清理另计，不算44个Worker客户端请求。硬中断只恢复清理，不恢复已消费请求。
