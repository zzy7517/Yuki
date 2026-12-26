# 039 隐藏未跟踪文件后，清理工作树会误删新文件

2026-12-26 · 工作区清理排查

## 发生了什么

在临时仓库里设置 `status.showUntrackedFiles=no`，在任务工作树里新建一份未暂存的草稿。清理扫描报告未跟踪项为 0，默认删除返回 `removed`，草稿随目录消失。工作区列表能看到草稿，打开差异却提示没有改动。

## 根因

- `git status --porcelain` 仍会采用用户隐藏未跟踪文件的设置。应用的两次检查和 `git worktree remove` 自身的检查都遗漏了草稿。LayerFS 保存前后的检查也有同样的问题。
- 工作区列表显式要求列出未跟踪文件，单文件与批量差异的补查却依赖默认值。旧版 SSH 读取空文件时也靠这次补查区分空文件和不存在的文件。打包脚本会把包含未跟踪源码的检出当成干净检出。

## 修复

- [清理](../packages/reposcan/src/cleanup.ts)和 [LayerFS](../packages/reposcan/src/layerfs/workspace.ts) 显式检查未跟踪项。删除普通工作树时用命令级配置让 Git 再检查一次。
- [工作区状态和差异](../packages/reposcan/src/workspace-ops.ts)共用查询参数。[打包预检](../scripts/release-checkout.mjs)也显式检查未跟踪项。
- [真实 Git 测试](../packages/reposcan/test/cleanup.test.ts)在预检后写入文件，[LayerFS 测试](../packages/reposcan/test/layerfs.test.ts)在保存期间写入，均验证原文保留。[差异测试](../apps/host/test/task-workspace-fast.test.ts)覆盖聚合与旧版路径，[文件读取测试](../apps/host/test/task-workspace-git.test.ts)区分空文件和缺失文件，[打包测试](../scripts/android-release.test.mjs)区分未跟踪源码和忽略的产物。

## 记住什么

1. 用 Git 状态决定能否删除文件时，显式指定要检查的文件范围，并核对执行删除的命令自身如何复查。
2. 在同一个用户配置下串起列表、读取和删除，分别验证已有文件和检查期间新增的文件。
