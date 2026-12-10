# 组装云对照04部署中止与清理 v0.3.6

2026-12-10执行04新受控范围，经沙箱审批开始1临时Worker/1D1、最多26客户端请求。实际D1创建成功，Wrangler上传Worker后在子域配置查询退出，尚未到secret设置、版本就绪、seed或业务阶段；客户端尝试0，不能从本轮估算CPU改善。

官方本机Wrangler日志显示上传信息存在，随后请求`/accounts/[account]/workers/workers/gaintrace-phase-controls-04`返回`10007`：“This Worker does not exist on your account.”。安装的官方CLI源码`getWorkerSubdomain`使用该端点，`subdomainDeploy`在上传后无条件查询它。已定位失败步骤，尚不能确定传播延迟、API兼容或其余外部原因，不据此要求新权限或反复登录。

首次finally清理报告complete=false：API删除后列表仍未确认目标资源消失，failures为空、原配置/Cron0保持，私会话保留。恢复仅执行cleanup，不重跑all；`market-phase-controls-04-recovery-1796893305331-cleanup-v0.3.6.json`独立核验Worker/D1均不存在、密钥/私session/config移除，原settingsHash/Cron0不变。列表早期差异的具体原因未证明。

04命名空间已消费，未用的26客户端预算不复用。原失败/cleanup/lifecycle/preflight报告全部保留，最终清理另记录，不把首次false改为true。0种子SQL/0业务请求，CPU、读写对照和Free10ms仍未验收，原前端/main/真实账本未改。

下一步仅本机验证替代部署链路：使用官方Wrangler生成的上传产物与官方Worker脚本API，独立处理版本、secret与子域；不把CLI失败直接认作部署成功，不跳过内容、绑定、鉴权就绪及清理。通过后才使用新命名空间继续26请求对照，不能重建04。
