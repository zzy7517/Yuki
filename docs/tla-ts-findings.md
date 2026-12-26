# TLA-ts 验证清单（任务 #354）

任务 #354（2026-12-24）用 [TLA-ts](https://tla-ts.com) 对最新主线做了一轮只读的形式化验证。这里留下确认的违规、验证过没有问题的范围，以及还没验证的线索。每条写位置、违反的规则、触发步骤、证据和建议修法。修掉一条就删掉那一节和总表里那一行，提交说明里写编号。

这一轮和[隐式状态机](state-machines.md)（任务 #314）的做法不同。那一轮是照代码手写 TLA+ 规格；这一轮把 TypeScript 源码直接交给 TLA-ts（npm 包 `tla` 0.0.24），由它转译成 TLA+ 后穷举。检查器加载不了的模块（依赖里有 Node 内置模块或第三方包）改用真实代码做 Node 重放。

怎么读：

- 「位置」里的行号对应基线 `af2ea95b`（origin/main，2026-12-24）。之后代码动过，行号可能对不上，按文件和函数名找。
- 「证据」有三种。**穷举**：真实代码在检查器里跑遍了有界的状态空间，结论只覆盖写下的不变量和写下的范围。**重放**：真实代码在普通 Node 里按步骤驱动到了坏结果，说明代码对这种交错没有防护，不说明生产里多常发生。**读代码**：只读了源码，没有运行。
- 「严重度」是验证时估的。中：用户看得见的错误行为，或写明的上限被突破。低：要特定的条件才触发，或影响小。
- 「建议修法」只是建议。动一条之前先自己再看一眼代码。

一共 17 条违规、2 处文档与代码不一致：穷举确认 3 条（V1–V3），重放确认 12 条（V4–V15），部分成立 2 条（V16–V17）。另有 9 组模块验证后没有发现违规（第 7 节）。

## 1. 总表

| 编号 | 问题                                                                     | 位置                                                              | 证据                 | 严重度       |
| ---- | ------------------------------------------------------------------------ | ----------------------------------------------------------------- | -------------------- | ------------ |
| V1   | 订阅的 `filter` 不是字符串：半成功、不报错，之后该 target 的事件全部丢失 | `apps/host/src/pipe/connection.ts`                                | 穷举、重放           | 中           |
| V2   | 原生子智能体的步骤预算被突破，而且不声明                                 | `apps/host/src/sessions/native-children.ts`                       | 穷举、重放           | 低           |
| V3   | 聊天时间线把内容长高当成用户上滑，脱离贴底                               | `apps/client/src/pages/chat/stick-to-bottom.ts`                   | 穷举（条件未确认）   | 中（待确认） |
| V4   | 接管被拒后，页签卡在「agent 控制」，不能被驱逐                           | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 中           |
| V5   | 并发开页签绕过数量上限                                                   | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V6   | 节点返回重复的页签 id 时，节点上的页签被遗留                             | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V7   | 引擎：共享的浏览器上下文被释放两次，兄弟页签的上下文被销毁               | `packages/browser-engine/src/engine.ts`                           | 重放                 | 中           |
| V8   | 引擎：页签已经关闭，`navigate` 仍然报成功                                | `packages/browser-engine/src/tab.ts`                              | 重放                 | 低           |
| V9   | 引擎：空闲回收用旧的名单，关掉了刚有人看的页签                           | `packages/browser-engine/src/engine.ts`                           | 重放                 | 中           |
| V10  | runner：清理旧引擎期间新开的页签脱离了跟踪                               | `packages/browser-engine/src/node-runner.ts`                      | 重放                 | 中           |
| V11  | 引擎：弹窗的弹窗既不被收养，也不被关闭                                   | `packages/browser-engine/src/engine.ts`                           | 重放                 | 低           |
| V12  | 引擎：旧文档的 load 事件让新的导航提前报成功                             | `packages/browser-engine/src/tab.ts`                              | 重放（条件未证实）   | 低           |
| V13  | 引擎：导航之后冒出一个属于旧页面的下拉框                                 | `packages/browser-engine/src/tab.ts`                              | 重放                 | 低           |
| V14  | SSH 主机改名，页签被当成「节点断开」关掉                                 | `apps/host/src/ssh/browsers.ts`                                   | 重放（时机是读代码） | 低           |
| V15  | 桌面客户端的名字可以顶掉 SSH 别名                                        | `apps/host/src/tasks/browser-registry.ts`                         | 重放                 | 中           |
| V16  | state 帧的修订键不含 title、loading、consoleErrorCount                   | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V17  | `TaskBrowsers.sweepIdleTabs()` 在生产里没有调用者                        | `apps/host/src/tasks/browser.ts`                                  | 读代码               | 低（死代码） |
| D1   | `AgentOccupancy.tla` 对应的 `busyElsewhere` 已经不拦任何东西             | `docs/state-machines.md`、`apps/host/src/conversations/engine.ts` | 读代码               | 文档         |
| D2   | 事件 `at` 的「严格递增」在同一毫秒里不成立                               | `apps/host/src/pipe/wire-service.ts`                              | 读代码               | 文档         |

## 2. 建议先做的

按影响排，是验证时的判断。

1. **V7。** 第 3、4 步的先后是固定的，不依赖时序；一个弹窗自己关掉，就可能带走同一个上下文里的所有页签。
2. **V4。** 接管超时一次，页签就不能再被驱逐；同一个 scope 到了上限，就开不了新页签。
3. **V9、V10。** 用户正在看的页签被回收；活着的页签从账上消失，守护进程可能因此在一个页签还开着时通过 `ifIdle` 停止。
4. **V15。** SSH 节点离线时，同名的选择符把页签静默地开到另一台机器上。
5. **V1、V2。** 修法小，各补一个用例。
6. **V3。** 先在真机确认列表的事件顺序，再决定改不改。

## 3. 穷举确认的

### V1 订阅的 `filter` 不是字符串：半成功、不报错，之后该 target 的事件全部丢失

- 位置：[`apps/host/src/pipe/connection.ts`](../apps/host/src/pipe/connection.ts) 的 `:108-111`（`applyOne` 的 subscribe 分支，不校验，也不在 try/catch 里）；[`apps/host/src/pipe/ring.ts`](../apps/host/src/pipe/ring.ts) 的 `:42`（`tail`）和 `:61`（`matchesFilter`）；[`apps/host/src/pipe/wire-service.ts`](../apps/host/src/pipe/wire-service.ts) 的 `:235`（`event`）、`:241`（`eventTo`）、`:259-280`（`subscribe`）；[`apps/host/src/pipe/state-sender.ts`](../apps/host/src/pipe/state-sender.ts) 的 `:156-159`（把 filter 原样存下来）。
- 违反的规则：`connection.ts:14`「A bad frame is an error frame, not a disconnect」。另外，一个订阅不该让别的订阅者断流。
- 触发步骤（穷举，真实的连接处理接真实的 `createWire`）：
  1. 客户端连上，收到 `hello`。
  2. 客户端发 `{"op":"subscribe","target":"t","filter":[]}`。快照已经发出；接着 `tail(filter)` 里抛 `TypeError`，`handle()` 以 `TypeError` 结束。没有任何 error 帧，而订阅已经登记上了。
  3. 宿主对该 target 发任何事件，`matchesFilter` 抛 `TypeError`，分发循环中断。
  4. 该 target 的所有订阅者（filter 正常的也一样）收不到 `wire.event` 发的事件，直到这个 socket 断开或者退订。
- 证据：穷举，17 个状态里找到；另一次 3 个状态的搜索确认坏帧没有换来 error 帧。重放（`filter` 为 `null`、`[]`、`5`、`{}`、`true`）：`null` 时 `handle()` 正常结束；其余四种以 `TypeError` 拒绝，但快照已经发出；之后 `wire.event` 抛错，同一个 target 上 filter 正常的第二个订阅者收不到事件。`eventTo` 不受影响。
- 受影响的调用方：`tasks/browser.ts` 里 11 处 `wire.event`，`tasks/terminal.ts:301`、`:309`，`tasks/browser-nodes.ts:753`，`tasks/index.ts:2274`。
- 条件：官方客户端从不发 `filter`（`packages/client-contracts/src/wire.ts:461`、`:510`），所以只有非官方客户端、脚本或开发面板会触发。
- 建议修法：`applyOne` 的 subscribe 分支先校验 `filter`（只接受字符串或 `undefined`），不是就回 error 帧，并且不登记；`matchesFilter` 和 `tail` 把坏 filter 当作没有 filter，不抛错。
- 修好后怎么验证：[`apps/host/test/pipe.test.ts`](../apps/host/test/pipe.test.ts) 的 `:167` 已经有「不是帧的帧 → error 帧」的用例，照它加一例 subscribe 带 `filter: []`；再断言之后 `wire.event` 不抛错，另一个订阅者照常收到事件。

### V2 原生子智能体的步骤预算被突破，而且不声明

- 位置：[`apps/host/src/sessions/native-children.ts`](../apps/host/src/sessions/native-children.ts) 的 `:1293-1337`（`#appendTextStep` 把文本合并进最后一条文本步骤的分支）；规则在同文件的 `:29-30`。
- 违反的规则：`MAX_CHILD_TOTAL_BYTES` 的注释「Maximum serialized UTF-8 byte budget for a single native child's steps payload」。
- 原因：准入按原始 UTF-8 字节算（`:1319-1325` 的 `Buffer.byteLength(slice, "utf8")`），记账按 JSON 序列化之后的字节算（`:1332-1333` 的 `utf8Bytes(last)`）。JSON 里一个 `"` 或 `\` 占 2 字节，一个控制字符占 6 字节。新建步骤的路径有 `#tryPushStep`（`:1242-1256`）复查，合并的路径没有。
- 触发步骤（穷举，限额调小到预算 150 字节、每条文本步骤 24 个字符）：
  1. 子智能体启动（`task_started`）。
  2. 同一条消息里来了 10 个控制字符：新建一条文本步骤，载荷 112 字节。
  3. 同一条消息里又来 10 个控制字符：合并。剩余 40 字节，不小于原始的 10 字节，放行；记账却加了 60。载荷 172，超过预算 150。
  4. 子智能体没有标 `truncated`，也没有 `size_limit`。
- 证据：穷举，44 个状态里找到。用文件自己的限额重放（仓库里的原文件）：8 段文本之后载荷 160,224 字节，预算 131,072，超出 29,152 字节（22%），仍然没有标 `truncated`。
- 条件：同一条消息里流式追加、JSON 转义多的文本，比如代码（引号和反斜杠多），或者带控制字符的终端输出。超出量最多约一步的转义差（控制字符约 40KB）。丢的不是数据，是写明的上限。
- 建议修法：合并路径的准入也按 JSON 字节算；或者记账之后复查预算，超了就裁掉多出来的部分，并记 `size_limit`。
- 修好后怎么验证：[`apps/host/test/native-children.test.ts`](../apps/host/test/native-children.test.ts) 里按上面的步骤喂文本，断言 `Buffer.byteLength(JSON.stringify(rec.steps))` 不超过 `maxTotalBytes`。

### V3 聊天时间线把内容长高当成用户上滑，脱离贴底

- 位置：[`apps/client/src/pages/chat/stick-to-bottom.ts`](../apps/client/src/pages/chat/stick-to-bottom.ts) 的 `:159-169`（`onScroll` 里「first scroll event」那个分支）；规则在同文件的 `:10-11`。
- 违反的规则：文件头「Streaming height growth (`contentHeight` grows while `scrollTop` stays flat) never detaches」。
- 触发步骤（穷举）：
  1. 时间线刚启动，或者刚被 `reset()` 过（[`conversation-timeline.tsx`](../apps/client/src/pages/chat/conversation-timeline.tsx) 的 `:434`、`:470`）：贴着底，还没收到过 scroll 事件。
  2. 内容长高 30px，滚动位置没动。
  3. 列表送来第一个 scroll 事件（scrollTop 100、contentHeight 230、viewportHeight 100）。代码没有基线可比，把离底的距离 30 当成上滑量累加；它不小于 24，立即脱离：返回 `detachedByUser: true`，`onStickingChange(false)`。
- 证据：穷举，7 个状态里找到。有了基线之后，同样的增长不会脱离（另一次穷举确认，见第 7 节）。
- 条件：取决于列表是不是总在内容增长之前送来第一个 scroll 事件。这一点**没有在真机验证**；穷举只说明代码对「先长高、后送事件」这种顺序没有防护。列表用的是 `initialScrollAtEnd`（`conversation-timeline.tsx:664`）。如果条件成立，打开一个正在流式输出的会话时，时间线会停在「新消息」按钮上，不跟着走。
- 建议修法：第一个 scroll 事件只建立基线，不把距离当成上滑量。先在真机确认，再决定改不改。
- 修好后怎么验证：[`apps/client/test/stick-to-bottom.test.ts`](../apps/client/test/stick-to-bottom.test.ts) 加一例：`onScroll` 之前内容先长高 24px 以上，第一个 `onScroll` 的 `detachedByUser` 是 `false`。

## 4. 重放确认的

这些模块检查器加载不了。做法是用仓库自己的测试桩（[`packages/browser-engine/test/fake-cdp.ts`](../packages/browser-engine/test/fake-cdp.ts) 里的假 CDP 服务，内存里的 SSH 节点和桌面客户端，注入了时钟和调度的 `createWire`）在普通 Node 里驱动真实源码，每一步打印状态。重放脚本在 `tools/tla-ts/replay/`，跑法见 [`tools/tla-ts/README.md`](../tools/tla-ts/README.md)。没有启动浏览器、socket、数据库或子进程。

### V4 接管被拒后，页签卡在「agent 控制」，不能被驱逐

- 位置：[`apps/host/src/tasks/browser.ts`](../apps/host/src/tasks/browser.ts) 的 `:1188-1245`（`#applyControl`；快照在 `:1192-1194`，回滚在 `:1233-1239`）。相关：`:845-897`（`executeCommand` 的计数）、`:1410-1431`（`#mergeNodeState`）、`:1286`（驱逐条件）。规则在同文件的 `:10-11`。
- 违反的规则：`:10-11`「HITL control with refcounted `activeAgentOps` and rollback on failure」；`:1234` 的注释「Roll back local control state when the execution node rejects the transition」。
- 触发步骤：
  1. agent 的点击在途：`activeAgentOps` 是 1，`control` 是 `"agent"`，标签是「Worker」。
  2. 用户接管：`#applyControl` 记下 `prevControl = "agent"`，写入 `human`，然后 `await node.command`。
  3. 点击完成，节点报告页签空闲：计数归零，`control` 变成 `idle`。
  4. 节点拒绝接管（例如 `browser_timeout`）：catch 把 control、标签、state 整体恢复成第 2 步之前的值。于是 `control` 是 `"agent"`，计数却是 0。
- 证据：重放。第 4 步之后 `list()` 显示 `control=agent`、标签「Worker」。同一个 scope 上限为 1 时再开一个页签，报 `browser_limit_reached`，宿主没有请节点做任何事；一个健康的 idle 页签在同样的上限下会被驱逐、让位。
- 影响：这个页签不可驱逐（`:1286` 只驱逐 idle 的）；宿主记的 url、title 退回到点击之前；回滚不向客户端发任何帧。要到下一次 agent 写操作完成，或者下一个节点状态事件，才复位。
- 条件：接管命令在途，然后失败。已经离线的节点不算（`:1222-1223` 直接跳过）。
- 建议修法：回滚之前看计数。等待期间计数已经归零的话，恢复成 `idle`，并补发一次状态。
- 修好后怎么验证：[`apps/host/test/browser-r3-regressions.test.ts`](../apps/host/test/browser-r3-regressions.test.ts) 里已经有回滚的用例，只覆盖了 `await` 期间没有别的动作的情况。加一例：`await` 期间让在途的 agent 点击完成。

### V5 并发开页签绕过数量上限

- 位置：`tasks/browser.ts` 的 `:494`（检查上限）、`:502-512`（`await node.open`）、`:530`（登记）、`:1247-1279`（`#enforceTabLimits`）。规则在同文件的 `:10`。
- 违反的规则：`:10`「Enforces workspace/node tab caps」。
- 触发步骤：scope 的上限是 1。两个 `open()` 相继进入，都通过了 `#enforceTabLimits`（这时都数到 0 个页签），都 `await node.open`。依次返回并登记之后，scope 里有 2 个页签。之后每开一个只驱逐一个，数量停在 2。
- 证据：重放。对照：每个 `open()` 等上一个结束再开始，数量停在 1。
- 条件：第二个 `open()` 在第一个登记之前到达。`browserOpen` 是无序 op（[`apps/host/src/pipe/browser-ops.ts`](../apps/host/src/pipe/browser-ops.ts) 的 `:137-181`），同一条连接上的两次调用可以同时在途；窗口是一次 `node.open` 往返。
- 建议修法：在途的 open 也占名额（`#enforceTabLimits` 数上它们），或者登记之后复查一次上限。
- 修好后怎么验证：[`apps/host/test/browser-orchestration.test.ts`](../apps/host/test/browser-orchestration.test.ts) 里的上限用例只测了顺序打开。加一例：节点压住 `browser.open` 的应答，两次 `open()` 互不等待。

### V6 节点返回重复的页签 id 时，节点上的页签被遗留

- 位置：`tasks/browser.ts` 的 `:530` → `:1307-1314`（`#registerTab` 抛 `browser_policy_denied`）。对照 `:514-528`。
- 违反的规则：`:514` 的注释「Re-check lifecycle after async node.open() to prevent orphaned tabs」的意图：没登记成功的 open，不该在节点上留下页签。
- 触发步骤：节点对第二次 `browser.open` 返回一个宿主已经登记的 id → `#registerTab` 抛 `browser_policy_denied` → 节点上新开的页签没有人去关，宿主也没再发 `browser.close`。
- 证据：重放。对照：同一条 open 路径上，节点在 `await` 期间消失时，宿主会发 `browser.close`。
- 条件：需要会复用 id 的节点，也就是 `:1307-1308` 的注释里说的「compromised/buggy」节点。
- 建议修法：`#registerTab` 拒绝时，像 `:514-528` 那样请节点关掉刚开的页签。

### V7 引擎：共享的浏览器上下文被释放两次，兄弟页签的上下文被销毁

- 位置：[`packages/browser-engine/src/engine.ts`](../packages/browser-engine/src/engine.ts) 的 `:992-1007`（`#attachAndRegisterTab` 的 catch 无条件释放上下文）、`:1356-1392`（`#closeTabInternal`，关页签时已经释放过一次）、`:1266-1283`（`#releaseContext`，引用计数到 0 就发 `Target.disposeBrowserContext`）。规则在同文件的 `:4`。
- 违反的规则：`:4` 里按需的 incognito 和共享的命名隔离上下文；[`packages/browser-engine/test/engine-lifecycle.test.ts`](../packages/browser-engine/test/engine-lifecycle.test.ts) 的 `:264`「Closing t1 must NOT dispose the shared context while t2 is still alive」。
- 触发步骤：
  1. 页签 A 在隔离上下文 X 里，引用计数是 1。
  2. 打开同一个上下文的页签 B：引用计数 2，B 停在 `initialize()` 里。
  3. B 的 target 被销毁（`:707-722`）：`#closeTabInternal` 同步把计数减到 1。
  4. `initialize()` 因此失败，catch 里再释放一次：计数 0，发出 `Target.disposeBrowserContext`。A 还活着，它的上下文没了。
- 证据：重放。第 3 步之后 `disposeBrowserContext` 的调用是 0 次，第 4 步之后是 1 次，A 仍在 `listTabs()` 里。第 3 步是事件处理器里的同步调用，第 4 步在微任务里，先后是固定的。incognito 的父页签加一个打开后立刻关掉的弹窗也走到这里（`:1042-1045`）。上下文被销毁之后里面的页签跟着关闭，这一步在重放里是模拟的。
- 建议修法：catch 里只在页签还没有被关闭过的时候才释放上下文。
- 修好后怎么验证：`engine-lifecycle.test.ts` 加一例：两个页签共享上下文，第二个停在 `initialize()` 里时送来它的 `targetDestroyed`，断言 `disposeBrowserContext` 的调用是 0 次。

### V8 引擎：页签已经关闭，`navigate` 仍然报成功

- 位置：[`packages/browser-engine/src/tab.ts`](../packages/browser-engine/src/tab.ts) 的 `:778-781`（只看 `outcome.timedOut`）；页签销毁时等待器以 `cancelled: true` 结束（`:2364-2366`）；runner 原样透传结果（[`packages/browser-engine/src/node-runner.ts`](../packages/browser-engine/src/node-runner.ts) 的 `:1469-1483`）。
- 违反的规则：引擎自己的约定：对已关闭页签的操作以 `TAB_NOT_FOUND` 失败（`tab.ts:2773-2780`）。
- 触发步骤：`navigate` 发出 `Page.navigate`，等待 load → 页签被销毁（用户关闭、被回收、target 销毁）→ `navigate` 正常返回，`loadError: null`。
- 证据：重放。三种销毁方式（直接 `dispose`、`engine.closeTab`、`targetDestroyed`）结果相同。对照：对已经关闭的页签调用 `navigate`，以 `TAB_NOT_FOUND` 拒绝。
- 条件：销毁发生在 `Page.navigate` 应答之后。发生在应答之前的话，会以 `CDP_DISCONNECTED` 拒绝。
- 建议修法：`navigate` 在等待之后也看 `cancelled`；页签已经关闭，就以 `TAB_NOT_FOUND` 拒绝。
- 修好后怎么验证：`packages/browser-engine/test/` 里（用 `fake-cdp.ts`）加一例：压住 load 事件，在 `navigate` 等待期间销毁页签。

### V9 引擎：空闲回收用旧的名单，关掉了刚有人看的页签

- 位置：`engine.ts` 的 `:459-480`（`sweepIdleTabs`）。回收按 `tabSweepIntervalMs` 定时跑（`:1432-1441`）。规则在同文件的 `:8`。
- 违反的规则：`:8`「idle tab reaping」；`engine-lifecycle.test.ts:142` 的用例标题「reaps idle unviewed tabs after tabIdleTimeoutMs while keeping viewed tabs alive」。
- 触发步骤：两个页签都过了空闲阈值，`sweepIdleTabs` 一次算出名单 `[A, B]` → 关 A 时 `await Target.closeTarget` → 这期间用户 attach 到 B，或者 agent 开始在 B 上导航 → 循环到 B 时不复查条件，直接关。
- 证据：重放。A 停在 `closeTarget` 时 B 是 `viewerCount=1`，回收仍然返回 `["A","B"]`，B 已经 `isDisposed`。
- 条件：同一轮至少两个页签到期。单个页签的销毁是同步的，中间插不进别的动作。
- 建议修法：循环里对每个页签重新检查 `:467-470` 的四个条件。LRU 驱逐挑选候选时会重新检查（`:1322-1337` 的 `#pickEvictionCandidate`），回收这条路没有。
- 修好后怎么验证：`engine-lifecycle.test.ts` 加一例：两个到期的页签，压住第一个的 `closeTarget`，这期间给第二个 attach 一个观看者。

### V10 runner：清理旧引擎期间新开的页签脱离了跟踪

- 位置：`node-runner.ts` 的 `:984-1000`（`closeAllInternal`）。相关的注释在 `:1320-1321`：「Serialize open() so concurrent opens never bypass limits, double-evict victims, or race with tick() during cold start」。
- 违反的规则：[`apps/remote/test/browsers.test.ts`](../apps/remote/test/browsers.test.ts) 的 `:1178`「refuses daemon.stop({ ifIdle: true }) while live browser tabs exist and succeeds once closed」；闸门在 [`apps/remote/src/daemon/daemon.ts`](../apps/remote/src/daemon/daemon.ts) 的 `:2012`。
- 触发步骤：
  1. 引擎 1 上有页签 t1。
  2. `tick()`（`:2207-2209`）进入 `closeAll("idle_timeout")`：先清空 `engines`，再 `await engine.close()`。
  3. 这个窗口里来了 `open()`：新建引擎 2，打开 t2 并登记。
  4. 引擎 1 关完，`closeAllInternal` 接着执行 `tabs.clear()`，把 t2 也清掉。
- 证据：重放。第 4 步之后 `hasLiveTabs()`（`:2234-2236`）是 `false`、`activeTabs` 是 0，而引擎 2 上有一个活页签；对它的命令报 `unknown_browser`；客户端收不到 `closed` 推送。
- 条件：`open()` 要在旧引擎的 `close()` 完成之前结束 `openTab`。慢退出的 Chromium 加上快速重开时可能。
- 建议修法：`closeAllInternal` 结束时只清这次关闭的那些引擎名下的页签；或者 `closeAll` 进行中时让 `open()` 排队等它。
- 修好后怎么验证：`browsers.test.ts` 加一例：压住旧引擎的 `Target.closeTarget`，这期间 `open()`，断言之后 `hasLiveTabs()` 是 `true`。

### V11 引擎：弹窗的弹窗既不被收养，也不被关闭

- 位置：`engine.ts` 的 `:688-702`（`Target.targetCreated` 的处理）。规则在同文件的 `:6`。
- 违反的规则：`:6`「Real adoption of popup tabs … so `openedTabIds` always holds usable `tabId`s」。
- 触发步骤：
  1. A 打开弹窗 popup_1，收养停在 `Target.attachToTarget`（`:935-938`）。
  2. popup_1 又开出一个页签：它的 opener 已经映射了 tab id，但还没登记进 `#tabs`（登记在 `:980`），处理函数直接跳过。
  3. 这个页签一直开着，引擎不知道它，它也不计入上限。
- 证据：重放。对照：等 popup_1 收养完成之后再来一个同样的弹窗，它被收养，`tabOpened` 事件里有它。
- 建议修法：opener 已经映射但还没登记时，记住这个 target，等 opener 登记之后再收养；或者直接关掉它。

### V12 引擎：旧文档的 load 事件让新的导航提前报成功

- 位置：`tab.ts` 的 `:2370-2372`（`Page.loadEventFired` 的监听不分 frame，也不分 loader）、`:778-781`。
- 触发步骤：`navigate` 发出 `Page.navigate`，新文档还在加载 → 旧文档的 `Page.loadEventFired` 到达 → 等待器完成，`navigate` 报成功，`loadError: null`。
- 证据：重放。那个 load 事件是手工注入的。
- 条件：Chromium 是否真的会在新导航进行中送出旧文档的 load 事件，**没有证实**。
- 建议：先确认。成立的话，让等待器记下这次导航的 loader id，只认它的 load 事件。

### V13 引擎：导航之后冒出一个属于旧页面的下拉框

- 位置：`tab.ts` 的 `:1616-1632`（导航时清掉已经登记的下拉框）、`:1726-1728`（探测返回之后只复查 `isDisposed`）、`:1771-1784`（用之前的 `objectId` 登记并发出 `onSelectPopup`）、`:1897`（导航时触发清理）。
- 触发步骤：
  1. 探测 `<select>` 的 `Runtime.callFunctionOn` 在途。
  2. 页面导航，`#clearPendingSelectPopups` 只清已经登记的。
  3. 探测返回，用导航前的 `objectId` 登记这个下拉框，发出 `onSelectPopup`。
  4. 客户端作答，`respondToSelectPopup` 作用在已经失效的对象上。
- 证据：重放。节点答复这个调用时，客户端被提供了一个已经不存在的页面的下拉框；节点拒绝这个调用时，探测失败被吞掉，什么也不发。
- 条件：旧文档在被丢弃之前答复了探测，答复在导航事件之后送达。
- 建议修法：探测返回之后除了 `isDisposed`，再确认这期间没有发生过导航，比如比较一个导航计数。

### V14 SSH 主机改名，页签被当成「节点断开」关掉

- 位置：[`apps/host/src/ssh/browsers.ts`](../apps/host/src/ssh/browsers.ts) 的 `:312-327`（reconcile 比较 label 和别名）、`:288-295`（`detachMachine`）→ [`apps/host/src/tasks/browser-registry.ts`](../apps/host/src/tasks/browser-registry.ts) 的 `:112-128`（`unregisterNode`）→ `tasks/browser.ts` 的 `:1768-1790`（`#handleNodeRemoved`）。
- 触发步骤：
  1. SSH 机器上有两个页签。
  2. 用户改了主机的 label，或者只改了别名。
  3. 下一次这台机器的 `onChange` 触发时，reconcile 判为「变了」，卸载再重注册。两个页签都收到 `closed reason=node_disconnected`，消息是「Browser node "…" disconnected」。节点上的页签没有被关。
- 证据：重放（`onChange` 由脚本触发）。对照：什么都没改的 `onChange`，页签保留。
- 条件（读代码，没有运行）：`sshHosts.update`（[`apps/host/src/ssh/hosts.ts`](../apps/host/src/ssh/hosts.ts) 的 `:2061-2073`）只推 wire target，不触发 `onChange`。触发 `onChange` 的是连接状态的变化（[`apps/host/src/ssh/connection.ts`](../apps/host/src/ssh/connection.ts) 的 `:526`、`:682`、`:831`）；其中 `:677-683` 的计时器在连接稳定 60 秒之后、状态不变时也会触发。所以改名之后，页签最迟在下一次 `onChange` 时被关。
- 说明：没有哪条写下的规则要求改名保留页签。这是不是想要的行为，需要维护者定。
- 建议修法：reconcile 把「只是改名」和「程序变了」分开。改名只更新节点的 label 和别名，不卸载。

### V15 桌面客户端的名字可以顶掉 SSH 别名

- 位置：`browser-registry.ts` 的 `:218-248`（`resolveFor` 按 label 和别名匹配）；`:64` 起的 `registerClientNode` 不检查 label。
- 触发步骤：
  1. SSH 节点「MacBook-Pro-96」在线，某台桌面客户端把自己的 label 也设成这个名字。
  2. `open({ node: "MacBook-Pro-96" })` 匹配到两个节点，报 `bad_request: Multiple browser nodes match`。
  3. SSH 节点离线以后，同一个选择符匹配到桌面客户端，页签静默地开在它上面。
- 证据：重放。对照：没有同名客户端的时候，离线的 SSH 节点报 `browser_unavailable`。
- 条件：客户端的 label 是用户自己填的字符串（[`apps/client/src/services/browser-host-bridge.ts`](../apps/client/src/services/browser-host-bridge.ts) 的 `:120-122`，在 `:410` 发给主机），没有任何检查。
- 建议修法：注册客户端节点时，label 或别名和已有节点冲突就拒绝；或者 `resolveFor` 不拿可能重复的名字做选择符。

## 5. 部分成立的

### V16 state 帧的修订键不含 title、loading、consoleErrorCount

- 位置：`tasks/browser.ts` 的 `:1349`；发送在 `:1449-1459`。
- 现象：同一毫秒内两次发射只在这些字段上变化时，第二次不发 state 帧。`stateDiff`（[`packages/client-wire-proto/src/index.ts`](../packages/client-wire-proto/src/index.ts) 的 `:230-231`）认为这一节没动。非保留的 `state` 事件照发，新订阅者拿到的快照是新的。
- 违反的规则：`state-sender.ts:4-6`「send the smallest frame that gets it up to date」。
- 证据：帧没发，是重放确认的。客户端因此显示旧标题，是读代码：[`apps/client/src/pages/chat/center-browser-tab.tsx`](../apps/client/src/pages/chat/center-browser-tab.tsx) 的 `:176-181` 在两个 `updatedAt` 相同时取 section。是否真有节点在一毫秒内发射两次，没有验证。
- 建议修法：修订键换成整节内容的哈希，或者把 `title`、`loading`、`consoleErrorCount` 加进去。

### V17 `TaskBrowsers.sweepIdleTabs()` 在生产里没有调用者

- 位置：`tasks/browser.ts` 的 `:1021-1042`。
- 现象：只有 `apps/host/test/browser-orchestration.test.ts` 调用它，所以 `:1027-1040` 里清理 SSH 节点和客户端节点页签的那段循环在生产里不跑。
- 影响有限：每个节点的引擎按自己的计时器回收空闲页签（`engine.ts:1432-1441`），回收结果以 `closed` 通知回宿主。这一段是死代码，要么删掉，要么接上计时器。

## 6. 文档与代码不一致

### D1 `AgentOccupancy.tla` 对应的 `busyElsewhere` 已经不拦任何东西

> 2026-12-26 更新。主机已删除两个空实现，[模型对应表](state-machines.md)已注明历史适用范围。下段为原走查记录，TLA+ 模型本身尚未更新。

[`docs/state-machines.md`](state-machines.md) 的 `:570-574` 还把 `AgentOccupancy.tla` 的 `Sends` 对应到 `Engine.send` 里的 `busyElsewhere`。[`apps/host/src/conversations/engine.ts`](../apps/host/src/conversations/engine.ts) 的 `:667-684` 里，它固定返回 `undefined`，`occupancies()` 固定返回空数组；注释写明「Cross-chat shared context and `busyElsewhere` blocking between project chats are abolished」。规格照旧通过，但它描述的那道门，代码里已经没有了。要定的是：这台规格和文档里的对应表是删掉，还是改写成现在的行为。

### D2 事件 `at` 的「严格递增」在同一毫秒里不成立

`packages/client-wire-proto/src/index.ts:165-168` 说 `at` 在同一个 target 内严格递增。`wire-service.ts:206-207` 在状态的注册被撤掉时删掉了 `lastAt`。同一毫秒里，撤掉之前和之后各发一个事件，两个 `at` 可以相等。客户端不读这个字段（读代码）。要么撤掉时保留 `lastAt`，要么把注释改成「不递减」。

## 7. 验证后没有发现违规的范围

全部是真实代码在检查器里穷举到队列清空为止。通过只说明列出的不变量在列出的范围内成立。

| 模块                                                                  | 查了什么                                                                                 | 不变量 | 结果                                     |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------ | ---------------------------------------- |
| `packages/browser-engine/src/ring-buffer.ts`                          | `RingBuffer` 的入队、按 filter 取尾部、计数                                              | 4      | 通过，43 个状态                          |
| `apps/host/src/pipe/connection.ts`，接真实的 `createWire`             | 每条连接串行、按到达顺序开始、`hello` 先行、关闭后静默、至多一个回复、挂起的调用都有答复 | 8      | 通过，1200 个状态                        |
| `apps/host/src/pipe/wire-service.ts`                                  | 5 个切面：限速、状态快照、socket 断开、状态被接管、`eventTo`                             | 12     | 通过，95、129、150、156、1135 个状态     |
| `apps/host/src/conversations/execution.ts` 的 `Running`（steer 闸门） | 开轮前后的接受、停止、落定、送往哪个会话                                                 | 10     | 通过，947 个状态                         |
| `packages/browser-engine/src/cdp.ts`、`cdp-session.ts`                | 命令队列、超时定时器、关闭之后的拒绝                                                     | 10     | 通过，6862 个状态                        |
| `packages/browser-engine/src/screencast.ts`                           | 每个观看者一帧未确认、帧有序、超大帧不投递、没有观看者不编码                             | 9      | 通过，18,607 个状态                      |
| `apps/host/src/plugins/manager.ts`                                    | 启用和停用、同一个插件的调用排队、激活失败回滚、停用之后不可见也不收事件、`stop`         | 10     | 通过，4688 个状态（至多 4 次调用）       |
| `apps/host/src/sessions/native-children.ts`                           | 丢掉的文本有声明、`size_limit` 只在确实丢了文本时出现、步数上限                          | 3      | 通过，899 个状态                         |
| `apps/client/src/pages/chat/stick-to-bottom.ts`                       | 有基线之后原地不脱离、上滑 24pt 立即脱离、视口缩小锁底、回调只在边界触发、回调不过期     | 5      | 通过，12,620 和 8,568 个状态（两次搜索） |

另外，`tools/tla/` 里 #314 的 16 台规格用 TLA-ts 自带的检查器重跑，全部通过，各台的不同状态数和[隐式状态机](state-machines.md)里记的一致。

其中四组做了变异检查：把被查的那一处保护删掉，对应的不变量立刻失败（管道连接、steer 闸门、CDP 连接、插件管理器各一次）。

范围上的保留：

- screencast 的 settle 那一步被排除了。检查器在那个回调里报它自己的 `TypeError`，同一路径在普通 Node 里正常，没有查清是工具的问题还是代码的问题。这一步**没有验证**。
- 帧数、事件数、调用次数都限制在 3 到 6 次；数字参数只能是检查器给出的那些值。
- 有三个模型加载的不是仓库里的原件，而是 `tools/tla-ts/run.mjs` 每次运行前从当前源码重建的副本：插件管理器（改了一行 import 路径）、原生子智能体（把 `Buffer.byteLength` 换成行为相同的本地函数，改了两条 import 路径）、stick-to-bottom（逐字节复制）。原因见第 9 节。

## 8. 没有验证的线索

只读过代码，一条都没有运行过。不要当成结论；动之前先自己证实或者排除。行号同基线。

- [`apps/host/src/conversations/engine.ts`](../apps/host/src/conversations/engine.ts) 的 `:1119-1125`：对每个 target 的 `await this.trySteer(...)` 是顺序的。一个正在冷启动的 target 会拖住另一个 target 的 steer，直到它这一轮结束。steer 的先后取决于 `messageFor`（`:1429`）的解析顺序，不是发送顺序。
- [`apps/host/src/tasks/runner.ts`](../apps/host/src/tasks/runner.ts) 的 `:568`、`:586-592`：`open` 列表在门控等待之前读出来，等待之后接着用。
- [`apps/host/src/sessions/index.ts`](../apps/host/src/sessions/index.ts) 的 `:1551-1568`：`Live.steer` 在 `await` 之后把文本并进 `await` 之前捕获的那一轮（#314 之前就有）。
- [`apps/host/src/ssh/runtimes.ts`](../apps/host/src/ssh/runtimes.ts) 的 `:1384-1429`：`#replay` 在 `await` 之后不复查程序是否还是同一个；它的 catch 会删掉镜像。
- [`apps/host/src/relay/bridge.ts`](../apps/host/src/relay/bridge.ts) 的 `:457`、`:475`、`:506`、`:561-562`：没连上时 `startLocal` 会再起一个服务，丢下前一个。`:609`：绑定还没完成，`stop()` 就返回了。
- [`apps/host/src/tasks/tools.ts`](../apps/host/src/tasks/tools.ts) 的 `:1274-1290`：委派深度在 `beforeCreate` 里没有复查。
- [`apps/host/src/plugins/code-review/index.ts`](../apps/host/src/plugins/code-review/index.ts) 的 `:226-234`：同一份输入并发的两次 review 都会花掉一个 reviewer 会话，后写的覆盖先写的。插件停用时正在跑的 run 会继续，并写已经关闭的 store。
- `apps/host/src/plugins/manager.ts` 的 `:295-297`：停用之后调用 `ctx.track`，disposer 永远不会跑。现有插件都只在 `activate` 里登记。
- `apps/client/src/pages/chat/stick-to-bottom.ts` 的 `:140`：被抑制（`suppressed`）期间滚离底部，`sticking` 仍然是 `true`。
- [`apps/client/src/pages/chat/browser-profiles.ts`](../apps/client/src/pages/chat/browser-profiles.ts) 的 `:71-84`：`rememberBrowserProfile` 在第一次读存储的应答回来之前被调用的话，会用新的列表覆盖已经保存的列表。
- [`apps/client/src/pages/chat/card-folds.ts`](../apps/client/src/pages/chat/card-folds.ts) 的 `:75-92`：`setCardOpen` 在读存储的应答回来之前被调用的话，会把只有一项的表写进去。

## 9. 复现与工具限制

复现：模型在 `tools/tla-ts/models/`，重放脚本在 `tools/tla-ts/replay/`，都用 `pnpm tla:ts` 跑，见 [`tools/tla-ts/README.md`](../tools/tla-ts/README.md)。名字以 `v<N>-` 开头的检查对应这里的 V<N>：修好之前失败，修好之后通过。模型文件本身的写法见 [TLA-ts 文档](https://tla-ts.com/docs/separate-models)。

这一轮在验证机上遇到的限制，记下来省时间：

- 静态依赖里有任何 `node:` 内置模块的文件，检查器都加载不了。`apps/client/tsconfig.json` 继承了一个生成的 `.nsh/tsconfig.json`，检查器读不了，客户端的代码也就加载不了。绕法是副本，由 `tools/tla-ts/run.mjs` 生成在不进版本控制的 `.scratch/` 里。
- `d408a94c`（#314 合入）之后改动的非测试 `.ts` 文件有 150 个，检查器能加载的只有 49 个。
- `-workers` 必须是 1。两个 worker 会报检查器自己的错误。
- `Intl` 相关的函数（`localeCompare`）和带延迟的 `setTimeout` 跑不了。0 延迟的可以；全局的 `setTimeout`、`Date.now` 可以在模型里替换。
- Node 22 上会崩，要用仓库钉的 24.22.3。
- 模型自己抛出的 `Error` 默认不算失败（要加 `-strictThrows`）。状态里有控制字符的时候打印不出 trace。这一轮的通过结论都不依赖这两点。

## 10. 过滤掉的建模误报

下面这些一开始报了违规，查下来都是模型写错了。改的是模型，没有放宽任何一条不变量：

- 管道连接：同一帧重用了 `requestId`，看起来像两次回复。改成每种帧至多发一次。
- wire：target 被接管再放回之后的第二次快照。补上正确的记账。
- steer 闸门：第二次 `markStarted` 换了会话 id；停止之后排队的 steer。改成按发送时的状态判断。
- screencast：模型里的假发送函数对不带参数的 `Page.stopScreencast` 抛错（代码本来就会在失败时恢复编码器）；`dispose` 之后的 `viewerCount`。
- 插件管理器：四处期望写错了——dispose 的顺序、激活失败时 `enable` 的回答、slash 的拒绝码、激活次数怎么数。
- 原生子智能体：「记录的内容是说过的内容的前缀」不是代码承诺的规则。预算丢掉一段之后，同一条消息后来的文本仍然会并进前一步。
- stick-to-bottom：「上滑 24pt 立即脱离」没考虑底部回弹：离底距离还是 0 的时候不该脱离。
