# 281: LayerFS 截断超 512 KiB 挂载表误判幽灵槽，PR 重定向核验失败放行且交付轮询存在并发覆写

2027-01-02 · 本地排查

## 发生了什么

工作区、LayerFS 槽位回收与自动交付链路存在四处竞态和失败放行缺陷：当宿主机 `/proc/mounts` 超过 512 KiB 时，挂载表被静默截断，末尾的活跃 LayerFS 挂载被误判为已卸载幽灵槽；多仓项目传错 ID 导致远端 LayerFS 槽位归属错位；复盘 002 的 PR 重定向验证在 `gh repo view` 出错或返回非法 JSON 时默认放行；自动交付轮询的读取-更新缺少 CAS 保护，并发轮询可重复推进交付阶段并重复创建运行记录；此外慢速忽略文件扫描后缺少删除前二次归属核验，且跨机器 `claimed_paths` 未区分 `machine_id`。

## 根因

1. [layerfs_slots.blood](../native/server/layerfs_slots.blood) 一次性用固定 512 KiB 缓冲读取 `/proc/mounts`，超出部分直接丢失；[task_checkout.blood](../native/server/task_checkout.blood) 向远端 `worktree.create` 传入 `project_id` 而非 `entry.directory_id`（且截断 `$remote/` 分支名前缺少前缀守卫）。
2. [domain_workspace_pr.blood](../native/server/domain_workspace_pr.blood) 的 `dws_verify_pr_redirect` 在 `gh repo view` 命令失败、JSON 非法或缺少规范 `url` 时走失败放行分支。
3. [domain_workspace_delivery.blood](../native/server/domain_workspace_delivery.blood) 的 `domain_workspace_poll_delivery` 与 `dws_handle_request_delivery` 先读后写而未在 `BEGIN IMMEDIATE` 事务内对 `(delivery.id, phase='checking')` 执行 CAS。
4. [workspace_engine.blood](../native/server/workspace_engine.blood)、[domain_workspace_cleanup.blood](../native/server/domain_workspace_cleanup.blood)、[domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood) 与 [domain_layerfs.blood](../native/server/domain_layerfs.blood) 分别缺少慢扫描后的二次归属/身份核验、路径规范化与 `(machine_id, norm_path)` 复合键，以及 `layerfs.installChats` 事务包裹。

## 修复

- 在 [layerfs_slots.blood](../native/server/layerfs_slots.blood) 改用逐行流式读取 `/proc/mounts`（`layerfs_read_mount_points_from_file`）取消 512 KiB 截断上限；在 [task_checkout.blood](../native/server/task_checkout.blood) 传入 `entry.directory_id` 并校验 `$remote/` 前缀。
- 在 [domain_workspace_pr.blood](../native/server/domain_workspace_pr.blood) 将 PR 重定向校验错误分支一律改为 fail-closed 返回 `.None`；在 [domain_workspace_delivery.blood](../native/server/domain_workspace_delivery.blood) 引入 `BEGIN IMMEDIATE` + `WHERE id = ?1 AND phase = 'checking'` + `SELECT changes() > 0` 原子 CAS 更新。
- 在 [workspace_engine.blood](../native/server/workspace_engine.blood)、[domain_workspace_cleanup.blood](../native/server/domain_workspace_cleanup.blood)、[domain_layerfs_reclaim.blood](../native/server/domain_layerfs_reclaim.blood) 与 [domain_layerfs.blood](../native/server/domain_layerfs.blood) 补齐慢扫描后二次归属核验、统一路径规范化、`(machine_id, norm_path)` 归属键与 `db.with_transaction()`；在 [domain_workspace_tests.blood](../native/server/domain_workspace_tests.blood) 新增回归测试。

## 记住什么

- 读取 `/proc/mounts` 等随宿主机规模线性增长的系统表严禁使用固定整文件上限静默截断，必须流式逐行解析。
- 面向跨机器路径的占用/回收集合必须以 `(machine_id, normalized_path)` 为键，并在任何耗时 I/O 扫描结束后二次核对归属与权限再执行删除。
- 轮询驱动的状态机跃迁必须在写事务内用带前置状态条件的 CAS（并校验 `changes() > 0`）防止并发双写；外部 CLI 核验失败一律 fail-closed。
