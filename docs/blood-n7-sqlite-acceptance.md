# N7 SQLite 升级与回滚验收

**Node Host 同结构回滚通过，N7 仍未达到上线条件。** 旧监督进程在验证期回滚会丢掉客户端已确认的写入。现按 [C.3](blood-n0-contracts.md#c3-n7-数据库切换与降级回滚不变量) 保留当前数据库，仅在结构和迁移历史一致且完整性检查通过时自动重启旧 Host。详见[复盘 161](../postmortem/161-upgrade-rollback-lost-writes.md)。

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
  node node_modules/vitest/vitest.mjs run --no-cache apps/host/test/n7-sqlite-migrations.test.ts apps/host/test/upgrade-supervisor.test.ts
)
```

[监督进程测试](../apps/host/test/upgrade-supervisor.test.ts)复用 [upgrade-lab](../apps/host/test/upgrade-lab.ts) 的本地仓库和 pnpm 替身。安装与构建由夹具完成，两个提交运行同一工作树的 [Host 入口](../apps/host/src/main.ts)。监督进程、WebSocket、SQLite、进程退出与恢复均走真实路径。

## Linux x64 实测

Node 24.22.3 上两个测试文件共 12 项通过。将新回归测试放回 `ed6a9b04`，旧监督进程回滚后只剩 `Before`。

1. 客户端创建 `Before` 后发起升级。进入 `verifying`，确认旧进程退出、备份仅含 `Before`，并通过 `/version` 核对候选提交。
2. 客户端创建 `During` 后，独立连接读到两条记录。核对验证阶段及临时数据目录所属 PID 后发送 `SIGKILL`。
3. 同结构时回到旧提交，状态为 `rolled-back`。读回 `[Before, During]`，继续创建 `Recovered` 后三条记录齐全，备份不变。
4. 分别注入未登记的建表语句和迁移摘要变化，均进入 `broken`，保留候选检出、两条记录和原备份，未启动旧 Host。另在临时副本中让 `During` 引用不存在的机器，外键检查同样阻止了降级。

[Host](../apps/host/src/host.ts) 先开放端口，再异步上报 `/ready`。因此[监督进程](../apps/host/supervisor.mjs)只要启动过候选就先等其退出，再用只读连接检查主库的 `quick_check`、`foreign_key_check`，并与备份时记录的 `sqlite_schema` 定义、迁移 ID 和摘要逐项比对。失败时在切回旧代码之前停止，保留当前库和 WAL，需人工核对并转换数据。候选无法启动且数据库未变化时仍自动恢复旧版。

## C.3 的其他证据与缺口

- [磁盘迁移测试](../apps/host/test/n7-sqlite-migrations.test.ts)通过两例。用 [db.ts](../apps/host/src/db.ts) 加载真实迁移至 0083，再升级至 0084。升级前后各经 [SessionStore.append](../apps/host/src/sessions/store.ts) 提交一轮，重开核对逐条 SHA-256、外键、转录、游标、计费基线和两笔用量。另一例篡改共享迁移 0025 的输入，再给 0084 注入重建外键错误，验证拒绝、失败事务回滚和重开重试。迁移逐条提交，未证明多条迁移整体回滚。
- 在同样隔离的环境运行 `node scripts/native.mjs server:probe sqlite`，SQLite 3.34.1 返回 `committed=2/2 reopened=2/2 upgrade_rollback_v1=3`。[探针](../native/server/probe.blood)使用示例表。
- [独立 Blood Host](../native/server/host_boot.blood) 已能在隔离目录打开产品库，执行 [Node 与 Blood 交接测试](../apps/host/test/blood-n7-host-db.test.ts)。使用 SQLite 3.38 以上版本，旧版 Linux 可显式设置 `YUKI_SQLITE_LIB` 指向受信任的库。启动需要私有数据目录（0700）、完整迁移序列（至少到 0084），已有的锁文件和数据库须为单链接普通文件。
- macOS 要分别验证默认选库和 `YUKI_SQLITE_LIB=/usr/lib/libsqlite3.dylib`。用 `node scripts/blood-macos-smoke.mjs` 的 `standalone-host` 输出确认版本。系统库可由 dyld 共享缓存提供，见[复盘 207](../postmortem/207-macos-system-sqlite.md)。
- `/api/n7/*` 是交接测试接口，默认拒绝访问。只在隔离测试中给 Host 传入随机的 `YUKI_N7_TEST_TOKEN`（至少 32 字节），请求使用同值的 Bearer 凭据。`--ready-file` 与 `--write-snapshot` 只接受新文件路径。`db-check` 必须用 `--snapshot` 对照完整的升级前基准才可能报告可降级。截断、尾随内容或末次迁移信息不一致都会阻止降级。快照只含结构和迁移信息，恢复数据仍需备份。见[复盘 164](../postmortem/164-blood-host-handover.md)。
- 交接测试未覆盖完整 Host、Wire、在途会话排空与发布升级。
- [Node Host](../apps/host/src/host.ts) 的普通实例对 `host.lock` 持共享锁，Devbox 才取独占锁。上述 PID 检查仅覆盖本次监督进程交接，无法证明全程互斥或排除独立写者。
- 未发现不兼容 schema 的显式降级或转换入口，无法验收旧二进制读取转换后数据、核对新增记录与提交位置。未测 macOS、签名包或真实发布升级。补齐后须按[迁移手册](blood-server-migration.md#native-acceptance)复验。
