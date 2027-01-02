# 270: 独立 Blood 主机托管升级回滚及 SSH 额度、Devbox 与多目录工作区退化

2027-01-02 · Blood 迁移一致性核查

## 发生了什么

1. 在 `pnpm start`（`supervisor.mjs`）托管模式下执行 `upgrade.start`，完成拉取、构建与干跑后，阶段 6（`stopping`）必然报错 `the supervisor did not take the restart` 并回滚；`upgrade.check` 也无法实时探测 supervisor。
2. 主机密钥固定在 `<dataDir>/ssh/known_hosts` 或依赖常驻 ControlMaster 的 SSH 主机，在已连接状态下 `subscription.refresh` 与远端 Magpie 探测全部报 `machine_offline`；未预先连接远端守护进程的已登记 SSH 主机点击 Devbox 连接/配对被直接拒绝，且 Devbox SSH 通道漏掉了 Yuki 私有 `known_hosts`。
3. 多目录项目的直聊不会创建统一软链工作区与 `AGENTS.md`（远端未调用 `project.workspace`）；从设置页执行 `sshHosts.stopSession` 直接终止远端会话而未通知本机活跃轮次和任务运行；短连接远端 RPC 每次递增 `state.conn_gen` 引发并发 `session.start` 出现 `stale_owner`；远端代码搜索列号偏大 1 位且未裁剪摘要；远端 `agents.runtimeAccount` 缺失 `usage` 字段。

## 根因

1. [主机启动](../native/server/host_boot.blood)捕获 `YUKI_SUPERVISOR` / `YUKI_SUPERVISOR_TOKEN` 后立即从进程环境变量清除，但未将内存配置保留在 `HostRuntimeState` 上，导致 [升级检查与阶段 6](../native/server/domain_upgrade.blood) 的 `upg_resolve_supervisor` 始终返回 `.None`。
2. [订阅额度探测](../native/server/subscription_probe.blood)、[Magpie](../native/server/magpie.blood) 与 [Devbox](../native/server/domain_relay_devbox.blood) / [Devbox 隧道](../native/server/host_boot_devbox_ws.blood) 各自拼装 ad-hoc `ssh` 参数（`-S none` 或缺少 `<dataDir>/ssh/known_hosts`），绕开了 [连接路由](../native/server/host_ssh_client_route.blood) 的唯一解析入口；Devbox 还额外增加了 `online + connected` 前置拦截。
3. [轮次启动](../native/server/host_api_turns.blood)只取首条目录（`LIMIT 1`），从未调用 `project.workspace`；[SSH 停止会话](../native/server/domain_ssh_ops.blood)忽略了本机 `rt` 生命周期结算；[SSH 桥接打开](../native/server/host_ssh_client.blood)对非会话短连接 RPC 仍发送非只读 `hello`；[远端工作区搜索](../native/server/remote_daemon_workspace_git.blood)重复实现并输出 `col + 1`；[远端账号接口](../native/server/domain_agents_admin.blood)直接透传缺少 `usage` 的远端 `runtime.admin` 响应。

## 修复

1. 在 [HostRuntimeState](../native/server/host_api.blood) 仅于内存保存 `supervisor_cfg`（绝不写入 SQLite），`upg_resolve_supervisor` 优先读取内存配置。
2. 在 [host_ssh_client_route.blood](../native/server/host_ssh_client_route.blood) 抽出唯一入口 `ssh_resolve_spec_for_host`，统一承接已连接 RPC、订阅额度、Magpie 与 Devbox（严格主机密钥 + 移除 `online+connected` 前置拦截），删除 `dssh_connect_args`/`dssh_known_hosts_args`/`dsub_ssh_batch_cmd`/`dsub_ssh_env`，并为额度/Magpie 补齐 `no-daemon` 自动拉起与 `ssh_bridge_remote_script`。
3. 为 `ssh_client_open_bridge` / `ssh_remote_open_for_machine` 引入 `SshBridgeHelloMode`（`.Owner` / `.Probe`），所有非会话短连接 RPC 与额度/Magpie 桥接发送 `{"probe":true,"readOnly":true}`，不再推进 `state.conn_gen`。
4. 抽取共享 `rws_prepare_project_workspace_local` 与 `api_resolve_chat_workspace`，为多目录直聊在本机和远端统一准备软链工作区、`AGENTS.md`、`additionalDirectories` 与提示词上下文；在 `sshHosts.stopSession` 远端销毁前通过 `host_api_stop_remote_session_by_native_id` 结算活跃聊天回复与任务运行。
5. 抽取共享 `dws_search_workspace_json` 供本机与远端搜索共用（0-based UTF-16 列号、裁剪摘要、256 字符上限），并抽取 `da_resolve_account_usage_json` 为远端 `agents.runtimeAccount` 补齐 `usage`。新增 [ssh_infra_parity_tests.blood](../native/server/ssh_infra_parity_tests.blood) 覆盖全部 8 项回归并验证撤回即红。

## 记住什么

- 进程启动时为防泄漏清除的敏感环境变量，凡运行期仍需使用者必须保留在内存态结构中，不能只存布尔标志。
- 仓内所有 SSH 路由（连接、RPC、额度、Magpie、Devbox）与工作区搜索/账号用量拼装必须共用唯一入口，禁止在子模块另写简化版参数或重复循环。
- 非会话短连接桥接必须以只读 `probe` 方式握手，避免与并发会话建连竞争 `conn_gen`。
