# 组装对照05上传API链路准备 v0.3.6

04在Worker上传后的子域状态查询10007中止，已独立清理，0客户端请求；原失败报告保留且不复跑。05保持1Worker/1D1、30分钟secret、Cron0、26客户端尝试、12job/332行、同模块图交错的control/baseline/joined普通填充三轮，仅替换部署操作链路。

Worker入口与业务变量仍是原组装函数和已验证的合并查询。部署端改用官方Wrangler `deploy --dry-run --outfile`生成完整multipart，校验UTF8、2MB上限、主模块、允许part、兼容日期、全部变量、D1及版本元数据绑定；产物不含secret。通过HTTPS旧版scripts PUT上传，再显式POST配置workers.dev=true/preview=false，PUT设置30分钟测试secret。随后仍须独立核对云绑定、100%当前版本及4次就绪；不因上传成功就放行seed或业务。

上传/路由/secret严格限定新Worker `gaintrace-phase-controls-05`和已有账户，PUT传输只允许该脚本与其secret端点。认证仅stdin，HTTPS不关闭TLS，不改OAuth范围、套餐、main或真实账本。临时构建目录与私文件均独立清理，CLI失败仍走原生命周期清理。

本机25纯/模型检查＋1原生Workerd/D1完整26请求＋1真实curl上传字节回环检查，共27项通过。原生12提交/18槽位与旧预期一致，runtime dispose，11控制面故障模型保护原资源；官方multipart经实际curl stdin传输后SHA256及字节完全相同，接缝只使用127.0.0.1合成HTTP，不是Cloudflare请求。编译通过，原04和join执行源保持。

上传适配检查覆盖错D1/namespace/main/额外part/嵌入secret、上传或路由失败、错Worker/release、PUT越界；失败不配置后续路由或当成就绪。真实Cloudflare v1 API接受度和CPU仍待本轮验证，不能把本机模型当云端成功。

```sh
cd backend
node scripts/cloud-assembly-query-05.mjs all --confirm-scope=market-phase-controls-05
```

仍按用户持续授权的模拟排查及沙箱审批推进。完成/失败均独立清理，新云结果另归档；管理API与D1准备/审计另计，26只计客户端。未完成的04预算不复用，未证明旧10007根因为传播或权限，不请求扩大权限来试错。
