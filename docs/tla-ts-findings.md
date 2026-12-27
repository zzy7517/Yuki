# TLA-ts 验证清单（任务 #354）

## 未决项

| 编号 | 范围                                                                   | 待确认                                                                                            |
| ---- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| V17  | [主机页签回收](../apps/host/src/tasks/browser.ts)                      | 节点引擎已独立定时回收。主机的 `sweepIdleTabs()` 只在测试和手动重放里调用，是否保留手动入口待定。 |
| D1   | [历史模型](state-machines.md#agentoccupancytla-与迁移-0059-之前的实现) | 文档已标明迁移前的适用范围，`AgentOccupancy.tla` 仍描述旧的跨聊天占用规则。                       |

## 待验证的线索

以下线索来自代码走查，行号沿用基线 `af2ea95b`。复现前先核对当前实现。运行模型和重放的方法见[工具说明](../tools/tla-ts/README.md)。

- 在真实 Chromium 中核实[导航等待](../packages/browser-engine/src/tab.ts)期间是否会收到旧文档的加载事件。
- [`apps/host/src/conversations/engine.ts`](../apps/host/src/conversations/engine.ts) 的 `:1119-1125`：对每个 target 的 `await this.trySteer(...)` 是顺序的。一个正在冷启动的 target 会拖住另一个 target 的 steer，直到它这一轮结束。steer 的先后取决于 `messageFor`（`:1429`）的解析顺序，不是发送顺序。
- [`apps/host/src/tasks/runner.ts`](../apps/host/src/tasks/runner.ts) 的 `:568`、`:586-592`：`open` 列表在门控等待之前读出来，等待之后接着用。
- [`apps/host/src/sessions/index.ts`](../apps/host/src/sessions/index.ts) 的 `:1551-1568`：`Live.steer` 在 `await` 之后把文本并进 `await` 之前捕获的那一轮（#314 之前就有）。
- [`apps/host/src/ssh/runtimes.ts`](../apps/host/src/ssh/runtimes.ts) 的 `:1384-1429`：`#replay` 在 `await` 之后不复查程序是否还是同一个；它的 catch 会删掉镜像。
- [`apps/host/src/relay/bridge.ts`](../apps/host/src/relay/bridge.ts) 的 `:457`、`:475`、`:506`、`:561-562`：没连上时 `startLocal` 会再起一个服务，丢下前一个。`:609`：绑定还没完成，`stop()` 就返回了。
- [`apps/host/src/tasks/tools.ts`](../apps/host/src/tasks/tools.ts) 的 `:1274-1290`：委派深度在 `beforeCreate` 里没有复查。
- [`apps/host/src/plugins/code-review/index.ts`](../apps/host/src/plugins/code-review/index.ts) 的 `:226-234`：同一份输入并发的两次 review 都会花掉一个 reviewer 会话，后写的覆盖先写的。插件停用时正在跑的 run 会继续，并写已经关闭的 store。
- `apps/host/src/plugins/manager.ts` 的 `:295-297`：停用之后调用 `ctx.track`，disposer 永远不会跑。现有插件都只在 `activate` 里登记。
- `apps/client/src/pages/chat/stick-to-bottom.ts` 的 `:140`：被抑制（`suppressed`）期间滚离底部，`sticking` 仍然是 `true`。
