# 隐式状态机：枚举、穷举、以及据此删掉的代码

这份文档做三件事，顺序即依赖顺序：

1. 把项目里**没有写成显式状态机、但行为上就是状态机**的十处逐台列清：状态集合、事件集合、每条转移与它的守卫、对应代码位置、以及它今天受哪道门控制。
2. 给每台机器写一个 TLA+ 规格（`tools/tla/`），用 TLC 穷举可达状态。TLC 证明了什么、哪些动作一次都没被触发，都记在下面 —— 这是删代码的数学依据。
3. 只有在「模型说走不到」**且**「删完之后全仓 grep 为空」两条同时成立时才删。删了哪些、依据是什么、复核后决定不删哪些、模型报了但代码其实是对的哪些，都在后面。

复现全部结论只需要一条命令：`pnpm tla`（见 §12）。

任务 #354（2026-12-24）用 TLA-ts 把 TypeScript 源码直接转成 TLA+ 穷举，做了第二轮验证。仍待核实的模型和运行时行为见[TLA-ts 验证清单](tla-ts-findings.md)。

---

## 0. 一句话结论

十台机器里只有两台真正受门控，其余八台在**任何一台连上的主机上都会发生**。真正决定「画不画、出不出现」的那道门是主机在 `hello.ops` 里报的 op 名单：`apps/host/src` 里一共注册了 **15 个 target、170 个 op**，没有 `machines.*`、`providers.*`、`llm.*`、`plugins.*`、`upgrade.*`、`captain.*`、`routines.*`。于是这些家族的客户端界面一条都到不了 —— 这是本次删除的全部依据。

独立 PR 页和自动扫描已移除。工作区管理仍使用 `workspaces.scan/remove/runNow/setSettings`，设置里的工作区页面继续由 `features().workspaces` 控制。

---

## 1. 连接生命周期（客户端 ↔ 一台主机）

### 状态

[客户端传输层](../packages/client-transport/src/index.ts) 声明了唯一一个状态并集：

```ts
type WireStatus = "connecting" | "open" | "reconnecting" | "incompatible";
```

[createHost](../apps/client/src/services/host.ts) 还记录连续失败次数和三个标记。

| 名字            | 含义                                         | 位置                 |
| --------------- | -------------------------------------------- | -------------------- |
| `status`        | 上面四个值；`paused` 时留在 `"reconnecting"` | wire.ts:66           |
| `failures`      | 连续几次尝试没拿到 hello                     | host.ts:315-330      |
| `everConnected` | 本次运行连上过至少一次                       | host.ts:203          |
| `paused`        | 已暂停自动重试，唤醒条件取决于连接方式       | host.ts `createHost` |
| `disconnected`  | 掉线超过 2 s 宽限后给用户看的提示            | host.ts:213-228      |

[Connection.tla](../tools/tla/Connection.tla) 和下表描述默认连接策略，把暂停抽象为第五个状态 `givenUp`。手机中转另有依赖网络和前后台状态的暂停条件，见下文。

### 事件与转移

| 从                          | 事件                    | 守卫                      | 到                                | 代码              |
| --------------------------- | ----------------------- | ------------------------- | --------------------------------- | ----------------- |
| 任意                        | `start(address)`        | —                         | `connecting`，计数清零            | host.ts:269-330   |
| `connecting`/`reconnecting` | `hello`                 | 版本相同且结构有效        | `open`，`attempts=0`，`ever=TRUE` | host.ts:307-314   |
| `connecting`/`reconnecting` | `lost()` 且从未 hello   | 计数 +1；≥5 **且** `ever` | `givenUp`，否则 `reconnecting`    | host.ts:315-330   |
| `open`                      | `lost()`                | —                         | `reconnecting`                    | wire.ts `dropped` |
| `reconnecting`              | `retryNow` / 退避计时器 | 有 socket 时不可重入      | `connecting`                      | wire.ts:283-291   |
| `givenUp`                   | 60 s revive 计时器      | 地址仍在                  | `connecting`                      | host.ts:246-262   |
| `reconnecting`              | 2 s 宽限到期            | —                         | 显示「已断开」                    | host.ts:220-228   |
| 任意                        | `close()`               | —                         | `closed`，等待中的调用全部拒绝    | wire.ts:296-306   |

[协议版本](adr/0012-client-protocol.md)不一致或握手损坏时，传输层会清空旧操作和状态，进入 `incompatible`。自动退避、定时唤醒和手机网络变化都不能恢复业务连接。用户更新后可显式重连。下方的 TLC 模型只描述版本匹配时的网络故障。

### 手机中转

[createHost](../apps/client/src/services/host.ts) 对原生端的中转连接监听 nsh 的 `network` 和 `lifecycle`。前台恢复联网、网络类型改变、蜂窝数据限制解除或应用回到前台时，会调用 [Wire.wake](../packages/client-transport/src/index.ts)。等待重试时立即连接。已配对的连接若在握手，最多再等 5 秒。已经收到 `hello` 且主机支持心跳时，立即通过加密连接检查主机，5 秒内收到任何主机帧就保留连接。已有心跳的期限只能缩短。首次配对仍有完整的握手时间。

- 前台短暂断开后，重试间隔从 500 毫秒逐步增加到 10 秒，连上后重置。使用邀请码时自动重试至少等到中转规定的冷却间隔。
- 系统明确离线时暂停重试。后台连续失败 5 次也暂停，主机更新进行中除外。等前台联网后继续，期间不启动 60 秒定时器。
- 暂停只取消排队的重试，保留当前工作区、聊天列表和订阅。恢复时重新订阅，断线时未收到答复的调用仍会失败，不自动重发。

验证见[手机唤醒测试](../apps/client/test/mobile-wake.test.tsx)和 [Wire 测试](../packages/client-transport/test/wire.test.ts)。下方 TLC 结论只覆盖默认策略。

### TLC 结论

`Connection.tla`：36 个可达状态，6 条不变量、2 条时序性质全部通过。**没有任何动作是 0:0** —— 这台机器的每条转移在某个真实行为里都会发生。

被证明的性质里有一条值得单独记：`GivenUpIsNotFinal` 只能证明到「放弃之后还会再试一次」，不能证明「放弃之后会连上」。TLC 一开始就把更强的版本打回来了：主机一直不回来时，客户端会永远「放弃 → 重试 5 次 → 放弃」，那是代码本来的样子，不该被不变量说成别的。

---

## 2. 主机 op 通告：`hello.ops` → `can()` / `served()` → 画不画（**总闸**）

### 状态

| 名字            | 含义                                | 位置                                      |
| --------------- | ----------------------------------- | ----------------------------------------- |
| `ops`           | `hello.ops`，`target.action` 的名单 | wire.ts:70；`registry.ts` `descriptors()` |
| `targets`       | 有 state 的 target                  | wire.ts:74；`publish(...)`                |
| `everConnected` | 是否已经收到过 hello                | host.ts:203                               |

### 三个读数（读法不一样，结论就不一样）

| 读法                 | 实现                             | 什么时候为真         | 位置              |
| -------------------- | -------------------------------- | -------------------- | ----------------- |
| `can(op)`            | `state().ops.includes(op)`       | 名字**逐字**在名单里 | host.ts:528       |
| `has(target)`        | 该 target 有 op，或有 state      | target 存在即可      | features.ts:41-49 |
| `served(...targets)` | `!everConnected() \|\| has(...)` | **没连过主机时为真** | features.ts:50-52 |

`served()` 在冷启动时返回 true 这一条很容易骗人，但它**决定不了任何东西**：`showsWorkspace`（`apps/client/src/app/workspace-gate.ts:21-24`）要求 `connected || everConnected`，所以第一帧 hello 之前根本没有工作区可画。`OpAnnounce.tla` 把这条写成了不变量 `NothingBeforeHello`。

### 注册表实测（`apps/host/src` 里全部 `op(...)` 调用）

按 `packages/client-contracts/test/operations.test.ts` 的注册表检查统计，共 15 个 target。

```
agents(7)        channels(6)        collaboration(2)  conversations(30)  inbox(10)
mcp(12)          places(10)         projects(12)      sessions(15)       skills(20)
sshHosts(13)     taskWorkspace(6)   tasks(20)         usage(3)           workspaces(4)
```

没有的：`machines`、`providers`、`llm`、`plugins`、`captain`、`routines`。（`upgrade` 从 2026-12-18 起有了：`upgrade.check/start/cancel`，设置里的「更新」一节跟着它。）

### 门：客户端点名的 op 与结果

客户端里 `host.can("…")` / `served("…")` 引用的未注册操作和目标按影响分为四组。

| 组       | 点名的 op                                                                                                                                            | 关掉的界面                                                                                                             |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| 机器     | `machines.enroll`、`machines.install`、`machines.rename`、`machines.phoneLink`、`machines.upgrade`                                                   | AddMachine 整个对话框、PhonePairing、重命名、升级入口（machines.tsx:114/192/255/362/370/402，add-machine.tsx:419/443） |
| 页面     | `plugins.setLevel`、`providers.logos`、`providers.setPrivateNetwork`、`llm.refresh`                                                                  | 插件页（含 Skills/Market 两个 tab）、模型页                                                                            |
| 智能体   | `captain.direct`、`captain.setSetting`、`routines.create`、`routines.delete`、`skills.list`、`billing.startSourceSummaries`、`agents.runtimeAccount` | Captain 入口、定时任务页、插件页里的技能库                                                                             |
| 机器目标 | `served("machines")` 为 **true**（machines 有 state，见 product.ts:599-606）                                                                         | 这一条很重要：`has("machines")` 说「有」，`can("machines.*")` 说「没有」，所以机器设置页本身在、按钮不在               |

### TLC 结论

`OpAnnounce.tla`：**513 个可达状态，9 条不变量、4 条时序性质全部通过**。

其中 6 条不变量是「这些东西永远不在屏幕上」（通过 = 不可达）：

```
AddMachineNeverShown  PhonePairingNeverShown  RenameNeverShown  UpgradeNeverShown
NoSshInstall          DialogNeverOpens
```

**动作级证据**（TLC coverage 报 0:0 —— 一次都没被触发过）：

```
OpAnnounce.OpenDialog      ← 对话框从来没打开过
OpAnnounce.OpenSshForm     ← 里面的 SSH 表单从来没出现过
OpAnnounce.Install         ← 五个安装阶段一条都没走过
```

三条合起来就是「`add-machine.tsx` 整个文件走不到」的机械证明。

---

## 3. 会话（session）生命周期

### 状态

代码里**没有** `SessionState` 并集；状态是若干独立字段的元组（`apps/host/src/sessions/index.ts`）：`SessionRecord.nativeId`（145）、`SessionRecord.retired`（153）、`Live#turn`（597）、`Live#gone`（603）、`Live#detached`（591）。抽象成七相：

`absent → row → open → running → gone / detached → retired`

两个**真的**写进代码的并集：

```ts
export type SessionPurpose = "chat" | "task" | "naming";        // index.ts:134
type RunEnd = {status:"completed"} | {status:"aborted"} | {status:"failed"; …}; // fold.ts:75-78
```

`naming` 是那个 oneshot：给会话起标题用一条临时会话，跑完在自己的 `finally` 里 retire（index.ts:1901-1975），永远不 resume、永远不 publish。

**PR #76 之后这台机器变了，这一段跟着改过。** 原来有第三个入口 `forTask`（任务自己的一条 session，`conversation_id` 为 NULL）；那个函数已经删掉，任务不再有自己的 session：任务的执行会话就是一条普通 `conversation`（`tasks/chats.ts`），session 是成员在**那条会话**里的 `chat` session，`task_id` 由 `COLUMNS` 里的子查询从 `conversation.task_id` 现算（index.ts:170-174）。`purpose = "task"` 这个值仍留在 schema 和老数据里，`chats.ts` 把老数据收进来时把它写回 `"chat"`（`UPDATE session SET conversation_id=?, task_id=NULL, purpose='chat'`），**再没有入口会新造一个 `task`**：这正是模型里 `NoTaskPurposeIsMinted` 这条不变量，也是这一轮删掉的入口在数学上的记录。

`ensure` 也因此多了第四个参数 `previous`（index.ts:1821）：不给 ⇒ 按 `of()` 找当前那条；给一个 id ⇒ 接着那一条（守卫是「同一个 agent、同一条会话、同一个 runtime、purpose 是 chat、没 retire」）；给 `null` ⇒ **即使已经有**也新造一条，participant 的 `session_id` 挪过去（index.ts:1868-1872）—— 重跑要从新的一轮开始，就是靠这条路。`of()` 也跟着变成有序的：先认 `participant.session_id` 那条，再认最新的（index.ts:1803-1810）。

### 事件与转移（摘要）

| 从             | 事件                       | 守卫                            | 到                  | 代码                      |
| -------------- | -------------------------- | ------------------------------- | ------------------- | ------------------------- |
| —              | `ensure`（聊天/任务）      | `previous` 指定的那条不合守卫   | row                 | index.ts:1821-1878        |
| —              | `ensure(…, null)`（重跑）  | —                               | row（新的一条）     | index.ts:1841-1872        |
| —              | `oneshot`（起名）          | —                               | row（naming）       | index.ts:1901             |
| row            | `open`                     | `nativeId !== null` 且非 naming | open（resumed）     | index.ts:2908/3012        |
| row            | `open`                     | `nativeId === null`             | open                | index.ts:3046             |
| open           | `prompt`                   | `#turn === undefined`           | running             | index.ts:1010-1022        |
| running        | 回合结束 / stop / 进程退出 | —                               | open / open / gone  | index.ts:1361, 2418, 1324 |
| open/running   | 10 min 空闲                | 没有回合在跑（`IDLE_MS`）       | row（放掉进程）     | index.ts:102, 1579        |
| running        | `detachRemote`             | **SSH 机器上**的 agent          | detached            | index.ts:2232             |
| 任意非 retired | 主机重启                   | `retired=0 ∧ purpose≠naming`    | row（重新 publish） | index.ts:1856-1864        |
| row            | 重启后下一次 `open`        | —                               | open（resumed）     | index.ts:3012             |

### 门

- **没有 `sessions.start` / `sessions.stop`**：9 个 `sessions.*` op 全是读与目标管理。进 `running` 只能从 `conversations.send` / `tasks.interrupt` / SSH 页面的 stop 进来。
- 客户端**没有** session 的 feature flag；客户端无条件 `followSession`。
- **平台分支**：`#machineNamed`（index.ts:1824-1831）只有 agent 被绑到非 primary 机器时才返回名字，所以 `detached`/`rejoin` 那一半只在 SSH agent 上存在。

### TLC 结论

`SessionLifecycle.tla`：**29 个可达状态，9 条不变量、2 条性质通过**，无 0:0 动作。

去掉 `EnsureTask` 之后可达状态从 50 降到 29 —— 少了整整一个 purpose 维度，这正是那条入口带走的状态。新加的两条不变量：

- `NoTaskPurposeIsMinted`：`purpose ≠ "task"`，即没有任何入口会新造一个任务 session（老数据的收纳不算造）。
- `FreshRowsAreChats`：新造的行只能是 `chat` 或 `naming` 的。

`EnsureFresh`（`previous = null`）是这一轮新加进 `Next` 的动作，TLC 报了它不是 0:0：重跑那条路是真的走得到。`previous` 指名接着一条的那条分支没有单独的动作 —— 它选的是**哪一行**，不是**哪一个相**，模型里不产生新状态，所以写在表里、不写进 `Next`，免得用一个永远自旋的动作冒充证据。

---

## 4. 任务看板

### 状态

八个，不是五个（`apps/host/src/tasks/status.ts`，契约 `packages/client-contracts/src/tasks.ts`，DB CHECK `migrations/0070-task-later-status.sql`）：

| 状态          | `workable` | `finished` | 说明                                                                             |
| ------------- | ---------- | ---------- | -------------------------------------------------------------------------------- |
| `backlog`     | ✗          | ✗          | 不收评论触发的运行                                                               |
| `todo`        | ✓          | ✗          | 可被领取                                                                         |
| `in_progress` | ✓          | ✗          | 有 run 在跑                                                                      |
| `in_review`   | ✓          | ✗          | 等用户看                                                                         |
| `later`       | ✗          | ✗          | 晚点再看：仅用户手动切入，不中断运行、跑完不改状态且静默，仅用户发消息切回进行中 |
| `done`        | ✗          | ✓          |                                                                                  |
| `blocked`     | ✓          | ✗          | 等人；**仍 workable**，所以评论能唤醒一次运行                                    |
| `cancelled`   | ✗          | ✓          | 只有用户能置                                                                     |

正交互斥项：`archivedAt`、`statusReason`(`dependency_cancelled|recomputed|subtasks|all_cancelled`)、是否是父任务（父任务状态由子任务推导）、依赖 gate(`resolved|waiting|broken`)、`ask_user` 的问题(`pending|answered|canceled`)。

### 门

`tasks.register()` 对每台主机无条件注册（product.ts:1372），所有 `tasks.*` op 在里面；`features().tasks` 在连上之后恒为 true。**这台机器在当前主机上永远可达**，除非 `taskRuns === false`（product.ts:135/526），此时 `in_progress`/`in_review`/`blocked`-by-run 到不了。

### TLC 结论

`TaskBoard.tla`：18084 个可达状态，8 条不变量、2 条性质通过。

被证明**不成立**的三条「故事里的规则」（这是模型与故事的第一次分歧，已按代码的实际强度重写）：

1. 「review 只能从 doing 进」—— 对**用户的移动**不成立。`board.ts:1373` 只校验名字，菜单给七个状态。只有**主机自己**的移动受约束（`TaskBoard.runEvent` 和 `TaskRunner.submit`），所以不变量写成 `ReviewFromARunStartsFromWork`。
2. 「blocked 一定写了原因」—— 用户手移到 `blocked` 不写原因。只有主机置的 `blocked` 才有 `statusReason`，所以是 `BlockedByTheHostSaysWhy`。
3. 「blocked 一定会自己解开」—— 不成立：依赖可以被再次取消。真正的规则是「gate 好了就解开」（`board.ts:1369-1379`），不是「迟早解开」。

`AnswerArchivedQuestion` 是唯一 0:0 的动作：任务归档时会取消在等的问题（`board.ts:985-1002`），所以「给归档任务上的问题作答」这条路走不到。

---

## 5. 收件箱

### 状态

普通任务事件按任务折叠，草稿、定时通知和[全局 Leader 汇报](task-reports.md#全局-leader-右栏的待我处理)各有独立行。阅读汇报只改变对应行的未读状态。以下三个视图按同一份状态过滤。

| 状态       | 条件                                | 位置               |
| ---------- | ----------------------------------- | ------------------ |
| `open`     | `archived=0`，没有未来时间的 snooze | tasks/inbox.ts:611 |
| `snoozed`  | `archived=0`，`snooze_until > now`  | inbox.ts:520       |
| `archived` | `archived=1`，snooze 被清           | inbox.ts:464       |

旁路字段：`unread`、`held`（睡着期间折进来的事件数）、`woke`、问题状态 `pending|answered|canceled`（`packages/client-contracts/src/inbox.ts:19`）。

### 事件与转移（摘要）

| 从           | 事件                                                         | 守卫                   | 到                                                                                                                            | 代码                                                                      |
| ------------ | ------------------------------------------------------------ | ---------------------- | ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| 任意非归档   | 新事件                                                       | 事件 id 变了           | open/unread（新建即以 `todo` 启动，以及执行者进展 `comment_task`、跨 Worker `message_worker`、Leader 向执行者派发评论不建行） | `inbox.ts` `note` / `noteOf` / `isRoutineCommentKind` (`taskCommentKind`) |
| 任意         | 任务改名或改状态，事件未变                                   | 同一 source            | 原状态；只更新 title/number/status，不改未读、排序、延后                                                                      | `inbox.ts` 的 `#refreshFacts`                                             |
| open/snoozed | 首次排队/启动、用户回复续跑、审核中转回执行、提问已作答/取消 | 无待答 `ask_user` 问题 | archived（清空 snooze，不复活更早事件）                                                                                       | `inbox.ts` `clearsEarlierEvents` / `sync`                                 |
| 归档         | 新事件                                                       | —                      | **回到** open/unread                                                                                                          | `inbox.ts` `note`                                                         |
| snoozed      | `failed`/`question` 类事件                                   | —                      | 立刻浮出，snooze 清空                                                                                                         | `inbox.ts` `note`                                                         |
| snoozed      | 其它事件                                                     | —                      | 仍 snoozed，`held+1`                                                                                                          | `inbox.ts` `note`                                                         |
| snoozed      | 30 s 时钟                                                    | 到点                   | 浮出，`woke='due'`                                                                                                            | `inbox.ts` `wakeDue`                                                      |
| open         | `markRead`                                                   | 未归档未 snooze        | open/read                                                                                                                     | `inbox.ts` `markRead`                                                     |
| open         | `snooze`                                                     | 未来时间               | snoozed                                                                                                                       | `inbox.ts` `snooze`                                                       |
| 任意         | `archive*`                                                   | 未归档                 | archived，snooze 清空                                                                                                         | `inbox.ts` `archive*`                                                     |
| archived     | `unarchive`                                                  | —                      | open（读标记保留）                                                                                                            | `inbox.ts` `unarchive`                                                    |
| pending 问题 | `answer` / `cancel`                                          | 仍 pending             | answered / canceled（并同步收件箱）                                                                                           | `questions.ts` `answer` / `cancelPendingOf`                               |

自定义延后按本机时区填写。客户端[校验日历和时分](../apps/client/src/services/inbox-trail.ts)，拒绝不存在的日期、跳过的本地时间和已过时间。校验失败保留输入并显示错误，不发送 `inbox.snooze`。取消后清空草稿。

电脑操作的审批也是 `list` 里的一条提问：`inbox.answer` 先交给 [`Approvals.answer`](../apps/host/src/computer/approvals.ts)，核过卡片上的确认码再结算，剩下的才交给 `questions.answer`。它的状态和只活一轮的授权见 §18.2。

**未读数**两处各算一次，规则相同：`archived=0 ∧ unread=1 ∧ (snooze_until IS NULL OR ≤ now)`（主机 inbox.ts:258；客户端 `inbox-trail.ts:56`、`inbox/order.ts:36`）。

### 门

`inbox.*` 十个 op 无条件注册（tasks/index.ts:1659-1705），`inbox` 目标 eager。客户端 `pending: served("inbox","captain")` 在连上之后为 true。桌面侧栏的收件箱默认展示两条，展开后可查看全部，见 [ADR-0006](adr/0006-desktop-sidebar-tasks.md) 和 [`InboxSection`](../apps/client/src/navigation/inbox-section.tsx)。

### TLC 结论

`Inbox.tla`：125 个可达状态，7 条不变量、2 条性质通过。

一条实测出来的细节：snooze 到点的那一行**仍然计数**（主机是 `snooze_until <= now`，不是「不 snooze」），所以不变量是 `UnreadExcludesNotYet` 而不是「snooze 的都不算」。

---

## 6. worktree 清理

### 状态

判定是一个纯函数（`apps/host/src/tasks/cleanup.ts:114-194`），删除不是：

| 状态           | 含义                                                                                                                                   | 位置                                 |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `unjudged`     | 还没看过，页面上 `verdict: null`                                                                                                       | cleanup.ts:515                       |
| `keep` + cause | 10 种原因之一（`machine-offline`/`run-going`/`rules-off`/`missing`/`unreadable`/`leftover`/`waiting`/`uncommitted`/`ignored-files`/…） | client-contracts/workspaces.ts:39-59 |
| `waiting`      | 规则命中但天数没到                                                                                                                     | cleanup.ts:119                       |
| `remove`       | 该删                                                                                                                                   | cleanup.ts:194                       |
| `taking`       | 正在交给 git                                                                                                                           | cleanup.ts:939                       |
| 结果           | `removed` / `kept` / `failed` + 分支子状态 `deleted`/`kept`/`none`                                                                     | workspaces.ts:173-181                |

### 三条代码自己写下的规则

1. 没有 `remove` 判定就不删（cleanup.ts:1055 拒绝未判定的用户删除）。
2. `kept` 一定什么都没删（cleanup.ts:1174）。
3. **分支在目录之后才删**：`reposcan/src/cleanup.ts:783-826`，`-d` 在 `rm -rf` 之后。

被忽略文件只按用户的话处理（`keepIgnoredFiles`）；未提交改动要 `discardChanges`（cleanup.ts:957, 1068, 1074）。

### 门

`workspaces.*` 四个 op 无条件注册；客户端 `features().workspaces` true，但页面正文还要 `host.can("workspaces.setSettings")`（`pages/settings/workspaces.tsx:141`）。

### TLC 结论

`WorktreeCleanup.tla`：172 个可达状态，4 条不变量、1 条性质通过。这里刻意**不把**「在目录还在时删分支」「没有判定就删目录」写进 `Next` —— 模型能触发的坏形状什么也证明不了；证明它们不可达的是不变量 `BranchGoesAfterTheDirectory`、`NotDeletedWhileUnjudged`。

---

## 7. 智能体的模型加载（任务 #85 之后的样子）

### 状态

每个 runtime 各自一格（`apps/client/src/pages/settings/agents/form.ts:71-72`）：

`unasked → loading → answered | failed`，重试时 `answered → loading`（旧答案**留在屏幕上**，form.ts:288-296）。一格的答案形状是四选一 + 模型列表（client-contracts/product.ts:461-466）：`available | unauthenticated | missing | error`。

### 转移与守卫

| 从               | 事件                   | 守卫                          | 到               | 代码                 |
| ---------------- | ---------------------- | ----------------------------- | ---------------- | -------------------- |
| unasked/failed   | `askOne(id)`           | `host.can("agents.runtimes")` | loading          | form.ts:288-296, 244 |
| loading          | 该 runtime 回答        | 代数/机器没变                 | answered         | form.ts:299-303      |
| loading          | 抛错                   | 同上                          | failed           | form.ts:305-312      |
| loading          | 过时代答               | 代数/机器变了                 | 丢弃，不写       | form.ts:281          |
| answered         | Retry（`fresh: true`） | 不在探测中                    | loading          | form.ts:343-345      |
| 任一 answered 空 | 自动选                 | 当前 runtime 不可用           | 换到第一个可用的 | form.ts:348-357      |

### 门

`agents.runtimes` 已注册（product.ts:765-796），所以这页是活的。SSH 机器上是 `machine_offline` 拒绝。

### TLC 结论

`ModelLoading.tla`：182 个可达状态，3 条不变量、1 条性质通过。核心不变量 `ShownOnlyWhenAnswered` 就是 0b7624a 修的那个 bug：「某个 runtime 名下的模型必须来自**它自己**的回答」。

「回落到第一个有模型的 runtime」这条规则写进了 `ChooseAnother` 的**守卫**而不是不变量 —— 因为它作为不变量是假的（之后一次 Retry 可以把那个答案清空，代码允许，而且是对的）。

---

## 8. 消息投递

### 状态

一个 (会话, 成员) 一条 lane（`apps/host/src/conversations/engine.ts:253-255`），前面一个队列。行状态并集（client-contracts/product.ts:309-316）：

```
queued | working | waiting_for_input | done | failed | stopping | stopped
```

在飞集合：`queued, working, waiting_for_input, stopping`（conversations/store.ts:75-80）。

### 转移与守卫（摘要）

| 从           | 事件        | 守卫                 | 到                                 | 代码                |
| ------------ | ----------- | -------------------- | ---------------------------------- | ------------------- |
| —            | `send`      | 有文字或文件         | 用户行 done + 回复行 queued        | engine.ts:330-459   |
| —            | `send`      | 该成员有回合在跑     | 并入那一回合，不建行               | engine.ts:430-441   |
| queued       | lane 取队头 | 会话/成员/触发者都在 | working                            | engine.ts:992-1006  |
| working      | 运行时提问  | 单聊                 | waiting_for_input                  | engine.ts:1277      |
| working/等答 | 回合结束    | `failed` / 其余      | failed / done                      | engine.ts:1413-1442 |
| 任意在飞     | `stop`      | —                    | stopping → stopped（**队列不动**） | engine.ts:764-793   |
| queued       | `recall`    | 全部还是 queued      | 行删除                             | engine.ts:908-937   |

### TLC 结论

`MessageDelivery.tla`：164 个可达状态，4 条不变量、1 条性质通过。四条都是队列的承诺：一次只有一个在飞、队列有序、在飞的比身后所有都老、完成顺序递增。

一条被 TLC 打回来又改对的地方：liveness「排队的回复迟早会跑」在「运行时可以无限次反问」的模型下不成立 —— 于是模型里给每个回合的反问次数加了上限（这正是代码的事实：一个回合会结束）。

---

## 9. 外部聊天（钉钉 / Discord / Telegram / Slack）

### 状态

账户（`apps/host/src/channels/service.ts:329-359`，词表 `store.ts:50-57`）：

```
disabled | connecting | connected | needs_reauth | error | target_unavailable
```

一条入站消息：`ignored → parsed → accepted | dropped | deferred`。
一条出站回复：`not-mirrored → split → sent | failed`。

### 按平台的能力（`channels/capability.ts:31-50`，读法 `has()`）

|          | 上限（渲染后字符） | 引用回复 | 出站附件 | 入站附件 | 正在输入         |
| -------- | ------------------ | -------- | -------- | -------- | ---------------- |
| telegram | 4096               | ✓        | ✓        | ✓        | ✓                |
| discord  | 2000               | ✓        | ✓        | ✓        | ✓                |
| dingtalk | 5000               | ✗        | ✗        | ✓        | ✗                |
| slack    | 40000              | ✓        | ✓        | ✓        | ✓（`eyes` 表情） |

钉钉的 bitfield 字面量就是 `0`（capability.ts:45）。

### 拆条与排版

一份拆分器（`channels/split.ts`），参数按平台：

- 按**渲染后**的长度量（`split.ts:18`），所以 Telegram 算的是 HTML；
- 先按行切（72-92），单行过长按码点二分切（56-70, 96-99），不会切在代理对中间；
- 开着的代码围栏在片尾关、下片头用同样的 info string 重开（33, 74-78）；只由开栏组成的一片被跳过（38-39）；
- 渲染器：Telegram HTML 转义、Discord/DingTalk 原样 + CRLF 归一、Slack mrkdwn。

### 门

四个 `channels.*` op 无条件注册，`channels` 目标 eager；客户端 `features().channels = can("channels.add")`，真。只收私聊（`parse.ts:131/215/266/458-461`），`mirror` 开关决定回不回复（service.ts:253）。

### TLC 结论

`ExternalChat.tla`：85 个可达状态，6 条不变量、2 条性质通过。其中 `NoFilesWhereThePlatformTakesNone` 一次覆盖四个平台：附件只去有 `attachment` 位的地方 —— 钉钉那条分支由常量 `capabilities: 0` 决定，不是另一段代码。

---

## 10. 任务聊天（执行会话）

[ADR-0002](adr/0002-task-conversations.md) 约定任务与单聊共用会话执行流程。模型跟踪一个任务、一轮运行和一条后续输入。页面发布与运行调度分别建模，打开页面不会启动运行。

### 状态

| 名字                | 含义                                                                                      |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `task`              | 尚未创建、没有可用项目的任务、有项目的任务                                                |
| `chats` / `request` | 创建了几条执行会话，以及新建时是否已写入任务请求                                          |
| `page`              | 主机是否已发布该任务页，重启后可重新发布                                                  |
| `run` / `reply`     | 首次调度的运行及其回复。运行从排队到真正退出都记为 `queued`，回复已汇报时运行仍可能在收尾 |
| `reports`           | 首次运行写入汇报的消息数                                                                  |
| `follow` / `starts` | 一条追问或失败重试的排队状态，以及它实际开始的次数                                        |

### 事件与转移

| 事件       | 条件与结果                                                                                                               |
| ---------- | ------------------------------------------------------------------------------------------------------------------------ |
| 新建或恢复 | 有项目时创建或复用执行会话。仅新建时追加请求，恢复时沿用历史。没有可用项目时只读展示快照。                               |
| 运行排队   | 有执行者和触发消息时预留回复。没有会话就不写消息。                                                                       |
| 回复或汇报 | 普通答复后自动送审。`finish_task` 将总结写入当前回复。运行失败或中断时结束预留的回复。缺少预留回复但有会话时可补写消息。 |
| 追问或重试 | 运行中的排队追问、普通答复后的追问和失败后的重试进入队列。重复投递复用同一条输入，重启保留队列。                         |
| 开始下一轮 | 上一轮已经退出且输入仍在队列中时，开始处理这条输入。                                                                     |

### TLC 结论

`TaskChat.tla` 覆盖 **72 个可达状态，9 条不变量、2 条时序性质通过**。

- `ChatIsMadeOnce` 和 `RequestLivesInAChat` 限制会话和初始请求的数量。无项目的任务只读，未建会话时没有回复行。
- `OneReportPerRun` 和 `AReportIsTheReportedRow` 约束同一轮汇报只写一条消息。模型允许没有预留回复，因此单独检查有会话但没有预留回复的失败路径。
- `NoOverlap` 和 `OneStartPerInput` 要求追问等到上一轮结束，且同一输入最多启动一次。
- `AQueuedRunEnds` 和 `InputEventuallyStarts` 假定运行最终能退出、后续输入没有被取消且调度条件最终满足。实际的停止、依赖和 SSH 接续由运行时回归测试覆盖。

---

### 附属 Bug Review

[有界模型](../tools/tla-ts/models/bug-review-gate.tla.ts)与[任务执行器](../apps/host/src/tasks/bug-review-gate.ts)共用工作区互斥、轮次和结论判断。Bug 评审以真实子任务挂在父任务下并与父任务共享同一工作区互斥域（不新建 worktree）。单任务两轮范围内检查工作区互斥、轮次上限、工具出口、恢复前禁止交接、人类抢占和终止后无孤儿评审六条不变量。模型将文件恢复抽象成一步，实际字节与索引由 Reposcan 测试覆盖。

运行 `pnpm tla:ts models bug-review-gate --verbose --expect-clean`。

## 11. 「模型里的动作 ↔ 代码里的函数」对照表

防的是模型和实现各说各话。每个规格头注释里也写了同一份对应关系。

### `Connection.tla` → 客户端连接

| TLA+ 动作                                | 代码                                                 |
| ---------------------------------------- | ---------------------------------------------------- |
| `StartAt`                                | `host.ts` `start()` 269-330                          |
| `Hello`                                  | `Wire` 收到 hello → `observer.hello` host.ts:307-314 |
| `AttemptFailed`                          | `observer.attemptFailed` host.ts:315-330             |
| `Dropped`                                | `observer.dropped` wire.ts                           |
| `Retry`                                  | `Wire.retryNow` / 退避计时器                         |
| `Revive`                                 | host.ts:246-262 的 60 s 计时器                       |
| `ShowDisconnected` / `ClearDisconnected` | host.ts:212-228 的 `disconnected` effect             |
| `Close`                                  | `Wire.close`                                         |

### `OpAnnounce.tla` → op 注册表与 feature 门

| TLA+ 动作                                      | 代码                                                              |
| ---------------------------------------------- | ----------------------------------------------------------------- |
| `DrawEarly`（已移除，见 `NothingBeforeHello`） | `features.ts` `served()` 的 `!everConnected()` 分支               |
| `SaysHello`                                    | `host.ts` `observer.hello` + `workspace-gate.ts` `showsWorkspace` |
| `Draw(thing)`                                  | 各页 `follow(...)` 与 `host.can(...)` 判断处（见 §2 表格）        |
| `OpenDialog`                                   | `machines.tsx:370,402` → `add-machine.tsx`                        |
| `OpenSshForm`                                  | `add-machine.tsx:419,443`                                         |
| `Install(what)`                                | `add-machine.tsx` `stages` + `installSlow` 10 s 计时              |

### `SessionLifecycle.tla` → `apps/host/src/sessions/index.ts`

| TLA+ 动作                       | 代码                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `EnsureChat` / `EnsureNaming`   | `ensure` 1821 / `oneshot` 1901（`forTask` 1715 已随 PR #76 删除）               |
| `EnsureFresh`                   | `ensure(…, previous = null)` 1841-1872                                          |
| `FirstOpen` / `OpenResumed`     | `open` 2045 → `#openRuntime` 2806 → `#startSession` 3046                        |
| `StartTurn` / `TurnEnded`       | `Live.prompt` 1010 / 1361-1369                                                  |
| `Stopped`                       | `Sessions.stop` 2418                                                            |
| `Exited`                        | 1324-1329                                                                       |
| `IdleRelease`                   | `#letGo` 3214                                                                   |
| `DetachRemote` / `MachineEnded` | 2256 / 1208-1213                                                                |
| `Retire` / `RetireNaming`       | `#retire` 2600、`retireAgent` 2469、`clearConversation` 2430、oneshot `finally` |
| `HostRestart`                   | `showAll` 1856-1864                                                             |
| `PinToAMachine`                 | `#machineNamed` 1824-1831                                                       |

### `TaskChat.tla` → `tasks/` 与 `conversations/`

| TLA+ 动作                                                                                   | 代码                                                             |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `BornANote` / `BornInAProject`                                                              | `board.create`、`TaskChats.ensure`                               |
| `ShowAsNew` / `ShowAsRestore` / `ShowAgain` / `Restart`                                     | `Tasks.register` 中的 `show`                                     |
| `ShowTheSnapshot`                                                                           | `TaskChats.snapshot`                                             |
| `RunQueued` / `RunOnANote`                                                                  | `TaskChats.runEvent`、`reserveReply`                             |
| `Reports` / `ReportWithNoRow`                                                               | `TaskChats.report`                                               |
| `RunEndedWithoutAReport` / `RunEndedWithNoRow` / `RunEndedAfterAReport` / `RunOnANoteEnded` | `TaskChats.runEvent`、`Engine.turn`                              |
| `NoteAdded`                                                                                 | `TaskChats.append`                                               |
| `QueueInput` / `Redeliver`                                                                  | `Engine.send`、`Engine.retry`、`Tasks.scheduleFor`               |
| `StartInput`                                                                                | `TaskRunner.pump`、`TaskConversation.start`、`Engine.inSequence` |

### `TaskBoard.tla` → `apps/host/src/tasks/`

| TLA+ 动作                                   | 代码                                             |
| ------------------------------------------- | ------------------------------------------------ |
| `Create`                                    | `board.ts:503-505`                               |
| `Move`                                      | `board.ts:1373`（校验 1564，父任务拒绝 625-635） |
| `RunStarts`                                 | `runner.ts:1822`（队列决定 1272-1316）           |
| `Finishes`                                  | `runner.ts:1109-1110`                            |
| `AskUser` / `Answered` / `CancelQuestion`   | `questions.ts:302` / `328,383` / `419`           |
| `BlockOnCancelled` / `UnblockWhenGateHeals` | `board.ts:915` / `1369-1379`                     |
| `GateMoves`                                 | `graph.ts:272-285`                               |
| `Derive` / `BecomesParent`                  | `board.ts:1303-1325` / `tasks.setParent`         |
| `Archive` / `Unarchive` / `ArchiveStale`    | `board.ts:985-1002` / `1048-1050` / `1081-1108`  |
| `AppendRow`                                 | `store.ts:745-768`                               |

### `Inbox.tla` → `apps/host/src/tasks/inbox.ts`

| TLA+ 动作                                          | 代码                                   |
| -------------------------------------------------- | -------------------------------------- |
| `FreshNote` / `FreshNoteOnArchived`                | `note` 312-353、`sync` 356-382         |
| `NoteUrgentWhileSnoozed` / `NoteQuietWhileSnoozed` | 323 / 335                              |
| `MarkRead` / `MarkAllRead`                         | 419-431 / 443                          |
| `Snooze` / `Wake` / `WakeDueClock`                 | 520 / 542 / 240-255                    |
| `Archive` / `Unarchive`                            | 464-518 / 480                          |
| `Asked` / `Answered` / `CancelQuestion`            | `questions.ts:277` / `328,383` / `419` |

### `WorktreeCleanup.tla` → `tasks/cleanup.ts` + `packages/reposcan/src/cleanup.ts`

| TLA+ 动作                                                              | 代码                                    |
| ---------------------------------------------------------------------- | --------------------------------------- |
| `Judge` / `JudgeTooEarly` / `KeepUnread`                               | `verdictOf` 114-194 / 119 / 909-919     |
| `BeginTake` / `TakeAway` / `TakeRefusesUncommitted` / `TakeDiscarding` | `takeAwayWorktree` 939-990 + `take` 770 |
| `UserRemoves`                                                          | 1055-1074                               |
| `DeleteBranch` / `BranchKeptByGit`                                     | `take` 783-826                          |
| `Allow`                                                                | `workspaces.remove` 的 `discardChanges` |

### `ModelLoading.tla` → 客户端设置页

| TLA+ 动作                                      | 代码                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------- |
| `Ask` / `Retry`                                | `form.ts:288-296` / `343-345`                                                     |
| `AnswersWithModels` / `AnswersEmpty` / `Fails` | `form.ts:299-303` / 同 / `305-312`                                                |
| `ChooseAnother`                                | `form.ts:348-357`                                                                 |
| —                                              | host 侧：`product.ts:765-796`、`runtimes/src/offer.ts`、`ssh/runtimes.ts:694-697` |

### `MessageDelivery.tla` → `conversations/engine.ts`

| TLA+ 动作                | 代码                  |
| ------------------------ | --------------------- |
| `Sends` / `JoinsTheTurn` | 323-459 / 430-441     |
| `LaneTakes`              | 992-1006              |
| `Asks` / `Answered`      | 1277 / 1349           |
| `Finished` / `Failed`    | 1437-1442 / 1413-1434 |
| `Stop` / `Stops`         | 764-793               |
| `Recall`                 | 908-937               |

### `ExternalChat.tla` → `channels/`

| TLA+ 动作                                                              | 代码                                                  |
| ---------------------------------------------------------------------- | ----------------------------------------------------- |
| `Enable` / `Disable`                                                   | `service.ts:190-235`                                  |
| `Connects` / `AuthRefused` / `OtherFailure` / `Backoff` / `TargetGone` | 358-359 / 329-333 / 345-347 / 349-356 / 337-343       |
| `Receives` / `Drops` / `Accepts` / `Defers`                            | `parse.ts` / `service.ts:383-386` / 407-421 / 388-390 |
| `Splits` / `Attaches` / `Sends` / `SendingFails`                       | 487-492 / 494-511 / 512-522 / 523-527                 |
| `PartCount`                                                            | `split.ts:18`                                         |

### `AgentOccupancy.tla` 与迁移 0059 之前的实现

> 下表保留旧模型的对应关系。自迁移 0059 起，同一智能体可以在不同聊天并发回复。[Engine](../apps/host/src/conversations/engine.ts) 按聊天和智能体排队，已移除 `busyElsewhere` 和 `occupancies`。跨聊天互斥的 TLC 结果只适用于旧模型，当前约束见[项目聊天测试](../apps/host/test/project-leader.test.ts)。

| TLA+ 动作                      | 代码                                                                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Sends` / `Send(c, same, how)` | `Engine.send`：`clientId` → 自己聊天的回合（`joinable`）→ `busyElsewhere` → 同一个同步事务里写行；插话没落上、退回去排队的那一步再问一次 `busyElsewhere` |
| `Start(c)`                     | `#wake` → `inContext`（外面是 `inSequence`）→ `#execute`                                                                                                 |
| `Ask(c)` / `AnswerFrom(c)`     | `#asked` / `answerAsk`                                                                                                                                   |
| `StopFrom(c)` / `End(c, how)`  | `stop` / `#runReply` 的收尾                                                                                                                              |
| `HostStops`                    | `recover()`                                                                                                                                              |
| `Asked` / `Answered`           | `AgentCollaboration.ask` → `#run` → `Engine.speakFor`（占用记在 `#answerIn`）                                                                            |
| `Arrives(c)`                   | `AgentCollaboration.#deliver` → `Engine.deliver`                                                                                                         |
| `RewindIn(c)`                  | `rewind`（`shared_context`）                                                                                                                             |

### `AgentRequest.tla` → `collab/`

| TLA+ 动作              | 代码                                                                              |
| ---------------------- | --------------------------------------------------------------------------------- |
| `Asks` / `Ask(c)`      | `request_agent` 的 handler：`AskLanding` 是它的提问顺序，`MayBeAsked` 是规则      |
| `ReadsTheAnswer`       | 工具的答案回到模型。没有对应的代码：它只说明两次调用不会是同一步                  |
| `Begin` / `NeverBegan` | `#run`：`placed` → `Engine.speakFor`；开始不了时 `fail`，接着 `#deliver`          |
| `SaysAnswer`           | `answer_request` 的 handler → `AgentRequests.answer`                              |
| `TurnEnds`             | `#run` 在 `speakFor` 返回之后：没回答的结成 `failed`，然后 `#deliver`             |
| `AskerEnds`            | 回合结束，下一条回复从零计（换了一个 `from_reply_id`）                            |
| `Cancel(byAsker)`      | `cancel_request` 的 handler、`collaboration.cancel` → `AgentCollaboration.cancel` |
| `HostStops`            | `recover()`：在跑的 `fail` 并 `#deliver`，`untold()` 的补送                       |

### `ReportCursor.tla` → `tasks/shared-reports.ts`

| TLA+ 动作     | 代码                                                                       |
| ------------- | -------------------------------------------------------------------------- |
| `Turn(takes)` | `SharedReports.for`（`Candidates`、`Digest`、`Seen`）；运行时接受后 `told` |
| `Switch`      | `projects.update` 的 `shareReports`；从关到开时写 `reports.since.<项目>`   |
| `Clock`       | 时钟。没有对应的代码                                                       |
| `Reported(r)` | `finish_task` 写下的汇报                                                   |

---

## 12. 怎么跑

```bash
pnpm tla            # tools/tla 里每个规格都跑
node tools/tla/run.mjs --only TaskBoard --verbose
```

本机没有 JVM，所以 `tools/tla/run.mjs` 自己把工具链取回来，钉死版本 + sha256 + 字节数，校验通过才用：

| 件              | 版本                  | sha256                             |
| --------------- | --------------------- | ---------------------------------- |
| `tla2tools.jar` | v1.8.0                | `23fd7a13…d091d`（4,514,955 字节） |
| Temurin JDK     | 21.0.13.1+2 linux x64 | `bb8a93f9…222e`                    |

两者落在 `.tools/tla/`（已被 `.gitignore` 的 `.tools/` 覆盖），不解包到系统目录、不需要 root、jar 不进仓库。第二次跑直接复用；摘要不符就重取并再校验一次。

---

## 13. 删除清单（每条带依据）

删除前：**1586 个受版本控制的文件、735,682 行**。删除后见 §15。

| #  | 位置                                                                                                                                                                                                                   | 为什么走不到                                                                                                                                                                      | 依据                                                                                                                                      |
| -- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| 1  | `apps/client/src/pages/settings/machines/add-machine.tsx`（459 行，整文件）                                                                                                                                            | 唯一挂载点 `machines.tsx:433` 在 `adding()` 之下，`adding` 只在 `host.can("machines.enroll")` 为真时置 true；主机从不注册                                                         | TLC `AddMachineNeverShown`、`DialogNeverOpens`；coverage `OpenDialog`/`OpenSshForm`/`Install` 全 0:0；`op(...)` 注册表里没有 `machines.*` |
| 2  | 同上的五个 stage 文案、`installSlow` 10 s 计时、错误面板、`enroll`/`install` 两条分支                                                                                                                                  | 同上（都在 1 里）                                                                                                                                                                 | 同上                                                                                                                                      |
| 3  | `apps/client/src/pages/settings/machines/phone-pairing.tsx`（207 行，整文件）                                                                                                                                          | 唯一挂载点 `machines.tsx:426` 在 `host.can("machines.phoneLink")` 之下                                                                                                            | TLC `PhonePairingNeverShown`；grep `machines.phoneLink` 只在客户端出现                                                                    |
| 4  | `machines.tsx` 里的「添加机器」按钮与空态动作                                                                                                                                                                          | `host.can("machines.enroll")` 恒 false                                                                                                                                            | TLC `AddMachineNeverShown`                                                                                                                |
| 5  | `machines.tsx` 里的「连接手机」按钮                                                                                                                                                                                    | 同上（`phoneLink`）                                                                                                                                                               | TLC `PhonePairingNeverShown`                                                                                                              |
| 6  | `apps/host/src/product.ts` 的 `installs: () => []`                                                                                                                                                                     | 唯一的读者是 1 里的对话框                                                                                                                                                         | 删 1 之后 grep `installs` 在 host 端只剩无关注释                                                                                          |
| 7  | `apps/host/src/access.ts` 的 `x-eta-token` 请求头                                                                                                                                                                      | 客户端从不发这个头                                                                                                                                                                | grep `x-eta-token` 全仓为 0（连同删掉断言它的那条测试）                                                                                   |
| 8  | `App.tsx` 的「需要 Eta 桌面应用」横幅 + `dismissCompatibility`                                                                                                                                                         | `desktopTooOld(applicationVersion)` 当 `MIN_DESKTOP = "0.1.0"` 恒 false：`compareVersions(v, "0.1.0") < 0` 要求 v < 0.1.0，而发布版本不低于 0.1.0；`dev`/无版本时该函数返回 false | `packages/client-contracts/src/desktop.ts:13,55-61`                                                                                       |
| 9  | i18n `thisHostNeedsTheEtaDesktop`、`dismissCompatibilityWarning`                                                                                                                                                       | 只被 8 使用                                                                                                                                                                       | grep 为空                                                                                                                                 |
| 10 | i18n `machines.ts` 里 36 条只被 1/3 使用的文案（`addMachine`、`connectPhone`、`machineInstall*`×6、`machineGenerateCommand`、`sshTarget`、`sshPasswordPromise`、`copyInstallCommand`、`thisOneTimeCommandIsValid` 等） | 读者随 1/3 一起删掉                                                                                                                                                               | grep 每条 key 在 `apps/client/src` 为 0                                                                                                   |
| 11 | `apps/client/dmg.json`                                                                                                                                                                                                 | macOS 打包配置，全仓无引用；`nsh.json` 的图标已指向 `Yuki-Logo.png` 与 `.nsh/icons/macos.png`                                                                                     | grep `dmg.json` 为 0                                                                                                                      |
| 12 | `apps/client/icon.iconset/`（10 个 png）                                                                                                                                                                               | 同上，无引用                                                                                                                                                                      | grep `icon.iconset` 为 0                                                                                                                  |
| 13 | `scripts/vendor/client-icons.ts`                                                                                                                                                                                       | 读 `apps/client/assets/Eta-Logo.png`，该文件已不存在，跑必然 ENOENT；唯一引用者是 14                                                                                              | grep `writeClientIcons` 为 0；`ls apps/client/assets` 无 `Eta-Logo.png`                                                                   |
| 14 | `scripts/vendor/nsh-client.ts`                                                                                                                                                                                         | 从已不存在的 `../apps/eta/scripts/notices` 导入，无任何调用者；它的功能已由 `scripts/client-assets.mjs` 与 `scripts/nsh.mjs` 接管                                                 | grep `nsh-client` 只剩 `client-assets.mjs` 的一行来源注释                                                                                 |
| 15 | `apps/client/test/fixtures/progress-notifications.tsx` 的 `ssh` 分支 + `test/progress-notifications.test.tsx` 里那条 10 s 断言                                                                                         | 该用例整条都在测 2 的十秒计时                                                                                                                                                     | 同 1                                                                                                                                      |

### 13.1 这一轮（PR #76 合并之后）删掉的

合并把旧任务详情页和独立日志分支换成了一条执行会话，留下的孤儿和上一轮不同：不再是一整块界面，而是一批**再也没人读的声明**。判据换成了机械的两条，一起用：

- `node .tools/scan-dead.mjs`（临时脚本，不进仓库）：对每个导出名，在全仓（含 `test/`、`scripts/`、`App.tsx`）里数出现次数；只有「除自己那一行声明以外，一次都不出现」才算死。
- `node .tools/reach.mjs`（同上）：从**真的入口**（`apps/client/App.tsx`、`apps/host/src/main.ts`、`apps/remote/src/relay-main.ts`）顺着 import 走一遍，走不到的模块才算死模块。

按这两条，这一轮删了 9 个声明、1 个模块、5 条 i18n：

| #  | 位置                                                                                                                           | 为什么走不到                                                                                         | 依据                                                           |
| -- | ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| 16 | `apps/client/src/pages/tasks/plan.tsx` 的 `TaskPlan`（97 行）                                                                  | 旧任务详情页的 Plan 页签，随 #73 一起没了；`TaskPlanBoard` 还在用，`TaskPlan` 没有读者               | 全仓 1 次出现（就是声明本身）；`reach.mjs` 从 `App.tsx` 到不了 |
| 17 | `apps/client/src/pages/tasks/facts.ts` 的 `workspaceText`、`taskWhen`、`taskMoment`                                            | 同上，旧任务页的行内文字；删掉 `taskWhen` 之后 `taskMoment` 跟着没人读，一并删掉（连带 3 个 import） | 三者在全仓的读者只有彼此                                       |
| 18 | `apps/client/src/components/machine-link.tsx` 的 `machineLinkWhat`                                                             | 只有旧的机器链接语用；`MachineLinkWhat` 这个类型仍被 `machineLinkText` 用，函数本身没人调            | 全仓 1 次出现                                                  |
| 19 | `apps/client/src/components/agent-face-motion.tsx`（整文件 + 它的 fixture 与用例）                                             | 文件自己写着「Not used on any screen yet」；除了那条 fixture，没有任何入口引用它                     | `reach.mjs` 从 `App.tsx` 到不了；全仓只有 test 引用            |
| 20 | `emptyTotals`（`apps/host/src/usage/index.ts`）                                                                                | 只是 `emptyUsageTotals()` 的一层包装，没有调用者                                                     | 全仓 1 次出现                                                  |
| 21 | `ErrorsOf`（`packages/remote-protocol/src/index.ts`）                                                                          | 给方法的错误码起的泛型别名，没有用上                                                                 | 全仓 1 次出现                                                  |
| 22 | `LLM_PROVIDER_ID`（`client-contracts/src/llm.ts`）、`OperationAction`（`operations.ts`）、`MachineInstallView`（`product.ts`） | 三个都属于这台主机从不注册的家族（`llm.*`、`machines.install`，见 §2 的注册表实测）                  | 各 1 次出现；`machines.install` 从不在 `hello.ops` 里          |
| 23 | i18n `taskOwnWorktree`、`taskOwnWorktrees`、`taskProjectDirectory`、`taskToday`、`taskYesterday`                               | 读者正是 17 里删掉的那几个函数                                                                       | grep 每条 key 在 `apps/client` 为 0                            |

删完之后 `scan-dead.mjs` 报「read by nothing, not even their own file: 0」，`reach.mjs` 从 `App.tsx` 到不了的只剩 `pages/templates/role-card.ts` —— 那个是 `scripts/agent-templates.ts` 在用的，不是死代码。

另外有一类**没删**：被导出了但只在定义它的那个文件里被读（`NOTHING_THERE`、`patternOf`、`sanitize` …）。删掉 `export` 是整理，函数本身还有生产代码在用。`snoozeDeadline` 后来连自己的文件都不读了，本轮按死代码删掉；安静时段的计算在客户端 `snoozeUntil`。

删除后每条符号的全仓 grep 结果：`AddMachine` 0、`add-machine` 0、`PhonePairing` 0、`connectPhone` 0、`machineInstallConnecting` 0、`copyInstallCommand` 0、`writeClientIcons` 0、`icon.iconset` 0、`dmg.json` 0、`x-eta-token` 0、`thisHostNeedsTheEtaDesktop` 0。

（`phone-pairing` 与 `client-icons` 各剩 1 处，都是散文：`docs/DESIGN.md` 的一处列表里已删掉该文件名残留的逗号，`scripts/client-assets.mjs:5` 是讲「从 eta 的 `scripts/client-icons.ts` 移植过来」的 MIT 出处说明，按 VENDORED 要求保留。）

---

## 14. 复核后决定不删的（以及模型报了但代码其实是对的）

### 14.1 不删，理由

| 项                                                                                                          | 任务里的说法                     | 复核结论                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `apps/client/src/pages/settings/machines/machine-dialogs.tsx` 的**重命名**、`machine-update.ts` 的**升级**  | 「主机重命名与升级入口都走不到」 | 走不到**在这台主机上**，但它们由 `host.can("machines.rename")` / 「kind==="daemon"」决定，而 client 是给任意符合 pipe 协议的主机用的通用客户端；`apps/client/test/fixtures/machines-remove.tsx` 与 `host-update.test.tsx:391` 会提供这两个 op 并驱动它们，删了要连带删掉**通过中**的测试。留，并在此记录这是「本产品的主机不提供」而不是「代码不可能运行」。 |
| `nsh.json` 的 `eta-camera.invalid`、`eta-export.invalid`                                                    | 「没有任何代码读」               | **错**。`apps/client/src/pages/connection/scanner.tsx:7` 用 `https://eta-camera.invalid/` 当相机扫码 webview 的 baseUrl，`apps/client/src/services/file-saver.tsx:129` 用 `https://eta-export.invalid/` 当导出用 webview 的 baseUrl。这两条是 webview 的**允许来源名单**，删掉扫码和图片导出就废了。                                                         |
| `nsh.json` 的 `ETA_RELEASES_URL`、`process.execute` 的 `eta-host`/`eta-host.exe`                            | 「只有桌面启动那条路会用」       | `eta-host` 由 `local-host.ts` 通过 nsh 的 `run()` 执行，`env` / `cmd.exe` 由 `desktopHostLauncherCommand` 写进启动命令。名单留在 `nsh.json`。原先导出的 `desktopHostProcessGrants` 没有生产代码读取，本轮删了，测试改成直接核对 `nsh.json`。                                                                                                                 |
| `@yuki/client-contracts` / `@yuki/client-wire-proto` / `@yuki/places` 三个包名，`components/editor/` 目录名 | 不删                             | 同意：真在编译，是代码本体。改名是另一条任务。                                                                                                                                                                                                                                                                                                               |
| 26 个 `eta.*` 存储键                                                                                        | 不删                             | 同意：真在读写，改名要迁移。                                                                                                                                                                                                                                                                                                                                 |
| `nsh.json` 的 `schemes: ["eta"]`、`eta://` 解析（`connect-link.ts`、`templates/link.ts`）                   | 不删                             | 同意：模板画廊从设置能打开，`workspace.tsx:1131` 有入口 —— 这一条是本轮**改正**的，上一轮曾误报为死代码。                                                                                                                                                                                                                                                    |
| `VENDORED.md` / `README` / `DESIGN.md` 的移植出处                                                           | 不删                             | 同意：MIT 要求署名。                                                                                                                                                                                                                                                                                                                                         |
| `packages/client-contracts/src/desktop.ts`（`MIN_DESKTOP`、`compareVersions`、`desktopTooOld`）             | 上一轮留着                       | 本轮删了。删掉横幅之后全仓只剩 `test/desktop.test.ts` 在引用。按「只有测试引用也算死代码」，函数、测试和包导出 `./desktop` 一起去掉。                                                                                                                                                                                                                        |
| `packages/client-contracts/src/inbox.ts` 的 `InteractionStatus: "expired"`                                  | —                                | 没有写入者（`questions.ts` 只写 `answered`/`canceled`，其头注释明说超时不在范围内）。但它是**协议值**，客户端不读它。留，记在这里。理由是删一个跨端协议里的枚举值会改契约。                                                                                                                                                                                  |

### 14.2 模型报了、但代码其实是对的（分歧）

写出来是为了以后不要照着模型去「修」这些。

1. **「review 只能从 doing 进」不成立，而且不该成立。** `board.ts:1373` 对用户的移动只校验状态名，菜单给七个状态。TLC 第一次就找到了 `todo → in_review` 这一步。代码的本意是「用户想怎么摆就怎么摆，只有主机自己的移动必须有依据」。不变量因此改写成 `ReviewFromARunStartsFromWork`。

2. **「放弃之后会重新连上」不成立。** 主机一直不回来时，客户端会「放弃 → 60 s 后重试 → 再放弃 5 次 → 放弃」永远循环。TLC 把这个循环当反例打回来，那是**代码的设计**（`host.ts:246-262`），不是 bug。`GivenUpIsNotFinal` 只承诺「还会再试」。

3. **「排队的回复一定会跑完」在「运行时无限反问」下不成立。** 一个回合里运行时可以一直提问，队列就一直排着。给它加上每回合反问次数上限之后性质才成立 —— 那个上限正是代码的事实（回合会结束）。

4. **`served()` 在冷启动返回 true，但它什么也决定不了。** `features.ts` 的注释读起来像「没连上时什么都要画」，实际上 `showsWorkspace` 在第一帧 hello 之前根本不画工作区。`OpAnnounce.tla` 里把「hello 之前什么都不画」写成了不变量，`DrawEarly` 那条动作因此被删掉 —— 它描述的是一条走不到的路径。

5. **「一个 snooze 到点的行不算未读」不成立。** 主机的条件是 `snooze_until IS NULL OR snooze_until <= now`，到点的行**算**未读。不变量从「snooze 的都不算」改成 `UnreadExcludesNotYet`。

6. **「任务被 block 一定会自己解开」不成立。** 依赖可以被再次取消，于是任务合法地一直 blocked。真正的规则是「gate 好了就解开」，不是「迟早解开」；性质只能写成 `QuestionIsNotLeftHanging`（问题一定会被作答或取消）。

---

## 15. 验证

2026-12-15 更新任务聊天模型后，`pnpm tla` 的 10 个模型全部通过。仍有 4 个未触发的动作，分别属于 `OpAnnounce` 和 `TaskBoard`。下表保留首次清理代码时的验证记录。

2026-12-17 加上 §17 的三台之后是 16 个，全部通过；未触发的仍是那 4 个。各台的数记在它那一节的「TLC 结论」里。

| 项                                  | 结果                                                                                                                                         |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `pnpm tla`                          | **9/9 全部通过**，共 20,000+ 可达状态；不可达动作 4 个（§2、§4）                                                                             |
| `pnpm check`                        | 通过（host typecheck + client check + design lint 6/6）                                                                                      |
| `pnpm test`（host/remote/packages） | 11 失败 / 1034 通过；**改动前基线是 12 条同名失败**（`attachment-files`×2、`e2e`×6、`ssh-agents`×2、`task-runs`×1、`nested`×1 抖动），无新增 |
| `pnpm test:client`                  | 49 失败 / 1437 通过（删掉的是 §13 第 15 项那条只测十秒计时的用例）；**49 条失败逐条同名**，无新增                                            |
| 删除后 grep                         | §13 每条符号为 0（两处散文例外已说明）                                                                                                       |

计数（`git ls-files`）：

|        | 文件数   | 受控行数    |
| ------ | -------- | ----------- |
| 改动前 | 1586     | 735,682     |
| 改动后 | **1592** | **733,709** |
| 差     | +6       | −1,973      |

删掉 15 个文件：`add-machine.tsx`、`phone-pairing.tsx`、`dmg.json`、`scripts/vendor/client-icons.ts`、`scripts/vendor/nsh-client.ts`、`icon.iconset/` 里 10 个 png。新增 21 个：`tools/tla/` 下 9 个 `.tla` + 9 个 `.cfg` + `run.mjs` + `.gitignore`，加上这份文档。

### 没有做到的一项

**没有截图。** 要求是「群聊、任务、收件箱、外部聊天四条主路径在默认 / Win98 / XP 与桌面 / 平板 / 手机下各留截图」，本环境里没有可驱动的浏览器（`java` 与 Chrome 都不在，nsh 通过容器跑但没有截图接口），我没有伪造这一项。

已经有的替代证据：`pnpm test:client` 在 390 / 1024 / 1440 三个宽度、三套皮肤下真实渲染了两百多个界面并逐条断言内容（`chat-list-skins`、`board-columns`、`inbox`、`channels-settings`、`density`、`appearance` 等），删掉的四类界面（AddMachine、PhonePairing、安装阶段、桌面版本横幅）在其中没有任何用例依赖 —— 这正是「没删到在用的东西」的可执行证据，只是不是图片。

---

## 16. 后来补上的三台（指令，以及 SSH 连接）

前十台没有覆盖「一句话怎么被送出去」。那是两台机器，加上 SSH 连接自己的一台。判据和前面一样：转移按代码写，不变量按代码守住的规则写，TLC 穷举。

### 16.1 聊天里的一条指令（`SlashDelivery.tla`）

输入是这句话的形状（空白、普通话、`/clear`、`/new`、名字后面还有字、`/compact`、带参数的 compact、别的斜杠命令、多行）、有没有文件、单聊还是群、用户选了插话还是排队、当前回合能不能插、运行时接不接受插话 / compact / 排队、会话是不是还没拿过转录、能不能在这里清空上下文。

落点只有七个：拒绝、在这里重置、`Session.compact`、把斜杠原文当提示、排队、插话、新开一轮。

TLC：**6912 个可达状态，9 条不变量通过。** 其中几条是代码里容易写反的：

- 精确的 `/clear`、`/new` 且没有文件、又允许重置，才在客户端重置，不发给运行时。
- 裸 `/compact` 只有在单聊、会话里已经有转录、运行时有 `Session.compact` 时才走 compact。新会话先交转录，命令不执行。
- 斜杠命令不插进正在进行的回合。用户选了排队而且有人正在回复时，也不插话。

### 16.2 任务评论怎么交出去（`TaskComment.tla`）

`steer` / `queue` / `restart` / `record`。空评论直接拒绝。`record` 只记下，不调用 `receive`。`restart` 先停掉还开着的运行；只有任务还能做、又不是父任务时才再开一轮。`queue` 是例外：任务已经不能做，但这一道还有运行没结束，评论仍然排在后面。插话被接受就结束；插话失败并且这一轮因为「不是正在收尾」而停了，就不再排队。

TLC：**192 个可达状态，9 条不变量通过。** `restart` 在不能再做的任务上会停掉还开着的运行，但不会再开一轮。这是 `board.ts` 的 `wake` 和 `runner.ts` 的「先停再决定要不要醒」叠在一起的结果，模型按代码记，不按「restart 总是再开一轮」来记。

### 16.3 SSH 连接（`SshLink.tla`）

`disconnected → connecting → deploying → connected`，掉线后 `reconnecting`，再试。签到被拒是 `auth-failed`，别的不能靠重试修好的是 `error`，梯子用尽是 `reconnection-failed`。这三态都把 `want` 清掉，直到用户再 `connect`。模型里的梯子长度是 3（代码是 9）；要证明的是「最后一次才放弃」，不是那九个具体秒数。连上之后程序是 `running`、`failed` 或 `pending`，没连上就没有程序。

TLC：**39 个可达状态，6 条不变量、1 条时序性质通过**（`TerminalUntilAsked`：放弃之后不会自己变成重试中）。

### 16.4 这一轮删掉的死代码

判据：生产代码里，除了定义本身，读者只有测试。测试随它一起删。类型别名如果是协议形状、生产代码靠结构类型在用（`OperationCall`、`TaskDetailSections` 这类），留着，它们没有可执行的函数体。

| 删掉的                                                                                                                                                                                                                             | 为什么是死的                                                                                                                    |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `places/flow.ts`、`places/suggest.ts`                                                                                                                                                                                              | 添加项目的纯状态机和搜索建议。注释写着各端共用，客户端对话框没有调用，全仓只有 `places.test.ts`。                               |
| `manualRepoChoices`                                                                                                                                                                                                                | 手打仓库的选项。`isCloneable` / `cloneUrlOf` / `repoName` 仍被克隆用，留下。                                                    |
| `desktop.ts` 与 `./desktop` 导出                                                                                                                                                                                                   | 见 §14.1。                                                                                                                      |
| `packages/runtimes/src/acp/client.ts`                                                                                                                                                                                              | `AcpAgent` 没有任何引用，包括测试。                                                                                             |
| `plugin-fields.ts` 里的解析和校验函数，以及 `re2js` 依赖                                                                                                                                                                           | 设置页只用类型。`parseConfigFields`、`fieldIssue`、`agentLevel` 只有测试调用。                                                  |
| `snoozeDeadline`                                                                                                                                                                                                                   | 主机不计算安静时段。客户端 `snoozeUntil` 在用。                                                                                 |
| `nextInboxTask`                                                                                                                                                                                                                    | 关任务时回到收件箱页，没有调用「下一条还在的任务」。                                                                            |
| `readingColumnWidth`、`formatJumpCount`、`restingColumn`                                                                                                                                                                           | 页面只用 `chatColumnCap`。                                                                                                      |
| `ActorName`、`launcherPath`、`LineReader`                                                                                                                                                                                          | 分别只被夹具、包装路径测试、协议测试引用。                                                                                      |
| `groupBlocks`、`sentToDraft`、`isCaptainReview`、`isCustomKind`、`signsIn`、`isMonthDuration`、`billingRetryAt`、`patchCounts`、`withoutAnsi`、`exitCodeOf`、`stateSection`、`desktopHostLauncherName`、`desktopHostProcessGrants` | 各自只有测试引用。同文件里仍被生产代码调用的留下（`commandOf`、`keyMissing`、`modelSource`、`fullOutputOf`、`chatColumnCap`）。 |

## 17. 项目聊天的占用、请求、共享汇报（迁移 `0038` 之后的样子）

三台各有一个模型（`AgentOccupancy.tla`、`AgentRequest.tla`、`ReportCursor.tla`），`pnpm tla` 和其余十三台一起跑。每张表按代码写，最后一列是证明它的用例；表后面的「TLC 结论」是穷举出来的数。接口和不变量的全文见 [`project-leader.md`](project-leader.md)，决定见 [ADR-0004](adr/0004-project-leader-shared-context.md)。2026-12-20 取消独立项目 Leader 之后：「没点名给谁」按运行配置读（§17.1），谁能问谁只剩全局 Leader（§17.2）；表里引用的用例名是 0038 交付时的名字，改造中有改写。

### 17.1 一个智能体在一个项目里的占用

> 以下表格和 TLC 结论记录迁移 0059 前的行为。当前主机按聊天隔离会话，协作请求仍有自己的排队规则。[兼容区段](../apps/host/src/product-targets.ts) `conversations.occupied` 恒为空数组。

占用不是一张表，是从回复行推出来的：同一个 `(projectId, agentId)` 在这个项目的**任意一条普通聊天**里有在飞的回复行（`queued` / `working` / `waiting_for_input` / `stopping`），就是占着（`Engine.busyAnywhere`）。回答别的智能体请求的那一轮不往任何时间线里写回复行，所以另记一份（`Engine.#answering`），从它说出第一个字之前到结束之后都算占着，答完也算。主机是唯一裁决者，客户端的灰按钮只是预告。

| 事件                                                                       | 门                                               | 转移                                                                                                                                 | 用例（`project-leader.test.ts`，另注的除外）                                                                                                                              |
| -------------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 一条消息要交给它（历史话题没点名的给运行配置；点名；单聊给创建时的智能体） | 它在项目里空闲                                   | **同一个同步事务**里写下用户行、它的回复行（`queued`）和参与记录 → 占着                                                              | routes a message that names nobody to the Leader…                                                                                                                         |
| 同上                                                                       | 它在项目的**另一条**聊天里占着，或在回答一个请求 | 整条拒绝 `agent_busy`：什么都不写，附件不被认领，草稿不丢                                                                            | refuses a message to an agent working in another chat of the project…；`collaboration.test.ts` 的 holds the agent asked while its turn answers…                           |
| 想插进正在跑的那一轮，没插进去（那一轮在中间结束了）                       | 再问一次别的聊天有没有它                         | 没被接走：消息留着，一行 `agent_busy` 说明；否则照常排在后面                                                                         | `project-leader-review.test.ts` 的 takes nothing in its chat when another chat of the project took the agent meanwhile                                                    |
| 一条消息点名几位，其中一位在别处占着                                       | —                                                | 整条拒绝，点名是谁、在哪；不部分派发，不叫醒任何人                                                                                   | refuses a message that names several agents whole when one of them is busy…                                                                                               |
| 同一个合法 `clientId` 再发一次                                             | 任何                                             | 返回原结果。**去重在忙碌判断之前**                                                                                                   | answers a message sent again by its id with what it answered before, busy or not                                                                                          |
| 在它正占着的那条聊天里再发                                                 | —                                                | 照 ADR-0001：插话或排队，不拒绝                                                                                                      | （原有用例不变）                                                                                                                                                          |
| 别的智能体请求它（`request_agent`）                                        | 它在这个项目里哪儿都不占着                       | 回答的那一轮开始 → 占着，直到这一轮结束                                                                                              | `collaboration.test.ts` 的 holds the agent asked where the project has no chat to answer as…、keeps the agent asked held until its turn has ended…                        |
| 它问的答案送回它发起请求的那条聊天（`Engine.deliver`）                     | 不看占用                                         | 那条聊天里写下一条等着的回复；轮到它在那条聊天里空闲才跑                                                                             | `collaboration.test.ts` 的 lets a Leader hand work to an agent…；`project-leader-review.test.ts` 的 has what is brought to it wait for the agent's turn elsewhere…        |
| 到 SSH 机器的连接断了又连上                                                | —                                                | 远端还在跑的那一轮不结束，回复行还在飞，占用不变；连回来之后别的聊天发消息照拒 `agent_busy`；从 SSH 主机的页面结束那一轮，占用才释放 | `ssh-agents.test.ts` 的 keeps an agent of the machine to the one chat of its project where its turn goes on, through a disconnect…                                        |
| 它的回复结束（done / failed / stopped）                                    | —                                                | 不再占着                                                                                                                             | does not keep the agent once its turn is stopped, or fails                                                                                                                |
| 主机重启                                                                   | `recover()` 把死进程留下的在飞回复结成失败       | 都不再占着；同一个智能体在几条聊天里都有已接受的输入时，按接受顺序只让最早的一条继续，其余留在各自聊天里等着                         | runs what was accepted for one agent in several chats one at a time, before and after a restart                                                                           |
| 别的聊天想对它的这一轮插话、停止、重试、撤回、回答提问、恢复               | 这一行不在那条聊天里                             | 拒绝：操作都带 `conversationId`，主机按行核对                                                                                        | keeps the agent to the chat whose turn waits on the person…；`project-leader-review.test.ts` 的 is refused to rewind while the agent works in another chat of the project |

守住的规则：

- 一个 `(项目, 智能体)` 同一时刻只跑一轮，在一条聊天里；别的项目、别的智能体、任务的运行互不影响（keeps other agents, other projects and a task's run out of it）。
- 回答请求的那一轮也算一轮：它在跑的时候，这个项目的任何聊天都不接给这个智能体的话，它回答时所在聊天里已经排着的要等它结束。
- 旧一轮的迟到回调按 `replyId` 对不上当前运行而作废，解不开新一轮。
- 一轮**没能开始**的回复不会永远挂着：准备提示词时抛了错，`#wake` 把它结成失败（原来只有轮次开始之后的失败会被记录）。
- 有自己上下文的话题（分叉出来的）不算项目的共享上下文，但占用照算：同一个智能体在别处占着时，分叉话题里的「从那里重跑」也拒。

#### TLC 结论

`AgentOccupancy.tla`：21,582 个可达状态，17 条不变量通过，没有 0:0 的动作。两条聊天（主聊天、话题）、一个智能体，最多接受三次；回答请求的那一轮是 `speaking`，`door` 说它以主聊天的身份说话，还是不以任何聊天的身份。

- 被证明的性质里有一条值得单独记：`OneTurnAtATime` 数的是**在跑的那一轮**，不是「回复行在几条聊天里」。同一个智能体在两条聊天里各有一条回复行是走得到的——答案送回发起方那条聊天（`Arrives`）时不看占用，那里就多一条等着的。那条等着的不会和在跑的那条同时开始（`Start` 的门，加上 `RunsInAcceptanceOrder`）。所以接受时的门是 `AcceptedOnlyWhenFree`，`Arrives` 是它唯一的例外，模型里单独列成一个动作。
- `Init` 允许每条聊天各有一条已接受的回复，那是旧版本的主机可能留下的；此后让同一个智能体同时占着两条聊天的只有 `Arrives`。
- 回答请求的那一轮不靠回复行也占着人：`AskedOnlyWhenFree`（只在这个智能体哪儿都不占着时开始）和 `SpeakingHoldsSomewhere`（开始之后一直占着，到它结束）。把 `Held` 里这一项拿掉，后者立刻被打回来。
- 一条消息想插进正在跑的那一轮、没插进去，会退回去排在那一轮后面：这一步再问一次「别的聊天有没有这位智能体」（`ReservedOnlyWhenFreeElsewhere`）。问第一遍和插话之间隔着一次到运行时的往返，那一轮可能在中间结束、别的聊天在中间把人接走；这时这条消息留在聊天里当话，一行系统行说明它没被接（`agent_busy`），不起回复。
- 变异检查七处（回答的那一轮不占、发消息不查另一条聊天、一轮挨着在跑的或回答请求的开始、不按接受顺序、`clientId` 放到忙碌判断之后、退回去排队时不查忙……），每一处都被一条不变量打回来。

### 17.2 智能体之间的请求（`agent_request.status`）

| 从                                 | 事件                                         | 到                                  | 门                                                                                                                                           | 用例（`collaboration.test.ts`，另注的除外）                                                                                                           |
| ---------------------------------- | -------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| （没有）                           | `request_agent`，说话的不是任何聊天          | （没有）                            | 不写行：回答没有地方送回去                                                                                                                   | lets no turn that speaks as no chat ask…                                                                                                              |
| （没有）                           | `request_agent`，合规，对方在项目里空闲      | `queued`，接着 `working`            | 行先写，再开始对方那一轮（`AgentCollaboration.ask`）                                                                                         | carries a question from one project's Leader to another's…                                                                                            |
| （没有）                           | `request_agent`，对方在忙                    | `failed`（`brought_at` 当时就写上） | 什么都没启动：`detail` 写在哪忙，`nothing was queued`；发起方不被叫醒。忙 = 在项目的某条聊天里有一轮、在回答别的请求、或对它的这一条还没结束 | does not queue a request behind an agent working elsewhere…；keeps the agent asked held until its turn has ended…                                     |
| `queued`                           | 回答的那一轮开始                             | `working`                           | `to_conversation_id` 是它借的聊天，或 NULL                                                                                                   | （同上，逐项）                                                                                                                                        |
| `queued`                           | 那一轮开始不了（智能体或项目没了，引擎拒了） | `failed`                            | `#run` 接住，立刻告诉发起方                                                                                                                  | ends a request whose answering turn could not be started, and tells the one who asked；模型里的 `NeverBegan`                                          |
| `working`                          | `answer_request`                             | `answered`                          | 只能一次；`task` 必须是回答的那个项目里的；`result` 落库**之后**才在发起方聊天里投递                                                         | lets a Leader hand work to an agent…；`project-leader-review.test.ts` 的 answers a request with a task of the project answered for, and with no other |
| `queued` / `working`               | 对方那一轮失败，或没回答就结束               | `failed`                            | 发起方被告知 `[no answer from …]`                                                                                                            | （同上，逐项）                                                                                                                                        |
| `queued` / `working`               | 发起方 `cancel_request`，或人收回            | `cancelled`                         | 正在回答的那一轮被停掉；人收回时发起方被告知一次，发起方自己收回时不告                                                                       | is taken back before it is answered, and cannot be twice                                                                                              |
| `queued`（主机重启之后）           | `recover()`                                  | `working`…                          | 照常开始                                                                                                                                     | ends a request the host stopped under…                                                                                                                |
| `working`（主机重启之后）          | `recover()`                                  | `failed`                            | **不重新开始**：那一轮可能已经建了任务                                                                                                       | 同上                                                                                                                                                  |
| `answered`，还没送（主机重启之后） | `recover()`                                  | —                                   | 补送：`brought_at` 为空的终态行                                                                                                              | brings the answer to the one who asked when the host stopped after it was given and before it was brought                                             |

守住的规则：

- 终态（`answered` / `failed` / `cancelled`）不再变；`collaboration.cancel` 对它拒绝 `request_finished`。
- 一条请求只投递一次；一条链最多两层（第三层被拒）；不能问自己。
- 一轮里最多问 5 次，回答请求的那一轮也一样：它不写回复行，它问的按它回答的那条请求计（`from_reply_id`）。
- 谁能问谁由主机定：只有全局 Leader 问，且只从自己的门聊天问，`project` 指明对方所在的项目；项目聊天里的轮次谁也不问，协调归全局 Leader。
- 对方回答的那一轮还在跑的时候（答完了也算），对它的新请求一律拒：不然前一条的回答就没人送。对同一个智能体的下一条请求，要等上一条结束了，**并且**那一轮也结束了。
- 不新建任何用户聊天，不叫醒在忙的智能体，接收方那一轮不往任何时间线里写回复行。

#### TLC 结论

`AgentRequest.tla`：334,788 个可达状态，14 条不变量、12 条性质通过（其中 3 条是公平性下的时序性质）。一次调用的十三个输入（问的是不是自己、说话的是不是任何聊天、是不是在回答、问到第几层、有没有点名别的项目……）连同请求的每一步一起穷举，处理器里的十四个落点每一个都走到了。

**与 2026-12-20 代码的差异**：模型里的「谁能问谁」还是 0038 时代的规则（项目里的互问、跨项目 Leader 问 Leader）；现在的代码只剩全局 Leader 能问（§8.1）。它证明的投递、重启收尾和忙碌拒绝这些机制没有变；模型的提问规则需要随后单独更新。

- 「谁能问谁」写了两遍：`AskLanding` 照处理器的提问顺序抄，`MayBeAsked` 照规则写。两条性质 `KeptOnlyWhereMayBeAsked`、`KeptWhereverMayBeAsked` 证明两种读法对每一次调用说的都一样——不该问的没被留下，该问的没被拒。
- 被 TLC 打回来又改对的一处：`AnswerOnlyWhileAnswering` 和 `CancelOnlyWhileOpen` 先写成了状态不变量，TLC 找到同一轮里第二次 `answer_request`（请求已经是 `answered`）和第二次收回。落点是「已经结束了」，状态没有变，而状态不变量读的是落点之后的状态。两条改成了**一步**的性质。
- 写模型时漏过一条主机的事实：回答的那一轮在跑，问它的人一定发现它在忙。漏了它，下一条请求就能顶替一条还在回答的，前一条的回答再也送不回去。补上之后由 `HeldTakesNothingMore` 守着（变异检查里拿掉它，正是这条被打回来）。
- 变异检查十三处（去掉某一道门、回答落下时不告诉发起方、收回能收回已结束的、不切链……），每一处都被一条不变量或性质打回来。
- 第一版把每次调用的输入都留在状态里，穷举不完；现在只留调用之后的那一步（下一步无论是读工具的答案还是别的，都把它清掉），结论不变。

### 17.3 共享汇报的游标（`report_cursor`）

每个 `(projectId, agentId)` 一份 `seen = (seen_at, seen_id)`，只向前走。

| 事件                               | 条件     | 游标                                                                                 | 用例（`shared-reports.test.ts`）                                                    |
| ---------------------------------- | -------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| 一轮开始，组装提示词               | 开关开着 | **只读**：游标之后、开关这次打开之后、24 小时内、别人写的、没直接给过它的，最新 5 条 | tells a turn nothing while off…                                                     |
| 运行时接受了这一轮的话             | 有候选   | 游标 → 候选里最新的一行（`accepted`，在 `onStart` 里说）                             | …once it is on, and nothing twice                                                   |
| 这一轮没能开始（运行时不肯开会话） | —        | 游标不动，下一次重给                                                                 | leaves the cursor where it was when a turn never reached the runtime…               |
| 开关从关到开                       | —        | `since = now`（设置项），游标不动                                                    | keeps each cursor across a restart, stops telling while off, and starts fresh when… |
| 开关关着                           | —        | 不读，不推进                                                                         | 同上                                                                                |
| 主机重启                           | —        | 游标在表里，原样                                                                     | 同上                                                                                |

守住的规则：

- 不重复给（游标只向前）；一个任务只给最新的一份；自己写的不给；已经在来源聊天里直接给过它的不给。
- 有预算（5 条、每条 600 字符）并且说明超出了多少；不补「关着的那段时间」。
- 不唤醒任何智能体，不往任何聊天的时间线里写，不改任何已读；任务执行会话、自由聊天、起标题的会话都不注入。
- 摘要永远是「另一个智能体的话」：提示词里把它围在一段说明里，不当作指令、权限或用户的确认。

#### TLC 结论

`ReportCursor.tla`：35,689 个可达状态，5 条不变量、10 条性质通过。一个项目、一个被告知的智能体、两个写汇报的、五份汇报；预算在模型里是 3（代码是 5，五份汇报撞不上预算，所以调小），窗口是两个刻度（代码是一天）。

- `ToldOnce`、`CursorMovesForward`、`CursorOnlyWhenTook` 三条合起来是「不重复给」：游标只在运行时接受了这一轮的话之后才动，一动就盖过这一轮**经过**的全部，不只是给出去的那几条。
- `ToldAreNewest`：一个任务有多份汇报时只给最新的那份，其余的在 `Rec` 里被经过，所以游标照样盖过它们，以后也不会再给。
- `SinceOnlyWhenTurnedOn`：`since` 只在开关从关到开的那一步写，别的时候不动。关着的那段时间写的汇报，再打开也不补。
- 变异检查七处（运行时没接受也推游标、给过的再给、补关着时的汇报、关着也读、一个任务给好几份……），每一处都被打回来。

## 18. 电脑操作：helper 的状态、审批提问和动作意向

这一块没有 TLA+ 模型，`pnpm tla` 不跑它。三张表都照代码写（[电脑操作](subsystems/computer-use.md)），最后一列是证明它的主机测试（`apps/host/test/computer-*.test.ts`）。决定见 [ADR-0014](adr/0014-computer-use.md)。

### 18.1 helper 的状态（`HelperStanding`）

主机对 helper 的了解有五种：`idle`、`missing`、`error`、`ok`、`mismatch`（[`HelperLink`](../apps/host/src/computer/helper-link.ts)）。主机启动时不拉 helper，只找它在不在；第一次用到才拉。工具只在 `ok`、握过手、helper 说自己在控制台会话里的时候才给会话。

| 从                            | 事件                                                                                                                                                      | 到                                     | 门                                                                                                                           | 证明                                                                                                                                                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| （没有）                      | 主机启动，找不到 helper（发布版没随包带，或开发时没指一个）                                                                                               | `missing`                              | 位置只在构造时定一次，主机这一趟不再变；不拉、不重试                                                                         | `computer-helper-link.test.ts` "is missing when nothing names one…"；`computer-session.test.ts` "on a Mac without the helper, declares the status alone…"                                                                                                                                                 |
| （没有）                      | 主机启动，找到了，还没拉过                                                                                                                                | `idle`                                 | 同步只找在不在，不起进程；`problem` 是 `null`、权限未知；没有工具给会话                                                      | `computer-use.test.ts` "waits idle from the host's start…"；`computer-helper-link.test.ts` "is missing in a packaged app that carries none, and found in one that does"                                                                                                                                   |
| `idle` / `error`              | `ensure()`：拉起、认证、`handshake`。谁来调：总开关开着时的会话（`ComputerUse.connect()`）、`requestPermission`、`computerUse.status`（`wake()`，在后台） | `ok`                                   | `ready` 和 `handshake` 两处的协议号都是 `HELPER_PROTOCOL`                                                                    | `computer-helper-link.test.ts` "starts an executable as it is, and takes its handshake"；`computer-use.test.ts` "is started in the background by the status operation…"、"is started by requestPermission…"；`computer-session.test.ts` "starts the helper for the first session that may use its tools…" |
| `idle` / `ok`                 | `ready` 或 `handshake` 里的协议号不是主机的                                                                                                               | `mismatch`                             | 之后这一趟不再拉它，直到应用更新、主机重启；不重试                                                                           | `computer-helper-link.test.ts` "refuses a helper of another protocol…"                                                                                                                                                                                                                                    |
| `idle` / `ok`                 | 拉起失败：`open` 退出非零、socket 没出现、令牌被拒、握手超时                                                                                              | `error`（`problem` 是 `helper_error`） | 人打开设置页（`computerUse.status` 调 `wake()`）再试一次，会话要工具时也再拉                                                 | `computer-helper-link.test.ts` "is refused by a helper that will not have its token"、"says error, not ok, when the helper that went away cannot be started again"；`computer-use.test.ts` "says helper_error while it will not start…"                                                                   |
| `ok`                          | helper 空闲自己退出或崩溃                                                                                                                                 | `ok`（不变）                           | 连接断了；下一次请求 `ensure()` 重新拉起、重新握手，握手前没有工具                                                           | `computer-helper-link.test.ts` "starts the helper again after it went away on its own"                                                                                                                                                                                                                    |
| 任意                          | 主机停机（`stop()`）                                                                                                                                      | （没有）                               | `shutdown`、3 秒、`SIGTERM`、3 秒、`SIGKILL`，按 pid；之后不再拉。还在拉起中的先等它起来（上限是它自己的 `connectMs`），再停 | `computer-helper-link.test.ts` "stops a helper that answers shutdown cleanly…"、"signals a helper that will not shut down…"、"stops a helper whose start was still under way…"                                                                                                                            |
| `ok` / `missing` / `mismatch` | `wake()`                                                                                                                                                  | 不变                                   | 只对 `idle` 和 `error` 拉                                                                                                    | `computer-use.test.ts` "is of a helper that is missing or of another protocol, and never asks for one again"、"is started by requestPermission, which is refused by the code of one that is missing or of another protocol"                                                                               |

守住的规则：

- 主机不在 Mac 上不建 `ComputerUse`，`computerUse.*` 一个都不声明；在 Mac 上始终声明 `status`，helper 在（`idle`）就连其余六个一起声明，不等握手，不在只声明 `status`（`computer-session.test.ts` "declares nothing off a Mac…"、"on a Mac without the helper…"、"with the helper: seven operations at once…"）。
- 总开关关着时不为会话拉 helper，哪怕主机启动时开关就是开着的也不随主机启动拉（`computer-use.test.ts` "waits idle from the host's start…"；`computer-session.test.ts` "does not start the helper with the host, nor for a session, while the switch is off"、"starts the helper for the first session that may use its tools…"）。
- 暂停和恢复不为了一句话去拉 helper：主机自己的暂停照旧落盘，helper 重新握手后主机把 `pause` 再发一遍；暂停记在设置里，主机重启后还是暂停（`computer-use.test.ts` "is not started to be told of a pause…"、"keeps the pause across a host restart…"）。

### 18.2 审批提问（`ApprovalRecord`）

一条提问记在 [`Approvals`](../apps/host/src/computer/approvals.ts) 的 `approvals.json` 里，`status` 是 `pending`、`answered`、`canceled` 三种，另有一个只给「允许这一轮」的 `grant`（`{ turn }`，没有就是 `null`）。它同时是收件箱 `list` 里的一条 `InteractionView`（§5 表里「pending 问题」那一行走的是同一张卡）。卡片的 `options` 是契约的三个码（`allow_once`、`allow_always`、`refuse`），回答的 `selections` 里也是码（"is asked as a card with what the person needs to know…"）。

| 从                        | 事件                                                         | 到                                     | 门                                                                                               | 证明（`computer-approvals.test.ts`）                                                                                                              |
| ------------------------- | ------------------------------------------------------------ | -------------------------------------- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| （没有）                  | 要操作一个没允许的 App，审批方式是 `ask`                     | `pending`，`grant: null`，卡带自己的码 | 同一会话对同一 App 已有一张在等：回同一张，不另开、不换码                                        | "is asked once while it waits: a second call is answered with the same card"                                                                      |
| `pending`                 | 「不允许」，或用户自己写的一句话                             | `answered`，`grant` 仍 `null`          | 不要码                                                                                           | "is a refusal with no code, and the user's own words are one too"                                                                                 |
| `pending`                 | 「一直允许」（`allow_always`）                               | `answered`；App 进允许名单             | 带卡片上的码；没带是 `proof_required`、不对是 `proof_wrong`，`inbox.answer` 直接拒绝，什么都不动 | "is not settled by an answer without the code…"、"puts the app on the allow list…"、"is answered through the task, with the proof checked first…" |
| `pending`                 | 「允许这一轮」（`allow_once`）                               | `answered`，`grant: { turn: null }`    | 同上                                                                                             | "is carried into the chat in the user's name when allowed for a turn"                                                                             |
| `pending`                 | 问的那一轮被停或失败；聊天归档；任务自己的规则收走了它那一行 | `canceled`，`grant` 清掉               | 这之后再回答什么都不改（`answered: false`）                                                      | "ends when the turn that asked was stopped…"、"ends when the chat is archived"；任务的 "ends with the run that asked…"                            |
| `answered`（`turn` 未绑） | 被允许的 App 在某一轮里第一次被调用                          | 放行；`turn` 绑到这一轮                | 拿不到正在跑的那一轮的 id 就不放行                                                               | "is granted for the turn that first uses it, and for no turn after"                                                                               |
| `answered`（`turn` 已绑） | 同一轮再调                                                   | 放行                                   | `turn` 相同                                                                                      | （同上）                                                                                                                                          |
| `answered`（`turn` 已绑） | 另一轮调                                                     | 再问；`grant` 清掉                     | `turn` 不同                                                                                      | （同上）                                                                                                                                          |
| 任意                      | `revokeApp(bundleId)`                                        | 这个 App 的 `grant` 清掉               | 名单里它的每一项也删                                                                             | `computer-use.test.ts` "…takes them off whole"                                                                                                    |
| `answered` / `canceled`   | 一个月没有更新                                               | 下一次写文件时丢掉                     | `pending` 的和带 `grant` 的留着                                                                  | "keeps only what is waiting, what holds a grant, and what is a month old"                                                                         |

守住的规则：

- 授权只活一轮：绑到第一个用它的那一轮，之后的轮次再问。任务的授权是任务的，不管回答唤醒的是哪个会话（"…its grant is the task's, whatever session the answer wakes"）。
- 聊天的回答以用户的名义发进聊天、@ 那位智能体，起一轮新的；任务的回答先在这里结算，再告诉任务，唤醒的那一轮第一次调用就找得到授权（"is settled before the task is told…"）。
- 文件读不出来或不是这个主机写的，挪到 `.unreadable`，没有一张卡片在等（"reads a file of another shape as unknown…"）。

### 18.3 动作意向（intents.json）

[`Intents`](../apps/host/src/computer/intents.ts) 按（会话、工具、校验后的参数摘要）记每一个发出去的动作，键是 `intentKey`，窗口 `INTENT_REPLAY_WINDOW_MS` 是 60 秒。

| 事件                             | 条件                                                                  | 结果                                                                                                    | 证明（`computer-intents.test.ts`）                                                                                                                                                                                                                                                                                                                |
| -------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `begin(key)`                     | 这个键没有未完成的记录，或已过 60 秒                                  | 新 `actionId`；先写盘再发，`replayed: false`                                                            | "gives a new action a new id, and writes it down before it goes"                                                                                                                                                                                                                                                                                  |
| `begin(key)`                     | 同一个键的上一个没完成，60 秒内                                       | 重放：带上一个 `actionId`，`replayed: true`；helper 的动作日志决定回上一次的结果还是 `duplicate_action` | "sends a replay with the same id…"                                                                                                                                                                                                                                                                                                                |
| `begin(key)`                     | 同一个键的上一个已完成                                                | 新动作：同一个按钮按两次、第一次听到了回音，是两次                                                      | "makes the same button pressed twice, the first time heard back, two actions"                                                                                                                                                                                                                                                                     |
| helper 答了（做成或拒绝）        | `HelperFailureError` 或正常结果                                       | `complete`：记录标完成；下一次同样的调用是新动作                                                        | `computer-use.test.ts` "presses the same button twice, the first time heard back, as two actions"                                                                                                                                                                                                                                                 |
| helper 没答复，或答复发读不出来  | `helper_gone`、`helper_timeout`、`helper_stopped`、`helper_bad_reply` | 不标完成，留给下一次重放；主机不自动重发                                                                | `computer-use.test.ts` "sends a replay with the same id: the action was begun and the host restarted before it was heard"、"keeps the intent open when the helper answered something the host cannot read, so a replay is the same action"；`computer-helper-link.test.ts` "fails a request the helper never answers, and does not send it again" |
| 文件读不出来，或不是这个主机写的 | 任何                                                                  | 清空、挪到 `.unreadable`、一分钟内拒所有动作（`intents_unknown`）                                       | "refuses every action for a minute when the record cannot be read…"                                                                                                                                                                                                                                                                               |
| 写不进去                         | 新动作                                                                | 这个动作不发（`intents_unwritable`）                                                                    | "does not send an action it could not record"                                                                                                                                                                                                                                                                                                     |
| 过了窗口，或已完成               | 下一次写盘                                                            | 忘掉，文件不长大                                                                                        | "forgets what can no longer be replayed, so the file stays small"                                                                                                                                                                                                                                                                                 |
