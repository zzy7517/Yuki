# 143: 清理工作树在 Git 检查期间被替换或重认领时仍会发起删除，非超时管道读错被当成正常 EOF

2026-12-29 · Wave 3 T05 审查（`8e990ce3`）

## 发生了什么

在原生 Blood 工作区清理路径 `ws_safe_take_away_worktree` 中，若目标工作树目录在 `git status` 或忽略文件扫描期间被移走并替换为新目录（或被新任务重新认领、保留策略收紧），清理流程仍会基于检查前拍下的身份与占用结果直接调用 `git worktree remove --force`。同时，`ws_git_run` 把管道读取时的非超时 `IoError` 静默折叠为 `0`（干净 EOF），可能导致被截断的 `git status` 或 `git ls-files -z` 清单被误判为空并放行删除。

## 根因

- [workspace_engine.blood](../native/server/workspace_engine.blood) 的 `ws_safe_take_away_worktree` 只在 `git status` 之前核对了一次 `live_claims` 和 `ws_directory_identity`，未在真正调用 `git worktree remove` 前再次读取现行占用、保留策略与 `(dev, ino)` 目录身份，也没有把首次核验通过的 `dev:ino` 固定用于删除前复核。
- `ws_git_run` 的 stdout/stderr 捕获循环在 `catch` 分支里将除 `TimedOut` 外的所有 `std.sys.IoError` 都按 `0`（EOF）处理；`ws_filter_ignored_z` 也未检查非空 `ls-files -z` 输出是否缺少末尾 NUL 终止字节。

## 修复

- 在 [workspace_engine.blood](../native/server/workspace_engine.blood) 中新增 `ws_safe_take_away_worktree_live` 与 `ws_verify_predelete_ownership_and_identity`：进入清理后先固定已核验的 `dev:ino`，在 `git status` 与忽略文件检查完成后、`git worktree remove` 调用前的最后一步再次重读现行认领、运行态、保留策略（`keep_ignored_files` / `discard_changes`）及 `ws_directory_identity`，任一变更立即中止删除（若期间 `keep_ignored_files` 由关转开则补做忽略文件检查并在其后再次复核）。
- 新增 `ws_pipe_read_action`：仅允许 `TimedOut`、`WouldBlock` 或 `EINTR` 重试，其余 `IoError` 立即中止子进程组并向上报错；`ws_safe_take_away_worktree_live` 与 `ws_at_risk_ignored_files` 遇读取/子进程错误一律保守拒绝删除（`.KeptUnreadable` / `complete: false`）；`ws_filter_ignored_z` 对缺少末尾 NUL 的非空流标记 `truncated = true`。
- 在 [workspace_engine_tests.blood](../native/server/workspace_engine_tests.blood) 补充 `git status` 期间目录替换、重新认领、策略收紧、非超时管道读错与截断清单的回归用例，并验证独立审查复现脚本（`T05/8e990ce3.patch` + `T05/git`）在目录被替换后不再发出 `worktree remove` 请求。

## 记住什么

- 任何破坏性磁盘操作（`git worktree remove`、目录回滚、挂载卸载）在跨过子进程或异步等待后，必须在执行删除前的最后一步重读权威占用、策略和 `dev:ino` 目录身份，不能复用子进程启动前的检查结果。
- 读取子进程管道时，非超时、非 `WouldBlock`/`EINTR` 的 `IoError` 绝不能当作 EOF；安全判定依赖的状态与清单只要存在截断或读取失败，必须 fail-closed 保留工作区。
