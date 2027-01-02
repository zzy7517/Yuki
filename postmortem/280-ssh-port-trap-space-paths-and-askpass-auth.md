# 280: SSH 空白 Port 触发切片越界崩溃，含空格路径破坏配置且 askpass 缺少对端 UID 与 0700 校验

2027-01-02 · 本地排查

## 发生了什么

原生 SSH 域在配置解析、macOS 含空格目录、凭据安全与连接生命周期上集中暴露多类 P0/P1 缺陷：`~/.ssh/config` 中出现全空白 `Port "   "` 直接触发 `bounds_check` 崩溃；macOS `Application Support` 等含空格或 `%` 路径破坏 `UserKnownHostsFile`/`ControlPath` 及 `ssh_forget_key_command`；askpass CLI 未校验 Unix 套接字对端 UID，`<dataDir>/ssh` 与 `/tmp/ys-*` 未强制 `0700` 权限，且测试连接函数 `dssh_handle_test` 重复拼接 `sh -c` 并静默降级 `StrictHostKeyChecking`；此外还存在超时无符号下溢、向复用 `masterPid` 误发 `SIGTERM` 及 `bare_marker` 误判普通仓库为 bare 仓库等问题。

## 根因

1. [ssh_policy.blood](../native/server/ssh_policy.blood) 的 `parse_port_or_default` 对全空白字符串计算收尾索引出现反转切片触发越界；`ssh_forget_key_command` 未对含空格路径做 shell 引用。
2. [domain_ssh_config.blood](../native/server/domain_ssh_config.blood)、[domain_ssh_askpass.blood](../native/server/domain_ssh_askpass.blood) 与 [domain_ssh_ops.blood](../native/server/domain_ssh_ops.blood) 未对 OpenSSH 选项路径加引号及转义 `% -> %%`，`dssh_run_captured` 未处理 `WouldBlock`/`EINTR` 与截止时间无符号下溢，askpass 缺少 `Unix.peer(fd).uid() == current_euid()` 认证，套接字目录未按 `0700` 独占校验，关闭时未清理 `controlSocket`/`masterPid` 且盲目向旧 PID 发信号，`dssh_handle_test` 绕开了 `dssh_direct_base_args`。
3. [domain_ssh_connect.blood](../native/server/domain_ssh_connect.blood)、[ssh_remote_bin.blood](../native/server/ssh_remote_bin.blood) 与 [ssh_places.blood](../native/server/ssh_places.blood) 在回滚重启、残留凭据提示清理、远程发布锁原子切换及 `bare_marker` awk 退出码判断上存在缺陷。

## 修复

- 在 [ssh_policy.blood](../native/server/ssh_policy.blood) 改用 `raw.trim()` 并安全引用 `known_hosts` 路径；在 [domain_ssh_config.blood](../native/server/domain_ssh_config.blood)、[domain_ssh_askpass.blood](../native/server/domain_ssh_askpass.blood) 与 [domain_ssh_ops.blood](../native/server/domain_ssh_ops.blood) 补齐 `UserKnownHostsFile`/`ControlPath` 引号与 `%%` 转义、截止时间下溢与 `WouldBlock`/`EINTR` 处理、askpass 对端 `euid` 校验、`0700` 目录强制检查、清洗 `host_is_supervisor_env_key`、停止盲杀复用 PID 并清理运行态字段，统一让 `dssh_handle_test` 走 `dssh_direct_base_args`。
- 在 [domain_ssh_connect.blood](../native/server/domain_ssh_connect.blood)、[ssh_remote_bin.blood](../native/server/ssh_remote_bin.blood) 与 [ssh_places.blood](../native/server/ssh_places.blood) 修复 `RollbackStart` 强制重启、孤儿凭据提示清理、POSIX trap 与原子锁替换以及 `awk 'END { exit !b }'`。
- 在 [w3a6_ssh_domain_tests.blood](../native/server/w3a6_ssh_domain_tests.blood) 新增空白 `Port`、含空格路径、对端 UID 与安全参数回归测试。

## 记住什么

- 传给 OpenSSH 命令行与 `ssh-keygen` 的本地路径必须按 macOS `Application Support` 含空格及 `%` 令牌场景做引用和 `%%` 转义。
- 涉及 SSH 密钥与 askpass 凭据传递的本地 Unix 套接字必须同时具备 `0700` 目录权限与 `Unix.peer(fd).uid() == current_euid()` 对端核验，且探测/测试命令必须复用正式连接的安全基础参数，禁止手拼降级选项。
