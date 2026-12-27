# TLA-ts 验证清单（任务 #354）

## 未决项

| 编号 | 范围                                                                   | 待确认                                                                                            |
| ---- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| V17  | [主机页签回收](../apps/host/src/tasks/browser.ts)                      | 节点引擎已独立定时回收。主机的 `sweepIdleTabs()` 只在测试和手动重放里调用，是否保留手动入口待定。 |
| D1   | [历史模型](state-machines.md#agentoccupancytla-与迁移-0059-之前的实现) | 文档已标明迁移前的适用范围，`AgentOccupancy.tla` 仍描述旧的跨聊天占用规则。                       |

## 待验证的线索

以下线索来自代码走查，行号沿用基线 `af2ea95b`。复现前先核对当前实现。运行模型和重放的方法见[工具说明](../tools/tla-ts/README.md)。

- 在真实 Chromium 中核实[导航等待](../packages/browser-engine/src/tab.ts)期间是否会收到旧文档的加载事件。
- `apps/client/src/pages/chat/stick-to-bottom.ts` 的 `:140`：被抑制（`suppressed`）期间滚离底部，`sticking` 仍然是 `true`。

## 已核实的主机线索

- [追加输入与回执](../postmortem/079-steer-order-and-receipts.md)按回复分别排队，附件准备和送达保持发送顺序，迟到回执不会写回已结束轮次。`steer-gate` 模型覆盖单轮就绪与取消，[并发测试](../apps/host/test/conversation-concurrency.test.ts)和[会话测试](../apps/host/test/session-open.test.ts)覆盖多成员与跨轮次行为。
- [任务投递](../apps/host/src/tasks/runner.ts)的 `#hand` 只有 `steer` 分支等待送达。等待之后，旧 `open` 列表仅参与 `queue` 的入队条件，两条路径互斥。[任务运行测试](../apps/host/test/task-runs.test.ts)覆盖追加被拒后的批量重试和排队消息隔离。
- [任务委派](../postmortem/078-delegation-after-probe.md)在工作区探测完成后、写入前复查发起轮次、预算和祖先深度。[聊天工具测试](../apps/host/test/conversation-tools.test.ts)覆盖探测期间前提改变。
- [插件生命周期](../postmortem/080-plugin-lifetime.md)将注册和清理绑定到每次启用的实例。`plugins` 模型检查管理器，[生命周期测试](../apps/host/test/plugin-lifetime.test.ts)检查相同输入共享一次审查、停用取消与迟到资源回收。
- [本地中继](../postmortem/100-local-relay-stop.md)在控制连接重连时复用同一监听服务，停止会等候未完成的端口绑定及关闭。[本地中继测试](../apps/host/test/relay-local.test.ts)用真实监听服务控制绑定和断开时机。
- [SSH 会话回放](../postmortem/083-stale-ssh-session-replay.md)在接回完成或失败时复查连接和请求身份。旧连接的结果无法清理新镜像或回退进度。
