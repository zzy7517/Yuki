# 278: Blood Fs.stat 沿用 lstat 导致 17 个域文件软链失效，且 LayerFS 吞错清空活跃槽位缓存

2027-01-02 · 本地排查

## 发生了什么

在 Homebrew、Nix、mise 或数据盘软链环境下，独立 Blood 主机及远端守护的 17 个域文件出现大面积软链接误判：终端 shell、PATH 可执行程序、SSH 覆盖二进制、托管 CLI `data_dir`、共享 `SKILL.md`、Vibe 认证配置与软链工作区目录均因被识别为 `.Symlink` 而不可用，悬空软链反而通过了 SSH 密钥文件校验；同时当 SQLite 发生瞬时查询错误时，LayerFS 槽位刷新与清理路径把错误吞成空集并清空 `_domain_layerfs_slots`，将仍在线的挂载误标为幽灵槽。

## 根因

1. Blood 0.0.28 的 `std.sys.Fs.stat` 底层调用 `lstat` 不跟随末级软链接（复盘 249）：[domain_terminal.blood](../native/server/domain_terminal.blood)、[domain_ssh.blood](../native/server/domain_ssh.blood)、[domain_ssh_config.blood](../native/server/domain_ssh_config.blood)、[domain_projects.blood](../native/server/domain_projects.blood)、[library_skills_place.blood](../native/server/library_skills_place.blood)、[managed_cli_download.blood](../native/server/managed_cli_download.blood)、[subscription_providers.blood](../native/server/subscription_providers.blood)、[task_checkout.blood](../native/server/task_checkout.blood) 及 `remote_daemon_*` 共 17 个域文件直接用 `Fs.stat` 判断 `.File`/`.Dir` 或文件存在性。
2. [domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood) 的 `domain_layerfs_unmount_finished` 与 `domain_workspace_refresh_layer_slots` 在读取 `directory`/归属/机器表出错时吞掉 SQL 错误并回退为空集，随后用空集覆写 `_domain_layerfs_slots` 缓存。

## 修复

- 在 17 个域文件中按职责统一修复软链判定：可执行文件改用 `host_is_exec_file`，`PtyFfi` 作用域改用 `pty_stat_meta`，普通文件/目录采用 `lstat` + `Fs.resolve`（同时在 [domain_ssh.blood](../native/server/domain_ssh.blood) 拒绝悬空软链与目录，对齐 [ssh_places.blood](../native/server/ssh_places.blood)/[subscription_probe.blood](../native/server/subscription_probe.blood) 的仓内受限软链策略，并在 [task_checkout.blood](../native/server/task_checkout.blood) 与 [remote_daemon_workspace_git.blood](../native/server/remote_daemon_workspace_git.blood) 先解析软链根再做身份与 git 标记检查）。
- 在 [domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood) 改为 SQL 出错时 fail-closed 立即中止，保留既有 `_domain_layerfs_slots` 不做清空或误回收。
- 在 [w3c3_terminal_tests.blood](../native/server/w3c3_terminal_tests.blood) 与 [domain_workspace_tests.blood](../native/server/domain_workspace_tests.blood) 补齐端到端软链与 SQL 失败保护回归测试。

## 记住什么

- 在 Blood 0.0.28 中凡需跟随末级软链判断文件/目录类型的代码，禁止裸用 `Fs.stat`；按场景统一采用 `host_is_exec_file`、`host_stat_follow` 或显式 `lstat + Fs.resolve` 并检查目标非悬空。
- 负责资源回收（LayerFS 槽位、工作树清理）的数据库查询绝不能把 SQL 错误吞成空集合，读失败表示状态未知，必须停止回收并保留现网缓存。
