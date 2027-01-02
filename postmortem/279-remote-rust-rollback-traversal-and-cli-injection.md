# 279: 远端 Rust 回滚存在路径穿越执行任意程序，归档解包软链及 CLI/TOML 参数未隔离注入

2027-01-02 · 本地排查

## 发生了什么

远端守护进程与共享 PR 链接解析中存在多处高危注入与路径穿越漏洞：`remote_rust_rollback` 直接拼接未经校验的版本号参数，攻击者传入 `../../../evil` 即可在远端执行任意二进制；非 `.tar.gz` 归档解包未拦截符号链接、硬链接或特殊文件条目；以 `-` 开头的搜索词、提示词、Git 引用或恶意审阅链接可向 `gh`、`git worktree` 和 `codex exec` 注入额外 CLI 参数，未受限的 `model`/`thinkingLevel` 还可能破坏 `codex -c` TOML 配置。

## 根因

1. [remote_daemon_rust.blood](../native/server/remote_daemon_rust.blood) 的 `remote_rust_rollback` 未检验版本号合法性及是否属于 `st.installed_versions`；`remote_rust_extract_verified_archive` 仅校验部分归档格式，未拦截软/硬链接，`remote_rust_verify_binary` 执行 `cargo -V` 前未 `lstat` 确认目标为普通文件；`remote_rust_inject_session_start` 也漏检了覆盖后的 `after_rt_buf` 隔离配置字段。
2. [domain_workspace_pr.blood](../native/server/domain_workspace_pr.blood) 与 [remote_daemon_workspace_git.blood](../native/server/remote_daemon_workspace_git.blood) 解析审阅链接时未拦截 `..`、前导 `-` 与超长 GitHub 路径段；[remote_daemon_workspace.blood](../native/server/remote_daemon_workspace.blood) 的 `gh search repos`、[remote_daemon_worktree.blood](../native/server/remote_daemon_worktree.blood) 的 `git worktree add` 与 [remote_daemon_schedules_exec.blood](../native/server/remote_daemon_schedules_exec.blood) 的 `codex exec` 均缺少 `--` 选项终止符或参数白名单校验（且工作树删除漏设 `status.showUntrackedFiles=all`，违背复盘 039）。

## 修复

- 在 [remote_daemon_rust.blood](../native/server/remote_daemon_rust.blood) 强制 `remote_rust_is_valid_version` 与 `st.installed_versions` 成员校验，对所有归档格式统一执行 `tar -tv[z]f` 拒绝穿越/软链接/硬链接/特殊文件并在执行前 `lstat .File`，同时在 `after_rt_buf` 上核对 `blood.hasProfileEnv`/`blood.envPairs`。
- 在 [domain_workspace_pr.blood](../native/server/domain_workspace_pr.blood)、[remote_daemon_workspace_git.blood](../native/server/remote_daemon_workspace_git.blood)、[remote_daemon_workspace.blood](../native/server/remote_daemon_workspace.blood)、[remote_daemon_worktree.blood](../native/server/remote_daemon_worktree.blood) 与 [remote_daemon_schedules_exec.blood](../native/server/remote_daemon_schedules_exec.blood) 补齐主机/路径段校验、Git ref 安全校验、`--` 选项终止符、`thinkingLevel` 白名单与 `model` 校验以及 `status.showUntrackedFiles=all`。
- 在 [w3b1a_remote_ws_tests.blood](../native/server/w3b1a_remote_ws_tests.blood) 与 [remote_browser_sched_parity_tests.blood](../native/server/remote_browser_sched_parity_tests.blood) 增加回滚穿越阻断、归档软链拦截与 CLI 注入回归测试。

## 记住什么

- 凡用外部字符串拼接可执行路径（如回滚版本号），必须同时通过字符集白名单与受控已安装清单成员校验，并在执行前用 `lstat` 核实普通文件。
- 面向所有外部子进程（`gh`/`git`/`codex`）传入不可信位置参数时，一律先加 `--` 终止选项解析并对嵌入配置/TOML 的参数做严格白名单验证。
