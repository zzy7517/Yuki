# 131: 并发工作区清理可提前释放他人持有的锁，LayerFS 幽灵槽复用过期归属快照

2026-12-29 · PR #458

## 发生了什么

同一任务工作区同时收到并发清理请求（例如自动清理与手动移除重叠）时，后到的调用能直接进入 `#takeOne` 并在结束时删掉先到调用方仍持有的 `#taking` 互斥标记，放行任务调度器在工作区正被删除的窗口内重新启动运行。此外，LayerFS 槽位回收（`reclaimLayerSlots`）处理幽灵槽（`ghost`）时直接依据清理前拍下的 `claimedByPath` 快照判定归属，若目标路径在前序异步卸载期间已被重新绑定给新任务或变为运行中，可能按过期归属误卸载。

## 根因

- [WorkspaceCleanup.#takeOne](../apps/host/src/tasks/cleanup.ts) 直接执行 `this.#taking.add(one.task.id)` 并在 `finally` 中无条件 `this.#taking.delete(one.task.id)`，缺少进入前的同步 `this.#taking.has(one.task.id)` 互斥守卫，导致第二个并发调用既不跳过也不保留第一个调用的锁。
- [reclaimLayerSlots](../apps/host/src/tasks/layerfs-reclaim.ts) 在进入 `ghost` 槽循环前构造了一次性 `claimedByPath` 映射；循环内跨 `await` 释放前序槽位后，后续幽灵槽仍查旧映射而非实时重读任务认领与运行态。

## 修复

- 在 [cleanup.ts](../apps/host/src/tasks/cleanup.ts) 的 `#takeOne` 入口增加同步 `this.#taking.has(one.task.id)` 检查，已在清理中时直接安全跳过而不触碰或提前释放既有锁，仅由真正成功加锁的调用方在 `finally` 释放。
- 在 [layerfs-reclaim.ts](../apps/host/src/tasks/layerfs-reclaim.ts) 的 `ghost` 分支改为实时复核当前任务认领与运行状态，避免使用跨 `await` 后的陈旧 `claimedByPath` 快照。
- 在任务清理与 LayerFS 回收测试（[cleanup.test.ts](../apps/host/test/cleanup.test.ts) / [cleanup-run.test.ts](../apps/host/test/cleanup-run.test.ts)）补充并发清理锁竞争与跨 `await` 幽灵槽重认领回归用例。

## 记住什么

- 用 `Set` 维护跨 `await` 的非重入互斥锁时，入口必须同步检查 `has(key)` 并提前返回，否则后到的调用会在 `finally` 中删掉先到者的锁。
- 涉及破坏性磁盘或挂载操作（删除工作树、卸载 LayerFS 槽位）时，循环内每一次 `await` 之后都必须重读权威归属与运行状态，不能复用循环外拍下的路径映射快照。
