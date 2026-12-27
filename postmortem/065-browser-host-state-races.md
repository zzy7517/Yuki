# 065: 接管失败后页签仍显示忙碌，SSH 改名会丢页签

2026-12-27 · #354，V4–V6、V14–V16

## 发生了什么

接管失败会恢复已结束的操作，SSH 改名会断开页签。并发打开还可能超限。

## 根因

[主机](../apps/host/src/tasks/browser.ts)回滚旧快照，漏计正在打开的页签。[SSH 桥](../apps/host/src/ssh/browsers.ts)把改名当成换连接。

## 修复

回滚前核对状态，打开前预留名额，改名时保留连接。回归覆盖[接管](../apps/host/test/browser-r3-regressions.test.ts)、[限额与路由](../apps/host/test/browser-orchestration.test.ts)和[改名](../apps/host/test/ssh-browsers.test.ts)。

## 记住什么

用连接实例识别节点，用递增修订号区分同毫秒内的更新。
