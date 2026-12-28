# 112: 勾选较多 PR 时客户端先于主机结束等待

2026-12-28 · PR #436（合入前审阅）

## 发生了什么

一次勾选 32 个 PR，主机分 11 批读取。即使每批只用 12 秒，也要 132 秒。客户端在第 120 秒已报读取失败。

## 根因

客户端给整组读取和后续模型审查各设了相同的固定时限。单个 SSH 请求最多等待 35 秒，整组读取还需要等前面的批次完成。

## 修复

[客户端](../apps/client/src/pages/chat/workspace-pr-review.ts)和[主机](../apps/host/src/plugins/code-review/pull-requests.ts)共用[批量读取限制](../packages/client-contracts/src/host-plugins.ts)。按批次数留足读取时间，模型审查独立计时。[客户端回归](../apps/client/test/plugin-review-safety.test.ts)核对两段时限，[主机回归](../apps/host/test/linked-pr-review.test.ts)核对最大选择下的并发和顺序。

## 记住什么

验证整组请求的时限时，用最大选择数算出串行批次，再算每批最慢的那次读取。
