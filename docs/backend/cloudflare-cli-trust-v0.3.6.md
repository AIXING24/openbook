# Cloudflare CLI 证书信任修复 v0.3.6

日期：2026-12-01。仅本机部署工具，不改变Worker运行时代码、生产算法、原Cron或任何付费计划。

## 已复现

用户亲自在官方页面允许后，Wrangler在交换授权码时退出1：`UNABLE_TO_GET_ISSUER_CERT_LOCALLY`，目标为 `https://dash.cloudflare.com/oauth2/token`。这是TLS链校验失败，不是验证码、账号或允许操作错误。旧CLI已经退出，不重放或保存旧一次性授权码。

独立无凭据GET复现相同错误：Node v25.9.0默认CA及`--use-system-ca`均失败，macOS curl保持正常证书校验可返回HTTP404。此404不是登录成功，只证明该无凭据GET已通过TLS并收到HTTP响应。Node默认CA145条；沙箱外系统CA7条，单纯启用系统CA仍不足以验证该连接。没有由此猜测具体公司代理、网络拦截或账号权限故障。

macOS官方`security verify-cert -p ssl -s dash.cloudflare.com -P ...`成功构建3条证书链；验证主机名与系统信任，不添加未知下载证书到系统。没有读取私钥、Keychain密码、OAuth码或令牌。

## 最小修复

新增 `backend/scripts/with-cloudflare-trust.mjs`，只允许 `probe`、官方Wrangler `login`、既定 `validate-state-ab` 三种固定子命令，不接受任意eval/部署参数。

1. 对 `dash.cloudflare.com` 与 `api.cloudflare.com` 使用macOS SSL策略验证，命令失败直接停止；检查证书叶子主机名、CA属性、逐层签名及自签根。
2. 仅取系统CA和已验证链中的CA，排除站点叶子证书，按指纹去重。不把未经OS验证的网络证书当信任源。
3. 在本机临时0700目录生成0600公共CA文件，只通过子进程 `NODE_EXTRA_CA_CERTS` 补充Node可信链。官方Wrangler及其子进程继承该环境；父进程/全局环境和系统信任不变。
4. 子命令成功或异常结束都删除本轮临时目录；CA不进仓库，不是永久安装。拒绝`NODE_TLS_REJECT_UNAUTHORIZED=0`，不使用`-k`或`--insecure`。

这是macOS本机工具，依赖官方security工具与当前系统可信策略，不声称在其他系统或网络通用。不是对Cloudflare Worker侧TLS、证书或10ms CPU限制的修改。

## 已验证与后续

- 4项本机测试通过：固定命令白名单、无效链/未知主机/CA冒充叶子拒绝、临时文件权限/环境隔离、成功与失败清理、关闭TLS时在OS读取前拒绝。没有将这些测试当真实OAuth登录成功。
- 原报错确切地址和官方API无凭据GET，在临时可信CA子进程内均通过TLS并返回HTTP404；临时CA已清理。同一默认Node路径此前为证书错误，形成红/绿反馈，不用HTTP时间代替CPU。
- 上述修复验证结束时，真实OAuth流程仍未完成，且没有新Worker/D1/secret/测试会话或Worker业务请求；这些是当时的证据边界，不回写为云验收。
- 既有 `market-evidence.mjs`、`market-validation.mjs` SHA与此前相同，main和正式App未改。旧CPU超线/缺样仍有效，免费预算未通过。

在 `backend/` 下执行 `node scripts/with-cloudflare-trust.mjs probe` 复测；准备好在浏览器确认后执行 `node scripts/with-cloudflare-trust.mjs login`，必须由用户亲自允许。云测 `validate-state-ab` 另按固定隔离资源、最多2000合成请求/一小时、finally清理的既有方案审批，不能以证书修复作为新的生产部署授权。

## 后续真实登录

2026-12-01用户在新一轮官方页面亲自允许后，同一可信CA包装下的Wrangler明确输出 `Successfully logged in.` 并退出0。旧失效授权页不复用，也不需要重新注册、重新发送验证码或再次授权。

随后跳转的 `welcome.developers.workers.dev/wrangler-oauth-consent-granted` 是授权后的欢迎页。用户当前网络打不开该页，但CLI已完成授权码交换；欢迎页可达性不能推翻命令行成功，也不代表业务API或手机后端访问失败。有界隔离云批次已另获审批并开始实际请求；CPU、D1和清理结论以独立云报告为准，不从登录成功推断免费预算通过。
