# 144: 草稿首发丢回执无法幂等重试、中继重开误判主机在线、插件卸载重装复活旧代次令牌

2026-12-29 · Wave 3 Surface (`T10` / `T11` / `T13`) 审查修复

## 发生了什么

对 Wave 3 `native/server/` 三个原生引擎（聊天、配对中继、扩展与工件）的边界审查复现了三类状态持久性与生命周期错误：

1. **T10 草稿首发丢回执后无法幂等重试**：`conv_draft_promote` 提交首条消息后立即从内存草稿表移除草稿；若网络或客户端丢失回执并携带原 `(conversation_id, client_id)` 重试，函数先查内存草稿，直接返回 `draft_not_found` 而非已提交消息。
2. **T11 重开 SQLite 数据库后旧 `online = 1` 仍被当作活连接**：`relay_hosts.online` 持久化在磁盘表中，服务重启或重开数据库后，在主机尚未重新建立实时连接前就能兑换邀请或访问设备。
3. **T13 同名插件卸载重装后旧代次令牌重新生效**：`ext_uninstall_plugin` 删除 `ext_plugins` 行后，重新注册同名 `plugin_id` 时 `generation` 归零，首次激活再次分配 `generation = 1`，导致卸载前签发的旧令牌在 `ext_verify_token` 中重新通过校验。

## 根因

- `conversations_engine.blood` 的 `conv_draft_promote` 将内存草稿查表放在数据库 `(conversation_id, client_id)` 幂等查重之前，把易失的内存状态当成了请求是否已提交的前置门禁。
- `relay_pairing.blood` 将进程内的连接存活状态（ephemeral liveness）写进了持久化身份表 `relay_hosts`，把跨重启的静态主机身份与进程内实时连接混为一谈。
- `extensions_engine.blood` 把插件代次仅存放在随卸载删除的 `ext_plugins` 主表，缺少跨卸载保留的单调代次账本。

## 修复

- **T10（`native/server/conversations_engine.blood`）**：在 `conv_draft_promote` 的 `BEGIN IMMEDIATE` 事务内优先按 `client_id` 查 `conv_messages`——若命中同会话同作者则直接返回 `deduplicated = true` 的已提交结果（跨会话复用仍拒 `client_id_taken`），未命中再消费内存草稿并原子提交。
- **T11（`native/server/relay_pairing.blood`）**：移除持久化表 `relay_hosts` 中的 `online` 存活字段，改为由当前 SQLite 连接独占的 `TEMP TABLE relay_live_hosts (relay_host_id, conn_epoch, connected_at)` 绑定实时连接存活；数据库关闭重开后临时表自动清空，在主机重新建立连接前，邀请兑换与设备访问一律返回 `HostOffline`。
- **T13（`native/server/extensions_engine.blood`）**：新增随插件表独立存储的持久化单调代次表 `ext_plugin_generations (plugin_id PRIMARY KEY, last_generation)`；激活时取 `MAX(ext_plugins.generation, ledger) + 1` 并写回账本，卸载仅删 `ext_subscriptions` 与 `ext_plugins` 而保留代次高水位，保证卸载重装后的新代次严格递增、旧令牌永久失效。
- 在 `native/server/surface_tests.blood` 永久合入三条 `spec-review` 回归测试（`spec-review draft resend after lost reply`、`spec-review relay restart`、`spec-review plugin reinstall`）及探针复核。

## 记住什么

- **幂等查重必须先于易失内存前提**：凡是提交后会销毁临时草稿/一次性对象的入口，重试时必须先按持久幂等键查已提交结果。
- **进程内连接存活绝不写入持久化主表**：身份与凭据持久化，连接存活绑定当前进程/连接句柄，重启默认离线直到真实重连。
- **单调代次（fencing token）必须跨删除保留高水位**：删除主实体记录绝不能重置代次计数器，否则同名重建会复活历史句柄。
