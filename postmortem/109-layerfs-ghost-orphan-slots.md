# 109: LayerFS 幽灵槽与孤儿重复槽占满 16/16 槽位导致新建工作区失败，且 UI 漏算并因单个 Busy 槽放弃腾槽

2026-12-28 · #488、#489、#491

## 发生了什么

在 `dev` 执行机上，`layerfs-daemon` 的 `tasks` Store 达到 16/16 槽位上限，导致任务 `#488` 连续两次创建工作区报 `{"error":"Capacity"}` 失败。但设置页仍显示 `LayerFS 挂载：14 / 16`；同时底层存在 1 个目录已删的幽灵槽（`task-447`，`Retained`）、1 个失败重试遗留的孤儿重复槽（`task-485` 与 `task-485-7ff23f4a` 双占），而 `#487` 卸载遇 `Busy` 后未继续回收其余 4 个空闲已完成槽。

## 根因

1. **槽位事实来源与刷新脱节**：[layerMountSnapshot](../packages/reposcan/src/layerfs/slots.ts) 只读 `sandbox get` 返回的 `workspaces` 数组，未合并 `home/sandbox/host/workspace/*.json` 与 `daemons[].mounted`；且 [TaskRunner](../apps/host/src/tasks/runner.ts) 新建 LayerFS 工作区后从未刷新 `WorkspaceCleanup` 的 `#layerSlots`，导致 UI 计数滞后。
2. **创建失败未回滚新注册记录**：[prepareLayer](../packages/reposcan/src/layerfs/workspace.ts) 注册新的 `ready: false` 记录并 fork 分支后，若 `openLayer` 撞 `Capacity` 或初始化失败，未回滚该记录与空目录；下次重试误触发同号避让（`occupied`），创建备用目录并形成同任务双占。
3. **卸载层未覆盖幽灵/孤儿槽且无 `Capacity` 自动腾槽**：[unmountLayer](../packages/reposcan/src/layerfs/workspace.ts) 见到目录缺失即返回 `not-mounted`，[WorkspaceCleanup.unmountFinished](../apps/host/src/tasks/cleanup.ts) 仅遍历数据库 `claimed` 列表，既看不到幽灵槽与孤儿重复槽，创建工作区撞 `Capacity` 时也没有纯槽位层的自动腾槽与 `Busy` 跳过续清机制。

## 修复

- **单一事实来源**：[slots.ts](../packages/reposcan/src/layerfs/slots.ts) 的 `readRawSandboxSlots` / `layerMountSnapshot` 合并 `sandbox get`、`home/sandbox/host/workspace/*.json`、`daemons[].mounted` 与 Linux `/proc/mounts`（真实 FUSE 路由），`.unmount` 侧车文件读失败 fail-closed 视为 `retained`；经 [worktree-inventory.ts](../packages/reposcan/src/worktree-inventory.ts) 单次遍历匹配 `claimedPath` 透传至主机；[TaskRunner](../apps/host/src/tasks/runner.ts) 新建 LayerFS 工作区后按单调序号刷新槽位计数。
- **失败回滚与安全回收**：统一规范父目录锁键（`canonicalLockKey`）；[workspace.ts](../packages/reposcan/src/layerfs/workspace.ts) 的 `prepareLayer` 对本次新建失败的 `ready: false` 注册自动回滚（先提交再卸载并清理未就绪元数据），`removeDeadLayer` 亦核对并卸载幽灵槽；`unmountLayer` 仅查轻量 `readRawSandboxSlots`（读失败 fail-closed、遵守 `Retained / do not resend` 不重发、绝不传 `--force`/`--discard`）。
- **与 Runtime 严格解耦的 `Capacity` 自动腾槽与 `Busy` 跳过**：将回收策略抽离为独立模块 [layerfs-reclaim.ts](../apps/host/src/tasks/layerfs-reclaim.ts)，[WorkspaceCleanup](../apps/host/src/tasks/cleanup.ts) 用按机串行互斥队列串联 `unmountFinished` 与 `reclaimLayerSlot`（防并发 `Capacity` 饥饿），按「非 `Retained` 幽灵槽 → 确凿归属本主机且无在途创建任务的孤儿重复槽 → 最久未动的已结束任务槽」顺序回收，遇 `Busy`/`Retained` 跳过继续并打日志；[TaskRunner](../apps/host/src/tasks/runner.ts) 用 `#elsewhere` 区分 SSH 与本机（覆盖本机 SessionBroker 路径），遇 `Capacity` 自动腾出空槽后重试一次。
- 回归测试覆盖 [layerfs-slots.test.ts](../packages/reposcan/test/layerfs-slots.test.ts)、[cleanup-run.test.ts](../apps/host/test/cleanup-run.test.ts) 与 [layerfs-slot-reclaim.test.ts](../apps/host/test/layerfs-slot-reclaim.test.ts)。

## 记住什么

- 槽位管理层必须与 Agent Runtime 严格解耦：遇到 `Busy` 只需跳过并继续回收其他可释放槽位，绝不在槽位层查杀运行时进程。
- 容量计数只能以底层 daemon / 注册表为单一事实来源，读失败一律 fail-closed（保留上次读到的或视为 `retained` 绝不重发）。
- 并发创建与跨主机共享执行机下，绝不能仅凭任务号或未落库的 `claimedPath` 判定孤儿槽；必须核实本主机 `directoryId` 归属并排除在途创建任务。
