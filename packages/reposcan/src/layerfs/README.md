# LayerFS 工作空间

这里是 Yuki 主机与 SSH 远端共用的 LayerFS 实现。创建任务从 [worktree.ts](../worktree.ts) 进入，清理从 [cleanup.ts](../cleanup.ts) 进入。两者通过 [index.ts](index.ts) 调用本目录的功能。

| 想了解什么                                | 从哪里看                     |
| ----------------------------------------- | ---------------------------- |
| 系统、磁盘与 FUSE 条件                    | [checks.ts](checks.ts)       |
| 机器设置和 LayerFS 命令                   | [cli.ts](cli.ts)             |
| 安装包校验、试挂载、启用和停用            | [install.ts](install.ts)     |
| Git 基线、任务挂载、保存、恢复与卸载      | [workspace.ts](workspace.ts) |
| 同一 Store 初始化和同一工作空间的操作顺序 | [serialize.ts](serialize.ts) |

执行机把设置、记录和快照保存在 `worktrees/.layerfs/` 下，Worker 仍在原任务路径工作。选择引擎、保存失败和清理规则见[任务设计](../../../../docs/subsystems/tasks.md#layerfs-工作空间)。

- [客户端设置](../../../../apps/client/src/pages/settings/layerfs-panel.tsx) · [主机操作](../../../../apps/host/src/product.ts) · [远端服务](../../../../apps/remote/src/daemon/services.ts)
- [安装说明](../../../../docs/layerfs-install.md) · [构建与分发](../../../../docs/layerfs-release.md) · [打包脚本](../../../../scripts/layerfs-package.mjs)
- [工作空间测试](../../test/layerfs.test.ts) · [安装测试](../../test/layerfs-install.test.ts)
