# 270: 客户端复合偏好在水合完成前写入被旧快照覆盖，并发保存乱序落盘

2027-01-02 · 本地排查

## 发生了什么

用户在客户端启动、异步持久化存储尚未完成水合（hydration）前修改通知偏好、本地主题、侧栏分组折叠/排序、任务列表或浏览器桥接配置时，一旦初始异步读取返回，整份复合偏好会被旧磁盘快照覆盖，或者提前写入的新对象抹掉磁盘上其他字段/主机的既有配置；此外多次快速修改触发的异步 `Storage.setItem()` 可能乱序落盘，且读取损坏或失败时仍可能覆写原存储。

## 根因

1. [stored.ts](../apps/client/src/services/stored.ts) 的 `createStoredSignal` 仅提供全量替换的 `set(next)`，调用后直接标脏并丢弃在途异步读取，导致 `set({ ...get(), field })` 在水合前覆盖同对象上的其他持久化字段，且写入之间无串行队列。
2. [browser-host-bridge.ts](../apps/client/src/services/browser-host-bridge.ts) 与 [local-themes.ts](../apps/client/src/components/local-themes.ts) 各自手写异步 load/save，复现了相同的水合覆盖与乱序写入竞态；在 [stored.ts](../apps/client/src/services/stored.ts) 水合完成路径里，若 `settled = true` 晚于 `value.set()` / `onApply()` 设置，水合回调或响应式 `effect` 同步触发的 `update()` 还会滞留在队列中无法落盘。

## 修复

- 在 [stored.ts](../apps/client/src/services/stored.ts) 为 `createStoredSignal` 实现水合安全的 `update(mutator)`：水合前在内存乐观应用并缓存 mutator（含默认态看似无变化的写操作），水合返回后先排空并重放到磁盘基线、先设 `settled = true` 与 `value.set()` 再开放 `ready(true)`/`onApply()`，并通过合并串行写队列落盘；初始读取异常时丢弃缓冲写回，保护损坏前磁盘数据。
- 将 [notification-preferences.ts](../apps/client/src/services/notification-preferences.ts)、[browser-host-bridge.ts](../apps/client/src/services/browser-host-bridge.ts)、[local-themes.ts](../apps/client/src/components/local-themes.ts)、[group-fold.ts](../apps/client/src/navigation/group-fold.ts)、[group-sort-preference.ts](../apps/client/src/navigation/group-sort-preference.ts) 与 [work-list.ts](../apps/client/src/navigation/work-list.ts) 全部迁移到 `createStoredSignal.update()`，删除重复的手写读写逻辑。
- 在 [stored-hydration-race.test.tsx](../apps/client/test/stored-hydration-race.test.tsx) 覆盖水合前修改、读取失败保护与 `onApply`/响应式同步写入 5 条回归用例。

## 记住什么

- 客户端所有异步水合的复合偏好存储必须统一走 `createStoredSignal.update()` 增量重放与串行写队列，禁止在水合回调里无条件覆盖或各模块自写 async load/save。
- 异步初始化完成后必须先将状态机置为已就绪（`settled = true`）并更新数据，再触发外部观察者与 `onApply` 回调，避免重入写入落进已关闭的缓冲队列。
