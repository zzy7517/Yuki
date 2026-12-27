# 058: 非字符串订阅过滤器导致同目标其他客户端漏收事件

2026-12-27 · PR #410（TLA-ts V1）

## 发生了什么

任意客户端发送带非字符串 `filter`（如 `[]`、`{}`、`5`、`true`、`null`）的 `subscribe` 帧时，连接不会返回错误帧，还会把无效过滤器登记进目标订阅表。随后主机向该目标广播事件时在 `matchesFilter` 抛出 `TypeError`，按 socket ID 升序排在异常订阅者之后的正常客户端全部漏收事件。

## 根因

- `packages/client-wire-proto/src/index.ts` 的 `decodeClientFrame` 仅执行 `JSON.parse(raw) as ClientFrame`，未在边界校验 `op` 与字段类型。
- `apps/host/src/pipe/connection.ts` 将未经类型校验的 `frame.filter` 直接传给 `wire.subscribe`，`wire-service.ts` 先把订阅写入 `state` 再回放事件环，导致回放抛错后订阅仍残留在观察者列表中。
- `packages/host-core/src/pipe/ring.ts` 的 `tail` 和 `matchesFilter` 假定 `filter` 为 `string | undefined`，广播循环遇到非法值时直接中断后续订阅者投递。

## 修复

- 在 `decodeClientFrame` 对所有 `ClientFrame` 变体（`ping`、`subscribe`、`unsubscribe`、`call`、`native`）执行运行时结构与类型校验，拒绝非对象、数组、未知 `op`、非字符串 `target`/`action`/`requestId` 及非字符串 `filter`。
- `connection.ts` 捕获解码异常后统一返回 `{ type: "error", message: "bad frame" }` 且不登记订阅、`handle()` 正常 resolve。
- 回归测试：`apps/host/test/pipe.test.ts` 覆盖双客户端两种 socket ID 顺序和五种非法 `filter` 类型，并验证合法字符串过滤器后续仍正常工作；TLA-ts 模型 `v1-pipe-filter-reply`、`v1-pipe-filter-events` 与重放 `v1-pipe-filter` 全部通过。

## 记住什么

1. 所有来自外部连接的 JSON 帧必须在反序列化边界做运行时形状校验，不能靠 `as` 断言把未知输入放进内部类型契约。
2. 订阅注册前先验证参数，避免半登记状态污染其他客户端的共享广播循环。
