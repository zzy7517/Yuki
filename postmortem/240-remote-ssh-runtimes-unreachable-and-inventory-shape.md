# 240: 设置页远端 SSH 主机运行方式始终显示不可达且返回原始 Inventory 结构

2026-12-31 · Track 1 (`fix-dev-runtimes-bug`)

## 发生了什么

远端 SSH 主机（如 `dev`）已在线连接后，打开「设置 → 运行方式」仍显示「现在问不到 dev 有哪些运行方式。」（`runtimesMachineUnreachable`），点击「重新探测」同样失败；即使通道可达，远端 `agents.runtimes` 也返回未转换的 `remote-protocol` `Inventory` 对象，缺少 `label`、`status` 和 `models`，导致未安装运行时被误判为已安装、展开详情或读取模型列表时崩溃，且 `ids: true` 会泄漏内部测试运行时（`acp`、`blood-echo`、`blood-script`）。

## 根因

1. [host_ssh_client.blood](../native/server/host_ssh_client.blood) 的 `ssh_remote_open_for_machine` 沿用旧版 `api_resolve_remote_ssh_spec` / `dssh_connect_args`，既丢弃了 Yuki 私有 `<dataDir>/ssh/known_hosts`（由 `domain_ssh_connect.blood` 经 `dssh_resolve_host_keys` 写入），又用 `-S none` 绕开了已建立的常驻 ControlMaster（`controlSocket`），导致建连后首次桥接即报 `Host key verification failed` 或 `Permission denied`（`machine_offline`）；同时桥接脚本未兼容文件软链接 `versions/current`，且 `agents.runtimes` 传 `auto_start = false`，远端守护空闲退出返回 `no-daemon` 时无法自动拉起。
2. [domain_runtime_profiles_assets.blood](../native/server/domain_runtime_profiles_assets.blood) 的 `da_forward_remote_runtimes` 与 `runtimeStatus` 把 [remote_daemon_runtime.blood](../native/server/remote_daemon_runtime.blood) 返回的 `Inventory`（`brand.name` / `installation.kind` / `has.listModels`）原样透传给客户端，没有转换为 `AgentRuntimeInfo`（`label` / `status` / `detail` / `canLead` / `models`），也没有调用 `runtime.models` 或过滤非 `AgentRuntime` 内部名。
3. 既有单测 `w3b2_agents_profiles_tests.blood` 的 Python mock 直接让 `runtime.inventory` 返回 `AgentRuntimeInfo` 结构，且未校验 `UserKnownHostsFile` / `ControlPath`，掩盖了两条真实链路缺陷。

## 修复

- 在 [host_ssh_client_route.blood](../native/server/host_ssh_client_route.blood) 与 [host_ssh_client.blood](../native/server/host_ssh_client.blood) 中统一 `ssh_remote_open_for_machine` 的连接路由：复用 `dssh_resolve_host_keys`（私有 `known_hosts` 优先）、`dssh_read_active_master_socket`（常驻 ControlMaster 复用）、净化后的 SSH 环境与 `sshBin` 回退，补齐 `versions/current` 文件/目录软链接兜底及 `no-daemon` 自动拉起。
- 在 [domain_agents_remote.blood](../native/server/domain_agents_remote.blood) 中将远端 `Inventory` 与 `runtime.models` 规范化为客户端 `AgentRuntimeInfo` 契约，过滤非 `AgentRuntime` 内部运行时，在整体 45s 预算内仅对已安装且支持模型探测的运行时请求 `runtime.models`，并将 `-32004` 映射为 `unknown_runtime`；同步修复 `runtimeProfiles.runtimeStatus` 对 `installation.kind` 的解析。
- 新增端到端回归 [dev_runtimes_probe_tests.blood](../native/server/dev_runtimes_probe_tests.blood)，直接消费真实 `remote_daemon_runtime.blood` 生成的 `hello`/`runtime.inventory`/`runtime.models` 帧并通过严格校验 `UserKnownHostsFile`、`ControlPath` 与 `no-daemon` 自恢复的 mock `ssh` 验收完整客户端契约。

## 记住什么

1. 所有建连后的 SSH 远端 RPC 必须复用与 `domain_ssh_connect.blood` 相同的 `known_hosts` 解析和常驻 ControlMaster 路由，禁止再调用丢弃私有 `known_hosts` 与 `-S none` 的旧参数构造器。
2. 跨进程桥接测试不能手写与真实远端守护结构不同的 mock 返回值；至少有一条端到端回归直接消费真实 `remote_daemon` 处理器输出的协议载荷，并逐字段核对客户端契约。
