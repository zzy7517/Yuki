# TLA-ts 验证清单（任务 #354）

2026-12-26 在 `26b2403e` 上复核了 23 个有界模型，归纳出 6 个模型检查问题（V1–V3、V18–V20）。**2026-12-27 已修复这 6 个问题**并移除对应未决条目，相关 7 个仓库模型（`v1-pipe-filter-reply`、`v1-pipe-filter-events`、`v2-native-children-budget`、`native-children-rules`、`v3-stick-to-bottom-first-event`、`stick-to-bottom-geometry`、`stick-to-bottom-callbacks`）、`pipe-connection` 及 `v1-pipe-filter`、`v2-native-children-budget` 重放均已通过。下表仅保留尚未修复的浏览器重放项（V4–V17）与文档走查项（D1–D2）。

| 检查范围                            | 模型数 | 通过 | 失败 | 说明                                                                     |
| ----------------------------------- | ------ | ---- | ---- | ------------------------------------------------------------------------ |
| [仓库模型](../tools/tla-ts/models/) | 19     | 19   | 0    | 已修复 `run.mjs` 副本配置与 `persisted()` 接口；8 个受影响模型已重跑通过 |
| 浏览器重放                          | —      | —    | —    | V4–V16 仍在 Node 中重现，V17 只演示手动回收。单独计数                    |

初查基线为 `af2ea95b`（2026-12-24）。浏览器重放和历史走查沿用初查编号及行号，定位时以函数名为准。修复后从总表和正文移除对应条目，在提交说明中保留编号。

## 1. 总表

严重度按潜在影响估计。D1、D2 为文档走查记录，单独列出。

| 编号 | 问题                                                       | 位置                                                              | 证据                 | 严重度       |
| ---- | ---------------------------------------------------------- | ----------------------------------------------------------------- | -------------------- | ------------ |
| V4   | 接管被拒后，页签卡在「agent 控制」，不能被驱逐             | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 中           |
| V5   | 并发开页签绕过数量上限                                     | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V6   | 节点返回重复的页签 id 时，节点上的页签被遗留               | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V7   | 引擎：共享的浏览器上下文被释放两次，兄弟页签的上下文被销毁 | `packages/browser-engine/src/engine.ts`                           | 重放                 | 中           |
| V8   | 引擎：页签已经关闭，`navigate` 仍然报成功                  | `packages/browser-engine/src/tab.ts`                              | 重放                 | 低           |
| V9   | 引擎：空闲回收用旧的名单，关掉了刚有人看的页签             | `packages/browser-engine/src/engine.ts`                           | 重放                 | 中           |
| V10  | runner：清理旧引擎期间新开的页签脱离了跟踪                 | `packages/browser-engine/src/node-runner.ts`                      | 重放                 | 中           |
| V11  | 引擎：弹窗的弹窗既不被收养，也不被关闭                     | `packages/browser-engine/src/engine.ts`                           | 重放                 | 低           |
| V12  | 引擎：旧文档的 load 事件让新的导航提前报成功               | `packages/browser-engine/src/tab.ts`                              | 重放（条件未证实）   | 低           |
| V13  | 引擎：导航之后冒出一个属于旧页面的下拉框                   | `packages/browser-engine/src/tab.ts`                              | 重放                 | 低           |
| V14  | SSH 主机改名，页签被当成「节点断开」关掉                   | `apps/host/src/ssh/browsers.ts`                                   | 重放（时机是读代码） | 低           |
| V15  | 桌面客户端的名字可以顶掉 SSH 别名                          | `apps/host/src/tasks/browser-registry.ts`                         | 重放                 | 中           |
| V16  | state 帧的修订键不含 title、loading、consoleErrorCount     | `apps/host/src/tasks/browser.ts`                                  | 重放                 | 低           |
| V17  | `TaskBrowsers.sweepIdleTabs()` 在生产里没有调用者          | `apps/host/src/tasks/browser.ts`                                  | 读代码               | 低（死代码） |
| D1   | `AgentOccupancy.tla` 描述的跨聊天阻塞已移除                | `docs/state-machines.md`、`apps/host/src/conversations/engine.ts` | 历史走查             | 文档         |
| D2   | 事件 `at` 的「严格递增」在同一毫秒里不成立                 | `packages/host-core/src/pipe/wire-service.ts`                     | 读代码               | 文档         |

## 2. 建议先做的

1. **V7。** 浏览器初始化和目标销毁分别释放同一份引用，可能连带关闭同一上下文的其他页签。
2. **V4、V9、V10、V15。** 分别检查接管失败后的状态、回收中的活动页签、引擎切换时的新页签和重名节点的选择。

## 3. 模型检查发现的问题

2026-12-26 复核确认的 6 个问题（V1–V3、V18–V20）均已于 2026-12-27 修复并补齐回归测试与复盘（Postmortem 058–060），当前无未决的模型检查违规。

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

## 7. 通过的 19 个仓库模型

每行列出模型检查的行为和边界。其中与本次修复直接相关的 8 个模型（标记 `*`）已在 2026-12-27 重跑通过，其余 11 个沿用 `26b2403e` 复核结果。

| 模型                                | 检查范围                                                         | 不同状态数 |
| ----------------------------------- | ---------------------------------------------------------------- | ---------: |
| `ring`                              | 2 个条目、3 字节的环形缓冲区，条目大小变化后的计数和淘汰         |         43 |
| `pipe-connection` \*                | 同一连接最多 3 帧，调用顺序、回复和关闭                          |      1,200 |
| `pipe-wire-pacing`                  | 帧预算与定时器                                                   |         95 |
| `pipe-wire-state`                   | 状态快照与补丁                                                   |        129 |
| `pipe-wire-drop`                    | 断开连接与取消订阅                                               |        150 |
| `pipe-wire-taken`                   | 撤下并重新注册目标状态                                           |        156 |
| `pipe-wire-direct`                  | 正常过滤器和定向事件投递                                         |      1,135 |
| `v1-pipe-filter-reply` \*           | 非字符串订阅过滤器的错误帧与 `handle()` 不拒绝（原 V1）          |         35 |
| `v1-pipe-filter-events` \*          | 非字符串订阅过滤器不中断后续事件投递（原 V1）                    |         35 |
| `steer-gate`                        | 一轮中至多两次 steer，运行时接受、停止和结束                     |        947 |
| `cdp`                               | 至多 3 条命令，排队、超时、连接和会话释放                        |      6,862 |
| `screencast`                        | 两名观看者，未确认帧、顺序、质量和离开后的投递                   |     18,607 |
| `plugins`                           | 两个插件，至多 4 次调用，启停、激活失败回滚和资源释放            |      4,688 |
| `bug-review-gate`                   | 一个任务、两轮审查，工作区互斥、修复次数、工具范围、恢复和抢占   |        153 |
| `v2-native-children-budget` \*      | 一个子智能体、至多 4 段文本，序列化步骤负载不超字节上限（原 V2） |        884 |
| `native-children-rules` \*          | 一个子智能体、至多 4 段文本，检查截断声明和步数                  |        884 |
| `v3-stick-to-bottom-first-event` \* | 至多 6 步，首次滚动前内容长高保持贴底（原 V3）                   |      9,846 |
| `stick-to-bottom-geometry` \*       | 至多 6 步，增高、缩短、视口变化与上滑脱离（原 V20）              |      9,846 |
| `stick-to-bottom-callbacks` \*      | 至多 4 步，页面全部回调与边沿通知（原 V20）                      |      7,166 |

五个 `pipe-wire-*` 模型只模拟一个 socket 和一个目标，限制为至多 4 个计数操作，时钟最多前进到 400 毫秒。最终收到最新状态的检查假设时钟和定时器会得到调度。`screencast` 未覆盖输入停止后捕获清晰帧的 settle 回调，检查器在该回调中报错。

[隐式状态机](state-machines.md)的 16 份手写 TLA+ 规格和[四次变异检查](../tools/tla-ts/README.md#变异检查)属于初查记录，未计入本次结果。

## 8. 没有验证的线索

只读过代码，一条都没有运行过。不要当成结论；动之前先自己证实或者排除。行号沿用初查基线 `af2ea95b`。原来列在这里的卡片折叠和浏览器配置名问题已复现，见 V18、V19。

- [`apps/host/src/conversations/engine.ts`](../apps/host/src/conversations/engine.ts) 的 `:1119-1125`：对每个 target 的 `await this.trySteer(...)` 是顺序的。一个正在冷启动的 target 会拖住另一个 target 的 steer，直到它这一轮结束。steer 的先后取决于 `messageFor`（`:1429`）的解析顺序，不是发送顺序。
- [`apps/host/src/tasks/runner.ts`](../apps/host/src/tasks/runner.ts) 的 `:568`、`:586-592`：`open` 列表在门控等待之前读出来，等待之后接着用。
- [`apps/host/src/sessions/index.ts`](../apps/host/src/sessions/index.ts) 的 `:1551-1568`：`Live.steer` 在 `await` 之后把文本并进 `await` 之前捕获的那一轮（#314 之前就有）。
- [`apps/host/src/ssh/runtimes.ts`](../apps/host/src/ssh/runtimes.ts) 的 `:1384-1429`：`#replay` 在 `await` 之后不复查程序是否还是同一个；它的 catch 会删掉镜像。
- [`apps/host/src/relay/bridge.ts`](../apps/host/src/relay/bridge.ts) 的 `:457`、`:475`、`:506`、`:561-562`：没连上时 `startLocal` 会再起一个服务，丢下前一个。`:609`：绑定还没完成，`stop()` 就返回了。
- [`apps/host/src/tasks/tools.ts`](../apps/host/src/tasks/tools.ts) 的 `:1274-1290`：委派深度在 `beforeCreate` 里没有复查。
- [`apps/host/src/plugins/code-review/index.ts`](../apps/host/src/plugins/code-review/index.ts) 的 `:226-234`：同一份输入并发的两次 review 都会花掉一个 reviewer 会话，后写的覆盖先写的。插件停用时正在跑的 run 会继续，并写已经关闭的 store。
- `apps/host/src/plugins/manager.ts` 的 `:295-297`：停用之后调用 `ctx.track`，disposer 永远不会跑。现有插件都只在 `activate` 里登记。
- `apps/client/src/pages/chat/stick-to-bottom.ts` 的 `:140`：被抑制（`suppressed`）期间滚离底部，`sticking` 仍然是 `true`。

## 9. 复现与工具限制

本次使用 Node 24.22.3 和 [`run.mjs`](../tools/tla-ts/run.mjs) 固定的 `tla` 0.0.24，按脚本校验了三个依赖包的大小和 SHA-512。

2026-12-27 已将 [`run.mjs`](../tools/tla-ts/run.mjs) 的 `COPIES`、`v2-native-children-budget`、`native-children-rules` 和 V2 重放脚本同步适配到拆分后的 [`native-child-steps.ts`](../apps/host/src/sessions/native-child-steps.ts)、[`packages/host-core/src/text.ts`](../packages/host-core/src/text.ts) 与 `view()`/`persisted(id)` 接口，现可直接运行 `pnpm tla:ts models ...` 与 `pnpm tla:ts replay ...`。

- 插件管理器沿用[镜像](../tools/tla-ts/mirror/plugins-wire.ts)，对照 [`wire.ts`](../packages/host-core/src/wire.ts) 核对了两个类。聊天贴底模块逐字节复制，避开客户端生成的 tsconfig 依赖。
- 五个 `pipe-wire-*` 模型使用 `-lncheck final`。更多命令见[工具说明](../tools/tla-ts/README.md)。

## 10. 过滤掉的建模误报

下面这些一开始报了违规，查下来都是模型写错了。改的是模型，没有放宽任何一条不变量：

- 管道连接：同一帧重用了 `requestId`，看起来像两次回复。改成每种帧至多发一次。
- wire：target 被接管再放回之后的第二次快照。补上正确的记账。
- steer 闸门：第二次 `markStarted` 换了会话 id；停止之后排队的 steer。改成按发送时的状态判断。
- screencast：模型里的假发送函数对不带参数的 `Page.stopScreencast` 抛错（代码本来就会在失败时恢复编码器）；`dispose` 之后的 `viewerCount`。
- 插件管理器：四处期望写错了——dispose 的顺序、激活失败时 `enable` 的回答、slash 的拒绝码、激活次数怎么数。
- 原生子智能体：「记录的内容是说过的内容的前缀」不是代码承诺的规则。预算丢掉一段之后，同一条消息后来的文本仍然会并进前一步。
- stick-to-bottom：「上滑 24pt 立即脱离」没考虑底部回弹：离底距离还是 0 的时候不该脱离。
