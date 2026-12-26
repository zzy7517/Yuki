# TLA-ts 验证工具

[TLA-ts 验证清单](../../docs/tla-ts-findings.md)（任务 #354，2026-12-24）列着用 TLA-ts 对仓库自己的 TypeScript 做形式化验证之后确认的违规。这里是那一轮留下的、可以重跑的检查：修之前用它们复现，修完用它们确认。

和旁边的 [`tools/tla/`](../tla/) 是两套工具。那边是照代码手写的 TLA+ 规格，由 JVM 上的 TLC 穷举；这边不另写规格，把 TypeScript 源码直接交给 TLA-ts（npm 包 `tla`），由它转译成 TLA+ 之后穷举。

## 怎么跑

> `26b2403e` 复核时，`models` 在准备副本时因 `utf8Bytes` 移到 `native-child-steps.ts` 而停止。两个原生子智能体模型和 V2 重放还引用了已删除的 `allPersisted()`。下表保留初查基线，当前结果和临时适配见[验证清单第 9 节](../../docs/tla-ts-findings.md#9-复现与工具限制)。

```bash
pnpm tla:ts list                          # 每个名字、查的是什么、基线上的结果
pnpm tla:ts models --all                  # 全部模型，一个接一个
pnpm tla:ts models v1-pipe-filter-events  # 一个模型
pnpm tla:ts replay --all                  # 全部重放
pnpm tla:ts replay v4-stuck-agent-control # 一个重放
pnpm tla:ts models v1-pipe-filter-events v1-pipe-filter-reply --expect-clean
```

- 第一次运行时自己取工具链。检查器由三个 npm 包组成，`run.mjs` 里钉了版本、地址、字节数和 sha512，校验通过才解包到 `.tools/tla-ts/`（已被 `.gitignore` 的 `.tools/` 覆盖），之后复用。
- 需要 Node 24 或更新的版本：检查器读 `Intl.DurationFormat`，Node 22 上会崩。`node` 太旧时，`run.mjs` 改用 pnpm 按 `devEngines` 下载的那一份，或者 `YUKI_TLA_TS_NODE` 指定的那一份。
- 检查一个接一个跑，同一时刻只有一个。`--max-seconds <n>`（默认 900）是一个检查的上限；到上限被停下的不算通过。
- 退出码：0 是选中的检查都跑完了（带 `--expect-clean` 时，还要求没有违规留下）；1 是有检查没跑完，或者（带 `--expect-clean` 时）还有违规；2 是什么都没跑。
- 不带 `--expect-clean` 时，违规被报告，但不算失败：`v<N>-` 开头的检查在 V<N> 修好之前本来就该失败。

## 模型

`models/*.tla.ts` 直接 import 真实模块，让检查器在有界的状态空间里找一个让不变量失败的状态。名字以 `v<N>-` 开头的，是为了复现清单里的 V<N>。「基线」是清单的基线 `af2ea95b` 上的结果，也记在 `run.mjs` 的 `MODELS` 表里。

| 模型                             | 查的是                                                                                       | 清单 | 基线                                                   |
| -------------------------------- | -------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------ |
| `ring`                           | `RingBuffer`（`packages/browser-engine/src/ring-buffer.ts`）                                 |      | 通过，43 个状态                                        |
| `pipe-connection`                | 一条连接接真实的 `createWire`（`apps/host/src/pipe`）：`connection.ts` 文件头的规则          |      | 通过，1200 个状态                                      |
| `pipe-wire-pacing`               | `createWire`：帧预算和它的定时器                                                             |      | 通过，95 个状态                                        |
| `pipe-wire-state`                | `createWire`：状态的快照和补丁                                                               |      | 通过，129 个状态                                       |
| `pipe-wire-drop`                 | `createWire`：socket 断开                                                                    |      | 通过，150 个状态                                       |
| `pipe-wire-taken`                | `createWire`：target 的状态被拿走再放回                                                      |      | 通过，156 个状态                                       |
| `pipe-wire-direct`               | `createWire`：`eventTo`，发给一个 socket 的事件                                              |      | 通过，1135 个状态                                      |
| `v1-pipe-filter-events`          | 订阅的 `filter` 不是字符串：之后的事件                                                       | V1   | 违反 `eventsKeepFlowing`，17 个状态                    |
| `v1-pipe-filter-reply`           | 订阅的 `filter` 不是字符串：这一帧换来什么                                                   | V1   | 违反 `oddFrameIsAnErrorFrame`，3 个状态                |
| `steer-gate`                     | `Running`，一轮的 steer 闸门（`apps/host/src/conversations/execution.ts`）                   |      | 通过，947 个状态                                       |
| `cdp`                            | `CdpConnection` 和 `CdpSession`（`packages/browser-engine/src`）                             |      | 通过，6862 个状态                                      |
| `screencast`                     | `ScreencastController`（`packages/browser-engine/src/screencast.ts`）。settle 那一步没有进去 |      | 通过，18,607 个状态                                    |
| `plugins`                        | `HostPluginManager`（`apps/host/src/plugins/manager.ts`），至多 4 次调用                     |      | 通过，4688 个状态                                      |
| `v2-native-children-budget`      | `NativeChildren`：序列化之后的步骤负载不超预算                                               | V2   | 违反 `payloadWithinBudget`，44 个状态                  |
| `native-children-rules`          | `NativeChildren`：预算之外的规则（丢掉的文本有声明）                                         |      | 通过，899 个状态                                       |
| `v3-stick-to-bottom-first-event` | 聊天时间线启动或 `reset()` 之后的第一个 scroll 事件                                          | V3   | 违反 `growthBeforeTheFirstScrollEventSticks`，7 个状态 |
| `stick-to-bottom-geometry`       | 聊天时间线的贴底状态机：长高、缩短、滚动                                                     |      | 通过，12,620 个状态                                    |
| `stick-to-bottom-callbacks`      | 聊天时间线的贴底状态机：页面对它做的每一件事                                                 |      | 通过，8568 个状态                                      |

每个模型的头部注释写着它查的是哪几条规则、哪些地方是模型替身而不是被查的代码。一条规则只有写成了不变量才会被检查：通过只说明列出的那些不变量，在列出的范围内成立。

## 重放

`replay/` 下的脚本在普通 Node 里（经 tsx）把真实代码按一个固定的顺序驱动一遍，把每一步的状态打印出来。它们用于检查器加载不了的模块——依赖里有 Node 内置模块或第三方包的。重放说明代码对那个顺序没有防护，不说明生产里多常发生。

| 重放                        | 清单 | 脚本                                        | 复现的标志（输出里出现这一行）                             |
| --------------------------- | ---- | ------------------------------------------- | ---------------------------------------------------------- |
| `v1-pipe-filter`            | V1   | `v1-pipe-filter.mts`                        | `emit threw: TypeError`                                    |
| `v2-native-children-budget` | V2   | `v2-native-children-budget.mts`             | `OVER BUDGET by`                                           |
| `v4-stuck-agent-control`    | V4   | `host-browser/v4-stuck-agent-control.mts`   | 接管被拒之后 `list()` 里还是 `control=agent`               |
| `v5-tab-cap-race`           | V5   | `host-browser/v5-tab-cap-race.mts`          | 两个都登记之后 `list() -> 2 tab(s)`                        |
| `v6-duplicate-tab-id`       | V6   | `host-browser/v6-duplicate-tab-id.mts`      | 被拒绝之后节点上还有两个页签                               |
| `v7-context-release`        | V7   | `browser-engine/v7-context-release.mts`     | `disposeBrowserContext = ["ctx_1"]`，而 `sibling A` 还活着 |
| `v8-navigate-dead-tab`      | V8   | `browser-engine/v8-navigate-dead-tab.mts`   | `after tab.dispose(): navigate() resolved`                 |
| `v9-stale-sweep`            | V9   | `browser-engine/v9-stale-sweep.mts`         | B 已经有观看者，回收仍然返回 `["A","B"]`                   |
| `v10-untracked-live-tab`    | V10  | `browser-engine/v10-untracked-live-tab.mts` | `hasLiveTabs() = false`，而引擎上还有一个活页签            |
| `v11-grandchild-popup`      | V11  | `browser-engine/v11-grandchild-popup.mts`   | 没有一条命令提到 `grandchild_1`，也没有 `closeTarget`      |
| `v12-early-waiter`          | V12  | `browser-engine/v12-early-waiter.mts`       | 旧的 load 事件之后 `navigate() resolved after 0ms`         |
| `v13-stale-select-popup`    | V13  | `browser-engine/v13-stale-select-popup.mts` | 导航之后 `popups emitted after navigation # 1 = 1`         |
| `v14-ssh-rename`            | V14  | `host-browser/v14-ssh-rename.mts`           | 改名之后 `host table: []`，节点上还有两个页签              |
| `v15-label-shadow`          | V15  | `host-browser/v15-label-shadow.mts`         | SSH 节点离线时，页签 `resolved` 在 `desktop-1` 上          |
| `v16-state-revision-key`    | V16  | `host-browser/v16-state-revision-key.mts`   | 同一毫秒的第二次只发了事件，订阅者手里还是 `Title 1`       |
| `v17-idle-sweep`            | V17  | `host-browser/v17-idle-sweep.mts`           | 参考：V17 是读代码发现的，这个脚本只演示那个方法做什么     |

`host-browser/_fakes.mts` 和 `browser-engine/helpers.mts` 是这些脚本共用的替身：内存里的 SSH 节点和桌面客户端、假的 CDP 服务、注入了时钟和调度的 `createWire`。没有 socket、数据库、文件和计时器。

「复现的标志」是 `run.mjs` 的 `REPLAYS` 表里的一条正则，对着脚本在最关键那一步的输出写的。修好之后它报 `no longer reproduces`。脚本的输出格式变了也会这样，所以看到它时读一遍上面的输出：是修好了，还是该跟着改这条正则。

## 给检查器用的副本

有三个模块在原地加载不了，`run.mjs` 在每次跑模型之前，从当前的源码重建它们的副本到 `.scratch/`（不进仓库，不要手改）。副本和原件差在哪里，全部写在 `run.mjs` 的 `COPIES` 表里：

- `apps/client/src/pages/chat/stick-to-bottom.ts`：逐字节复制。它的 `tsconfig.json` 继承了一个生成的文件，新检出的工作树里没有，检查器读不下去。
- `apps/host/src/sessions/native-children.ts`：把 `Buffer.byteLength(…)` 换成一个行为相同的本地函数（检查器的运行环境里没有 `Buffer`），另外改了两条相对 import 的路径。`redact.ts` 和 `text.ts` 原样复制。
- `apps/host/src/plugins/manager.ts`：只把指向 `wire.ts` 的那一条 import 改到 [`mirror/plugins-wire.ts`](mirror/plugins-wire.ts)。那里是 `Args` 和 `Refusal` 两个类，逐字抄自 `packages/host-core/src/wire.ts`；原件还 import 了 `node:crypto`，检查器加载不了。

原件改了之后，`run.mjs` 会在这两种情况下停下来，说清楚是哪一条：

- `COPIES` 里的某段文字在原件里找不到了。照着现在的代码更新那一条。
- `mirror/plugins-wire.ts` 里标出的块和 `packages/host-core/src/wire.ts` 对不上了。把现在的 `Args`、`Refusal` 和 `ArgKey` 抄过去，标记留着。

## 变异检查

验证的时候做过四次，用来确认不变量抓得住问题：把被查的那一处保护删掉，对应的不变量立刻失败。这一步没有写成脚本，要重做的话，临时改 `.scratch/` 里的副本再跑一次：

| 模型              | 删掉的保护                                                              | 失败的不变量                      |
| ----------------- | ----------------------------------------------------------------------- | --------------------------------- |
| `pipe-connection` | `connection.ts` 里每条连接的尾链（`tail.then(run, run)`），改成直接调用 | `oneOrderedCallAtATime`           |
| `steer-gate`      | `Running.steer` 里对 `waitStarted()` 的等待，改成直接发送               | `nothingBeforeTheTurnIsAccepted`  |
| `cdp`             | 命令应答时的 `clearTimeout`                                             | `timersMirrorThePending`          |
| `plugins`         | `#runDisposers` 的倒序循环，改成正序                                    | `disposersRunInReverseOrderFirst` |

`.scratch/` 每次运行都会重建，所以改完不用恢复。

## 没有覆盖的

- screencast 的 settle 那一步。检查器在那个回调里报它自己的 `TypeError`，普通 Node 里同一路径正常，没有查清是工具的问题还是代码的问题。
- 每个模型的边界。帧数、事件数、调用次数都限制在 3 到 6 次；数字参数只能是检查器给出的那些值。边界之外的状态没有人看过。
- 检查器加载不了的模块，只有重放列出的那些顺序被驱动过，其余的交错没有穷举。
- `d408a94c`（#314 合入）之后改动的非测试 `.ts` 文件有 150 个，检查器能加载的只有 49 个。

## 加一条检查

- 模型：在 `models/` 里加一个 `*.tla.ts`，在 `run.mjs` 的 `MODELS` 表里给它一行（查的是什么、基线上的结果、清单编号）。为了复现某条违规的，名字以 `v<N>-` 开头。先把要查的规则写成不变量，再跑；跑通之后做一次变异检查。
- 重放：在 `replay/` 里加一个脚本，在 `REPLAYS` 表里给它一行（清单编号，和一条对着最关键那步输出写的正则）。只演示、不复现的，正则写 `null`。

`run.mjs` 启动时核对这些表：有文件没有行、有行没有文件，都会停下来。
