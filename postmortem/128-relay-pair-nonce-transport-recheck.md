# 128: 配对签名异步校验后，认领 pairNonce 漏查直连与中继通道一致

2026-12-29 · `aac529bb`（PR #456）

## 发生了什么

在设备配对握手阶段，主机需要保证为直连通道签发的 `pairNonce` 不能在中继通道消费，反之亦然。虽然签名验证前检查了 `pending.direct === leg.direct`，但在异步验签之后的原子认领步骤漏掉了通道一致性核对，留下了跨异步等待的校验不一致缺口。

## 根因

- [中继数据连接](../apps/host/src/relay/data-legs.ts) 的 `RelayDataLegs.#verifyE2eeAuth` 在 `await readDeviceKey(...)` 和 `await verifyEd25519(...)` 之前手写了一份完整检查（存在性、通道一致 `pending.direct === leg.direct`、未过期 `pending.expiresAt > now`）。
- 异步等待返回后，原子认领 `claimed = this.#pairNonces.get(auth.pairNonce)` 处又手写了第二份判断，只检查了 `claimed === undefined || claimed.expiresAt <= Date.now()`，遗漏了 `claimed.direct === leg.direct`。
- 同一安全前提在等待前后拆成两处重复条件，导致二次核查与初次校验漂移。

## 修复

- 在 [data-legs.ts](../apps/host/src/relay/data-legs.ts) 抽取单一谓词 `isPairNonceValid(pending, legDirect, now)`，统一校验非空、通道隔离（`pending.direct === legDirect`）与有效期（`pending.expiresAt > now`），在验签前与验签后的原子认领处共用同一入口。
- 新增单元测试 [relay-data-legs.test.ts](../apps/host/test/relay-data-legs.test.ts)（`isolates direct and relay pair nonces and rejects expired nonces`），覆盖直连票据走中继、中继票据走直连以及过期票据均以 `4401 invalid_pair_nonce` 拒绝。

## 记住什么

- 遵循「异步等待后重新核实操作前提」：等待前与等待后的前置条件必须复用同一个谓词函数，不手写两套容易漂移的字段判断。
- 涉及通道隔离与一次性票据的认证路径，审阅时逐项对照 `await` 边界两侧的条件集合是否完全一致。
