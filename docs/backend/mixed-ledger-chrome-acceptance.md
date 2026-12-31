# 混合账本同步的本机 Chrome 验收

使用已发布前端 `67df5cc` 的本机验收构建，搭配本机 Workerd、内存 D1、合成登录会话和含一份旧快照的 A 股与美股备份。

| 场景 | 实测结果 |
| --- | --- |
| 备份核对 | 确认前显示两笔交易、两只持仓的股数和成本以及一份旧快照。确认后才启用同步。 |
| 关闭编辑页 | 第二页原为只读。关闭原编辑页后，第二页成功接管。 |
| 浏览器后退 | Chrome 标记为 `back_forward` 重新载入，旧页仍只读。触发恢复网络前后，操作提交尝试数均为 3，无新增请求。 |
| 切回本地 | D1 保持 3 笔交易，回滚后的本地账本为 4 笔，已同步 A 股与待同步美股编辑各一笔。逐项比较回滚前后 4 个交易 ID 与旧快照，完全一致。 |

本轮 Chrome 没有命中往返缓存，模拟浏览器回归另覆盖缓存恢复的旧页。既有后端定向回归 22 项通过，发布前端回归 40 项通过。测试没有访问真实账本或正式历史快照，服务已关闭。

在项目根目录运行 `node --test backend/tests/kinde-workerd.test.mjs backend/tests/client-sync.test.mjs backend/tests/ledger-link.test.mjs` 可运行本机回归。使用 `node backend/scripts/build-local-frontend-sync.mjs <输出文件>` 可生成隔离验收构建。
