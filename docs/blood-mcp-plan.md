# Blood MCP 迁移记录

最初的 Linux x64 试点用独立程序转发本机 MCP。现在 Yuki 将 [Blood 模块](../native/README.md)编译为 Wasm，随主机和远端程序分发。原试点的独立二进制、环境开关、回退分支和启动基准均已移除。旧基准无法衡量当前方案的开销。

## 维护入口

- [本机直连](../packages/mcp-bridge/src/local-shim.mjs)和[远端私有套接字](../apps/remote/src/mcp-shim.ts)共用[套接字转发器](../packages/mcp-bridge/src/socket-shim.mjs)。[本机 Broker](../apps/host/src/local-daemon/local-mcp-shim.mjs)沿用二进制帧，stdio 同样通过 [Blood 分行](../native/core/mcp.blood)。
- [请求桥](../packages/mcp-bridge/src/jsonrpc-bridge.ts)负责解析 JSON、关联批量请求和处理失败。SSE 数据字段交给 Blood 提取。凭据留在持有服务的主机或守护进程内。
- [构建与验证](../native/README.md)覆盖源码摘要、生成产物和集成测试。变更分行时保留[跨块 CRLF 边界](../postmortem/092-mcp-crlf-boundary.md)用例。变更转发时验证凭据隔离、超长输入、连接关闭和请求不重发。

## 发布前检查

- [ ] 在安装后的 Mac 应用中验证签名、首次启动、本机工具调用和 SSH 重连。
- [ ] 在 Windows 安装目录验证命名管道、ConPTY 调整尺寸及会话资源统计。
- [ ] 记录新版部署下的启动耗时和多会话内存，按同一工作负载与迁移前比较。
