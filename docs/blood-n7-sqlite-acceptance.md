# N7 SQLite 升级与回滚验收

**阻断上线。** 在 `blood-migration-guide` 的 `3b631664` 上，候选 Node Host 已确认的写入在自动回滚时丢失。即使两代使用相同 schema，也违反了 [C.3](blood-n0-contracts.md#c3-n7-数据库切换与降级回滚不变量)。本次只增加验收，未修改回滚逻辑。

## 复现

在仓库根目录用已安装依赖的 Node 24 运行。以下命令只使用临时 HOME、本地 Git 仓库和回环地址。Blood 探针另需仓库指定的离线工具链。

```sh
(
  set -eu
  root=$(mktemp -d)
  trap 'rm -rf "$root"' EXIT
  export HOME="$root" TMPDIR="$root" USERPROFILE="$root"
  export XDG_CONFIG_HOME="$root/config" XDG_CACHE_HOME="$root/cache" XDG_DATA_HOME="$root/data"
  export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file
  node node_modules/vitest/vitest.mjs run apps/host/test/n7-sqlite-migrations.test.ts
  (cd apps/host && node --import tsx test/n7-sqlite-rollback.ts)
)
```

[监督进程验收](../apps/host/test/n7-sqlite-rollback.ts)独立执行，当前退出码为 1。它复用 [upgrade-lab](../apps/host/test/upgrade-lab.ts) 的本地提交和 pnpm 替身。安装和构建为夹具，两个提交运行同一工作树的 [Host 入口](../apps/host/src/main.ts)。监督进程、WebSocket、SQLite、进程退出与恢复均走真实路径。

## Linux x64 实测

1. 旧 Host 经客户端创建 `Before`，发起升级。进入 `verifying` 后旧 PID 已退出，备份仅含 `Before`，只读检查 `quick_check` 与 `foreign_key_check` 均通过。
2. 按 `/version` 确认候选提交。客户端创建 `During` 成功，独立只读连接看到 `[Before, During]`。确认仍处于验证期并核对进程的临时数据目录后，向候选 PID 发送 `SIGKILL`。
3. 监督进程报告 `rolled-back`，失败阶段为 `verifying`，候选 PID 已退出。再次写入前库中只有 `[Before]`。旧提交恢复后创建 `Recovered` 成功，库中为 `[Before, Recovered]`。验收要求两次检查都保留 `During`。

[supervisor.mjs](../apps/host/supervisor.mjs) 的 `restart` 在回退时只要存在备份就调用 `restoreDatabase`，覆盖主库并删除 WAL、SHM，未核对备份之后的提交。原有 [upgrade-supervisor](../apps/host/test/upgrade-supervisor.test.ts) 覆盖候选进程退出和恢复版本，未在验证期提交新记录。

## C.3 的其他证据与缺口

- [磁盘迁移测试](../apps/host/test/n7-sqlite-migrations.test.ts)通过两例。用 [db.ts](../apps/host/src/db.ts) 加载真实迁移至 0083，再升级至 0084。升级前后各经 [SessionStore.append](../apps/host/src/sessions/store.ts) 提交一轮，重开核对逐条 SHA-256、外键、转录、游标、计费基线和两笔用量。另一例篡改共享迁移 0025 的输入，再给 0084 注入重建外键错误，验证拒绝、失败事务回滚和重开重试。迁移逐条提交，未证明多条迁移整体回滚。
- 在同样隔离的环境运行 `node scripts/native.mjs server:probe sqlite`，SQLite 3.34.1 返回 `committed=2/2 reopened=2/2 upgrade_rollback_v1=3`。[探针](../native/server/probe.blood)使用示例表。当前 [Blood 入口](../native/server/main.blood)没有接管产品库的 Host 启动路径，无法执行真实跨引擎切换、迁移失败拒绝发布、在途会话排空与提交位置核对。
- [Node Host](../apps/host/src/host.ts) 的普通实例对 `host.lock` 持共享锁，Devbox 才取独占锁。上述 PID 检查仅覆盖本次监督进程交接，无法证明全程互斥或排除独立写者。
- 未发现不兼容 schema 的显式降级或转换入口，无法验收旧二进制读取转换后数据、核对新增记录与提交位置。未测 macOS、签名包或真实发布升级。补齐后须按[迁移手册](blood-server-migration.md#native-acceptance)复验。
