# 250: 独立 Blood 主机与远端守护进程缺失 LayerFS v2.0.1 全链路能力与协议对齐

2026-12-31 · 本地排查

## 发生了什么

切换至独立 Blood 主机与远端守护进程（`native/server/`）后，LayerFS v2.0.1 的安装、验收、创建任务工作区、卸载腾槽、清理与磁盘统计均出现退化或不可用：调用 CLI 会携带被上游拒绝的环境变量，调上限误写已废弃文件，任务分配始终退回普通 Git worktree，远端守护进程缺 `worktree.*` LayerFS RPC 字段，引导安装对话发完首条消息后也不会唤醒智能体或自动启用。

## 根因

1. **CLI 环境变量、包结构与上限协议仍停留在旧实现**：旧版 [domain_layerfs.blood](../native/server/domain_layerfs.blood) 与 [remote_daemon_worktree.blood](../native/server/remote_daemon_worktree.blood) 向子进程传递 `LAYERFS_HOME`（LayerFS v2.0.1 要求删除 `LAYERFS_HOME`，仅设置 `LAYERFS_ROOT=<wt_root>/.layerfs/runtime` 与 `LAYERFS_CALLER=yuki`），调上限直接写死 `.layerfs/daemon.json` 而未调用 `layerfs machine update <linux-host|macos-host> --workspaces <K>`；二进制探测未区分 `x86_64`/`aarch64` 与完整包文件清单，启用前也未核验 `home get` 返回 `2.0.1` 并执行真实临时挂载、提交、卸载试跑。
2. **任务工作区主链与清理未接入原生 LayerFS 引擎**：[task_checkout.blood](../native/server/task_checkout.blood) 仅走普通 Git worktree，既不调用 `prepareLayer`、不支持卸载后按 `path IS NULL` 找回并重开记录，也不支持上游 `fromTask` 导出或遇 `Capacity` 自动回收已结束槽位重试；[workspace_engine.blood](../native/server/workspace_engine.blood) 与 [domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood) 未接入 `takeLayer`、真实 `sandbox get host --detail` / `workspace/*.json` 幽灵槽探测及 `.unmount` `Retained` 侧车守卫，且 `primary` 别名与主机器 UUID 未归一化。
3. **远端守护进程 RPC、提示词探测与安装会话闭环断裂**：[remote_daemon_worktree.blood](../native/server/remote_daemon_worktree.blood) 未返回 `worktree.create` 的 `layerfs`/`commit` 与 `worktree.leftovers` 的 `layerOverlays`/`layerMounted`/`layerSlots`/`layerSlotEntries`，`worktree.remove` 曾吞掉 `why: "uncommitted"`；[host_api_prompt.blood](../native/server/host_api_prompt.blood) 对远端任务误探本机磁盘标记；`layerfs.installChat` 写入工作回复后未推入 `pending_replies` 唤醒执行者，且回复结束后未触发自动验收启用。

## 修复

- 在 [c/pty_shim.c](../native/server/c/pty_shim.c) 与 [pty_monitor.blood](../native/server/pty_monitor.blood) 补齐 `statfs`、`access`、`getuid`、`lstat` 512 字节块数与 `/proc/mounts` / 损坏挂载（`EIO`/`ENOTCONN`）探针，并在共享原生引擎 [layerfs_cli.blood](../native/server/layerfs_cli.blood)、[layerfs_slots.blood](../native/server/layerfs_slots.blood)、[layerfs_seed.blood](../native/server/layerfs_seed.blood)、[layerfs_workspace.blood](../native/server/layerfs_workspace.blood) 中完整移植 LayerFS v2.0.1 契约。
- 将本机 [task_checkout.blood](../native/server/task_checkout.blood)、[domain_terminal.blood](../native/server/domain_terminal.blood)、[workspace_engine.blood](../native/server/workspace_engine.blood)、[domain_layerfs.blood](../native/server/domain_layerfs.blood)、[domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood)、[domain_workspace_cleanup.blood](../native/server/domain_workspace_cleanup.blood)、[host_api_prompt.blood](../native/server/host_api_prompt.blood)、[host_api.blood](../native/server/host_api.blood) 与远端 [remote_daemon_worktree.blood](../native/server/remote_daemon_worktree.blood)、[remote_daemon_runtime.blood](../native/server/remote_daemon_runtime.blood) 统一接入共享原生引擎，严格满足 PM 022 / 053 / 084 / 109 / 131 / 182 / 219 不变量。
- 新增自包含严格契约替身 v2.0.1 CLI 回归集 [layerfs_v2_tests.blood](../native/server/layerfs_v2_tests.blood)，并更新 [w3c2_workspace_tests.blood](../native/server/w3c2_workspace_tests.blood) 与 [w3b1a_remote_ws_tests.blood](../native/server/w3b1a_remote_ws_tests.blood) 覆盖端到端环境变量、安装验收、上限调整、重开、上游导出、`Capacity` 自动腾槽、`Retained`/`Busy` 回收、损坏挂载检查点、`installChat` 唤醒与远端 RPC 全链路。

## 记住什么

- 移植子系统到原生 Blood 时，CLI 环境变量、子命令参数与 JSON 契约必须由「会严格拒收非法环境变量/标志」的替身 CLI 端到端测试锁死，不能用忽略参数的占位脚本或手造 `.json` 伪文件代替。
- 凡涉及本机与远端守护进程双端共用的存储引擎（如 LayerFS），主机侧提示词与会话环境绝不能对远端任务探测本机磁盘，且 `primary` 别名必须与主机器 UUID 统一归一化后再参与槽位与清理匹配。
