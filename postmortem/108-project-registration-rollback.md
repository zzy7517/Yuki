# 108 主机启动失败后残留部分项目 Git 操作

2026-12-28 · PR #426

## 发生了什么

在测试中提前注册 `projects.discoverCheckouts`，主机启动时检测到重名并退出。回滚后，注册表里还留着本次启动新增的 6 个操作。把冲突移到最后一项 `projects.convertToGit` 时，残留 10 个操作。

## 根因

[项目 Git 模块](../apps/host/src/project-git-ops.ts)先在局部数组中收集注销函数，整组注册成功后才把清理函数交给[主机](../apps/host/src/product.ts)。[注册表](../packages/host-core/src/pipe/registry.ts)拒绝重名操作时，数组还没有构造完成，主机拿不到前面几项的注销函数。

## 修复

每注册成功一项，[项目操作入口](../apps/host/src/project-ops.ts)立即把对应的注销函数交给主机。启动失败和正常停止共用原有的逆序清理流程。

[回归测试](../apps/host/test/product-dispose.test.ts)在组内两处制造冲突，核对回滚后的操作与启动前一致。正常停止时也检查连接上已经不能调用这些操作。

## 记住什么

批量注册时，每取得一份资源就登记它的释放方式。验证失败回滚既要确认新增项全部撤销，也要确认原有项仍在。
