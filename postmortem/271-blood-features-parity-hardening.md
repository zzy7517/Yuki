# 271: 独立 Blood 主机浏览器 MCP 假回退、目录 MCP 策略/SSE 缺失、插件事件断连与草稿/LAN 清理漂移

2027-01-02 · Blood 迁移功能域对账（#26 / #42）

## 发生了什么

独立 Blood 主机（`native/server/*.blood`）与迁移前 TypeScript 实现对账时，发现 6 处可复现的行为回归：

1. **浏览器 MCP 无伴生进程或客户端节点时返回伪造结果（P0）**：本地节点无伴生进程或客户端节点执行命令时，生产路径回退到 `dbrow_exec_local_store_command`，静默返回写死的 1×1 JPEG、空快照、假点击成功或 `eval: null`，且客户端节点未走异步延迟回复。
2. **目录 MCP `disabledTools` 未生效（P1）**：数据库与目录模型保存了 `disabledTools`，但编码、解析与本地/远端代理均未透传或在 `tools/list` / `tools/call` 中过滤拦截，已被禁用的工具仍暴露并可被智能体调用。
3. **Legacy SSE 远端 MCP 传输被降级为普通 HTTP（P1）**：`BrokerMcpServerSpec` 用布尔值 `is_http` 抹平了 `http` 与 `sse`，`host_mcp_local_bridge.blood` 未实现 `GET -> event: endpoint -> POST` 双向桥接。
4. **插件核心领域事件未接入（P1）**：`conversation:message` 与 `task:status_changed` 从未派发，`workspace:changed` 缺少工作区保存/提交触发源，且 `tasks.<id>` 空载荷 `task:updated` 未回退到目标后缀提取 `taskId`。
5. **工作区草稿清理存在分叉（P2）**：`taskWorkspace.sessionDiscard` 与 `tasks.delete` 未同步清理 `_conv_draft_attachments`、磁盘暂存附件或发出 `conversations.<id>` 的 `target:missing`（且注册表漏声明 `"conversations."` 动态前缀）。
6. **macOS `artifacts.lan` 未过滤虚拟网桥接口（P2）**：macOS 未解析 `ifconfig` 接口名，落到无接口过滤的 UDP 探测，可能选中 `bridge100`/`vmnet*` 而非真实局域网网卡。

## 根因

1. `native/server/domain_browser_mcp.blood` 保留了早期测试用的本地伪造分支 `dbrow_exec_local_store_command`，且 `domain_browser_execute_command` / `dbrow_handle_open` 未接入 `HostMcpToolCallResult.defer_reply()` 与 `browserHost.reply` 关联回调。
2. `BrokerMcpServerSpec` 缺少 `disabled_tools` 字段并以 `is_http: bool` 丢弃了 `transport: "sse"`；`broker_select_mcp_servers` 未将携带 `disabled_tools` 或 `sse` 的服务统一路由至本地/远端 UDS 代理。
3. `domain_plugins_services.blood` 仅按字面事件名直通 `task:updated` 和 `workspace:changed`，未做用户消息与任务状态变迁转换，也未跟踪每个任务的上一次状态。
4. `conversations.discardDraft`、`taskWorkspace.sessionDiscard` 与 `tasks.delete` 各自维护了一套草稿删除 SQL，缺乏唯一清理入口；`art_prev_pick_lan_ipv4` 仅在 Linux 上解析了网卡名。

## 修复

1. **删除伪造回退并接通真实异步浏览器 MCP**：删除 `dbrow_exec_local_store_command`；本机节点无伴生进程时严格 fail-closed 返回 `browser_unavailable`；客户端节点在 `DomainBrowserRuntime` 中登记 `mcp_waiters` 并返回 `defer_reply()`，由 `domain_browser_correlate_client_result`、30 秒超时清扫与节点断连统一结算，经 `host_api_flush_browser_mcp_waiters` 回写 MCP 响应并释放 `activeAgentOps`。
2. **统一 `transport` 模型并端到端执行 `disabledTools` 与 Legacy SSE**：将 `BrokerMcpServerSpec` 的 `is_http` 替换为单一 `transport: "stdio" | "http" | "sse"` 并贯通 `disabled_tools`；`broker_select_mcp_servers` 将任意 `sse` 或非空 `disabled_tools` 服务强制路由至代理；`host_mcp_local_bridge.blood` 复用 `library_mcp_oauth.blood` 的 `lib_mcp_sse_take_events` 实现 Legacy SSE 双向代理，并在 stdio/HTTP/SSE 三条路径共用 `local_proxy_intercept_client_line` 与 `local_proxy_filter_server_reply` 过滤 `tools/list` 并拒绝禁用工具的 `tools/call`。
3. **补齐插件标准领域事件**：在 `domain_plugins_services.blood` 转换用户 `message:created -> conversation:message`，按 `last_task_statuses` 发射去重的 `task:status_changed`（载荷缺 `taskId` 时回退解析 `tasks.<id>`），并在 `taskWorkspace.save`/`commit` 发射 `workspace:changed`。
4. **收拢草稿清理唯一入口与 macOS LAN 过滤**：抽取 `domain_conv_discard_draft_by_id` / `domain_conv_discard_drafts_for_task` 统一服务 `conversations.discardDraft`、`taskWorkspace.sessionDiscard`（补充 `host_registry.blood` 的 `"conversations."` 动态前缀）与 `tasks.delete`；在 `domain_artifacts_preview.blood` 新增 `art_prev_parse_ifconfig_out`，在 macOS 上解析 `ifconfig` 后复用 `art_prev_pick_lan_ipv4_from` 过滤虚拟网卡。
5. **回归测试**：在 `w3c5_browser_tests.blood`、`w3a1_mcp_broker_tests.blood`、`w3c8_plugins_tests.blood`、`w3c2_workspace_tests.blood`、`w3c4_artifacts_tests.blood` 新增全套无头临时目录回归测试，并通过撤回验证确认每条用例在缺失修复时失败。

## 记住什么

1. **生产路径绝不保留假回退**：测试桩或占位实现一旦混入生产分支，就会把真实故障伪装成成功返回；无执行后端必须显式 fail-closed。
2. **协议枚举不用布尔降维，同类策略只留唯一入口**：用 `is_http: bool` 折叠多传输类型或把草稿清理散落在三个 handler 里，都会在后续演进中制造静默分叉。
3. **异步跨端调用必须闭环超时与断连**：凡是走 `defer_reply()` 的等待表，都要在同一提交里覆盖正常回执、超时清扫与对端断连三条结算路径，并同步回收计数/锁状态。
