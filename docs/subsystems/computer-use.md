# 电脑操作

让智能体操作运行主机的那台 Mac 上的 App。Worker 会话和普通聊天拿到内置 MCP 服务器 `yuki-computer` 的八个工具，Leader 拿不到。helper 与主机之间的协议写在 [helper 的说明](../../native/computer-use/README.md)，打包和签名在 [Mac 应用和主机一起更新](../mac-updates.md#电脑操作助手)，界面在 [DESIGN.md §17](../DESIGN.md#17-决定记录)，约束在 [ADR-0014](../adr/0014-computer-use.md)。

## 职责与边界

两个部分。

- **helper**：独立的 app 包 `Yuki Computer Use.app`，bundle id `dev.yuki.computer-use`，源码在 `native/computer-use`（Swift）。它只管「看」和「动」：读一个窗口的控件和截图，按控件自己的动作动手。不调模型，不做审批，不存设置。
- **主机这一侧**：`apps/host/src/computer/` 和 [`mcp/computer.ts`](../../apps/host/src/mcp/computer.ts)，把 helper 包成 `yuki-computer`。闸门、审批、设置、确认码、动作意向都在这里。

helper 做成独立的 app 包，是因为 macOS 的辅助功能和屏幕录制两项权限记在「负责进程」头上。经 LaunchServices（系统的 `open` 命令）启动的 app 包是自己的负责进程，权限只记在它名下；主机拉起的运行时和它们的 shell 拿不到这两项权限。

硬规矩两边各有一份：禁区名单、锁屏、暂停、密码框、同一个 App 的租约、动作日志。helper 里那份（核心的 `BlockedTargets`、`ActionJournal`、`ClientState`）主机改不了；主机那份（[`blocked.ts`](../../apps/host/src/computer/blocked.ts)）让被禁的目标在问人之前就被拒。

不在这一页：每个方法的参数和样本行（[helper 的说明](../../native/computer-use/README.md)）；权限丢失和每月的重新确认（[Mac 应用和主机一起更新](../mac-updates.md#电脑操作助手)）；文案、信息层级和组件（[DESIGN.md §17](../DESIGN.md#17-决定记录)）；收件箱里其余种类的提问（[任务](tasks.md)）。

## 事实来源

- [ComputerUse](../../apps/host/src/computer/index.ts) 存总开关、审批方式、允许名单、暂停和确认码，`gate()` 是第一道闸；[ComputerSession](../../apps/host/src/computer/session.ts) 的 `run` 是一次调用从闸门到 helper 的顺序。
- [computerMcpTools](../../apps/host/src/mcp/computer.ts) 是八个工具的脸：名字、给模型的话、参数校验、回给模型的形状。`serveComputerMcpTools` 给一个会话起服务器。
- [Approvals](../../apps/host/src/computer/approvals.ts) 管问人的那张卡片、三种回答和「允许这一轮」的授权；[Intents](../../apps/host/src/computer/intents.ts) 记发出去的动作。
- [HelperLink](../../apps/host/src/computer/helper-link.ts) 找、拉起、通话和按 pid 停 helper，`HelperStanding` 是主机对 helper 的五种了解（`idle`、`ok`、`missing`、`mismatch`、`error`）；[protocol.ts](../../apps/host/src/computer/protocol.ts) 是协议在 TypeScript 这一头的读和写。
- [serveComputerTools](../../apps/host/src/tasks/computer-tools.ts) 决定一个会话拿不拿得到，拿得到时先等一次 helper 的握手（`ComputerUse.connect()`）。
- [registerComputerUseOps](../../apps/host/src/computer-ops.ts) 登记 `computerUse.*` 和状态目标；[registerInboxOps](../../apps/host/src/tasks/inbox-wire.ts) 让审批的回答从 `inbox.answer` 进来。
- 契约：[computer-use.ts](../../packages/client-contracts/src/computer-use.ts) 是状态、操作和卡片上问题的形状；[`InteractionView.computerUse` 和 `InboxResponse.proof`](../../packages/client-contracts/src/inbox.ts) 把它挂进收件箱已有的提问上。
- [`filterLeaderMcpServers` 和 `leaderOptions`](../../packages/runtimes/src/leader.ts)：Leader 只许 `yuki`，Claude 当 Leader 时的拒绝名单里有 `mcp__yuki-computer`。
- 客户端：[设置页](../../apps/client/src/pages/settings/computer-use.tsx)、[审批卡片](../../apps/client/src/pages/chat/computer-use-question.tsx)、[`canLoosenComputerUse`](../../apps/client/src/services/computer-use.ts)、[文案](../../apps/client/src/i18n/messages/computer-use.ts)、[`ProofCode`](../../apps/client/src/ui/proof-code.tsx)。
- 打包：[mac-computer-use.mjs](../../scripts/mac-computer-use.mjs) 编 helper、核对包、冒烟；[mac-desktop-host.mjs](../../scripts/mac-desktop-host.mjs) 的 `embedComputerUseHelper` 把它装进应用包。

## 主要运行路径

### 谁拿得到

`yuki-computer` 只给 Worker 会话和普通聊天，也就是这台 Mac 上不在当 Leader 的会话。[SessionToolServers](../../apps/host/src/sessions/tool-servers.ts) 只为不是 Leader、不是 Bug Review 的会话去要它（和 `yuki-browser` 一样），随会话关闭。下面这些拿不到：

- Leader。[filterLeaderMcpServers](../../packages/runtimes/src/leader.ts) 只放 `yuki`；[serveComputerTools](../../apps/host/src/tasks/computer-tools.ts) 不为 Leader 起这个服务器，包括全局 Leader 所在的那条聊天；Claude 当 Leader 时的拒绝名单里有 `mcp__yuki-computer`。
- 附属 Bug Review。
- 会话策略 `mcpTools: "none"` 的聊天。
- 会话的智能体在另一台机器上的。helper 在主机这台 Mac 上，别处没有。
- 主机不在 Mac 上：`ComputerUse` 根本不建，什么都不声明。

服务器是开会话时起的，会话的身份后来可能变，所以每个工具在调用时再查一遍本轮身份：是 Leader 回 `computer_policy_denied`，不在本机回 `not_local_session`，没有可操作的聊天回 `no_workspace`。原生子智能体拿到的工具和父会话相同，这一期不单独限制（和浏览器引擎一样，是接受的现状）。

### 八个工具

| 工具                                | 做什么                                            |
| ----------------------------------- | ------------------------------------------------- |
| `computer_apps`                     | 列正在运行的常规 App 和它们的窗口。只读           |
| `computer_state`                    | 读一个窗口的控件（每个带编号 `[eN]`）和一张截图   |
| `computer_launch`                   | 在后台启动一个已安装的 App，不把它提到前面        |
| `computer_click`、`computer_scroll` | 按控件自己的动作按一下、翻页                      |
| `computer_type`、`computer_set`     | 把值写进文本框、直接设控件的值                    |
| `computer_key`                      | 在 App 的菜单栏里找同快捷键的菜单项，直接按那一项 |

这一期只有第 1 层：控件自己的动作，没有合成鼠标键盘。模型要先 `computer_state` 再动手，动作类工具用最近一次状态里的编号。取状态不启动任何 App，也不恢复最小化的窗口（回 `window_minimized`）。每个动作带回动作后的窗口和截图，除非不要截图。

动作的答复里 `status` 是 `done`、`not_delivered`、`unknown` 三种之一，被拒是 `refused`。helper 的拒绝原样转给模型，带它自己的错误码和一句建议；没送达的、说不清的，不说成做成了。两个「读」也走闸门：`computer_apps` 和 `computer_state` 要过总开关和暂停，`computer_state` 还要先过审批。

### 一次调用

[ComputerSession.run](../../apps/host/src/computer/session.ts) 按这个顺序走，每一环是一次拒绝，拒了就不到下一环：

1. **第一道闸**（`ComputerUse.gate()`）：总开关开着，没有暂停，主机在 Mac 上。
2. **认目标**：helper 的 `resolve` 说这个目标是谁（进程号、bundle id、签名者、窗口）。拿 bundle id 启动一个没在运行的 App 时读不到签名者，只按 bundle id 认。
3. **禁区**：主机按自己的名单查 bundle id，在名单上或没有 bundle id 的回 `forbidden_target`，不问人。
4. **审批**：审批方式是 `auto`、App 在允许名单上、或本轮有「允许这一轮」的授权，就放行。不然调用立刻以 `awaiting_approval` 回给模型，问人一张卡片，什么都不发给 helper。
5. **记意向**：动作类调用先在 `intents.json` 里写下它的 `actionId`，写不进就不发。
6. **发给 helper**，再读一次状态带回。

任何一环拿不准就拒绝：允许名单读不出来当作空，意向记录读不出来一分钟内不发任何动作，helper 的答复不是协议的形状当作没答复。没有「读不到所以放行」。

`clientId` 由主机按会话生成（`session:<会话 id>` 或 `task:<任务 id>:<会话 id>`），helper 按它分开存每个调用方的控件编号和 diff 基线。没有工具从模型那里收 `clientId`，带着来的调用回 `bad_request`。

### 审批

默认「先问」（`computerUse.approval` 为 `ask`）。智能体第一次操作某个 App 之前，工具调用立刻返回 `awaiting_approval`，模型被告知「告诉用户，结束这一轮」。审批不挡住工具调用：本地桥对每次工具调用有 60 秒的硬超时（[`DEFAULT_BRIDGE_FETCH_TIMEOUT_MS`](../../packages/mcp-bridge/src/jsonrpc-bridge.ts)），等人看到卡片再回来早就超了，所以卡片做成和任务提问同形的一条互动，等人的回答起下一轮。

卡片是一条带 `computerUse` 的 [`InteractionView`](../../packages/client-contracts/src/inbox.ts)（App 的名字、bundle id、签名者、想做的第一个工具、这张卡自己的确认码），客户端复用提问的卡片。任务的会话里它是这个任务自己的一个问题（一次只等一个，任务阻塞到回答为止）；聊天的会话里它只记在主机的 `approvals.json`。收件箱的 `approvals` 节照旧是空的，这些卡片在 `list` 里。

三个回答，回答走 `inbox.answer`。卡片上的三个选项是契约里的三个码（[`COMPUTER_USE_DECISIONS`](../../packages/client-contracts/src/computer-use.ts)：`allow_once`、`allow_always`、`refuse`，按这个顺序），客户端用自己的话画，发回来的是码；哪个是哪个不靠主机或客户端的措辞。给任务的提问（`tasks.questions.ask`）和收件箱里别的地方照旧拿到 `options`，值是这三个码。

- **允许这一轮**（`allow_once`）：一份只活一轮的授权，绑到第一个用它的那一轮；之后每一轮再问。要确认码。
- **一直允许**（`allow_always`）：按 bundle id 加签名者记进允许名单（设置 `computerUse.apps`）。要确认码。
- **不允许**（`refuse`）：不要确认码。用户自己写的一句话也是不允许，话会带给模型。

回答怎么回到模型那里：聊天的，主机以用户的名义把一句说明发进聊天，@ 那位智能体，起一轮新的；任务的，答案和说明进任务的时间线，问的那一轮还在跑就插进去，停了就唤醒一轮。

对没在运行的 App 用 `computer_launch` 时签名者还读不到，「一直允许」记下的那一项只管启动，不带签名者。App 起来后第一次在它里面操作，还会按签名者再问一次，把签名者补进名单（没签名或 ad-hoc 签名的 App 不问）。撤回（`revokeApp`）删掉这个 bundle id 的每一项，连同它「允许这一轮」的授权。

问出去的卡片什么时候自己结束：问的那一轮被停或失败，聊天被归档，或者任务自己的规则收走了它那一行。之后再来回答什么都不改（`answered: false`）。两个「允许」没带确认码或码不对时，`inbox.answer` 直接拒绝，`problem` 的码是 `proof_required` 或 `proof_wrong`（契约的 `COMPUTER_USE_PROOF_PROBLEMS`），什么都不改，卡片照旧等着；`answered: false` 只用于问题已经结束或已经答过。同一会话对同一个 App 已经有一张在等，再调用回的是同一张，不另开一张，也不另换一个码。

### 放开的操作要人证明

放开的几步要人打四位确认码：打开总开关、改成「不问」、恢复、审批卡片上的两个「允许」。收紧的不要：关掉、改回「先问」、暂停、撤回、不允许。

码是画在 Yuki 窗口上的文字，模型的任何工具都拿不到它。设置页的码在主机这一趟运行里不变，`computerUse.status` 的回答和状态推送给的是同一个，谁刷新都不会让别人手里的码作废；每张审批卡片有自己的码，不拿设置页的。码不对或没带，放开的操作被拒（`proof_required`、`proof_wrong`，契约的 `COMPUTER_USE_PROOF_PROBLEMS`），什么都不改：设置页上的几个操作是这样，审批卡片上两个「允许」的回答也是这样。客户端也先按自己看到的码核一遍，不对的不发给主机。

这道闸的界限要写明：它防的是模型的失误和只会调工具的注入，不是蓄意的本机进程。有 shell 的智能体能自己调主机的回环接口，也能直接改数据库。所以手机布局和网页构建的客户端只能看和拒绝，不能批准：网页可能就开在同一台 Mac 上被截屏（[`canLoosenComputerUse`](../../apps/client/src/services/computer-use.ts)）。

### 不重复动手

桥的去重键里带着随 MCP 进程变的计数，它的回执也在工具返回之后才写，两样都到不了工具的 handler。所以主机自己记动作意向：`intents.json` 里每个动作按（会话、工具、校验后的参数摘要）记一行，60 秒内同一个键的上一个没完成，就带上同一个 `actionId` 重放。helper 有动作日志（`actions.jsonl`，动手前先写一行开始，做完写一行结束）：同一个 `actionId` 再来，上一次有结果就回上一次的结果，没有结果回 `duplicate_action`，不重复执行。

helper 没答复时（`helper_gone`、`helper_timeout`、`helper_stopped`）意向不标完成；helper 答了（做成或拒绝）就标完成，下一次同样的调用是新的动作。已发出却无法确认的不自动重发，是[复盘 026](../../postmortem/026-steer-delivery-restart.md)的规矩：发出去了没有回音就是未知，不再发一次。转移的表在[状态机 §18.3](../state-machines.md#183-动作意向intentsjson)。

### helper 的启动和停止

- **在哪**：发布版在 `Yuki.app/Contents/Resources/computer-use/Yuki Computer Use.app`，从这个文件自己的目录数上去四层（[postmortem/003](../../postmortem/003-packaged-mac-host-missing-remote-dist.md)）。开发时用 `YUKI_COMPUTER_USE_HELPER` 指一个 app 包或可执行文件，见[开发](../development.md#电脑操作的-helper)。都没有是 `missing`。
- **什么时候起**：主机启动时不拉，只找它在不在（同步，不起进程）：在、还没拉过是 `idle`，不在是 `missing`。第一次用到才拉：总开关开着时，会给会话起 `yuki-computer` 的路径（[serveComputerTools](../../apps/host/src/tasks/computer-tools.ts)，开会话和重新接管都经 `SessionToolServers.acquire`）先等一次握手（`ComputerUse.connect()`，上限 `connectMs`），会话才拿得到工具；总开关关着时不为会话拉。`computerUse.requestPermission` 会拉。`computerUse.status` 在 helper 是 `idle` 或 `error` 时在后台拉或重试（人打开设置页就是用到它了：拉起来才知道两项权限的状态，「去允许」的按钮才出得来）；`ok`、`missing`、`mismatch` 时不拉。`pause` 和 `resume` 在 helper 没连着时不为了说一句话去拉它（`HelperLink.tell`，不拉）：主机自己的暂停照旧落盘，下一次握手后 `onHandshake` 把暂停再发一遍。之后空闲十分钟 helper 自己退出，状态还是 `ok`，下一次请求再拉；再拉失败变 `error`。
- **怎么起**：app 包用 `/usr/bin/open -g -n -a <包> --args …`，这是让权限记在它名下的那一步；可执行文件直接拉起（开发构建、测试的替身）。令牌不经命令行：主机先写进 `--token-file`（0600），helper 读令牌、监听 socket（0600）。
- **通话**：一行一个 JSON，主机一条连接上同一时刻只发一个请求，每个请求 30 秒，`state` 45 秒。helper 的连接断了，出去的请求算失败，不在这一层重发；只有「读」会在新 helper 上再问一次，动作永远不在这里发两次。
- **怎么停**：主机停它先 `shutdown`，3 秒没退就按 pid `SIGTERM`，再 3 秒没退 `SIGKILL`。pid 取自己拉起的那个，或者按 socket 路径从进程表里找。helper 只在干净退出时恢复它改过的别的 App 的无障碍开关，所以先礼后兵。停的时候还有一次拉起在半路上（设置页刚拉起它），先等它起来（上限是它自己的 `connectMs`），再按这个顺序停，不让它活到空闲自己退出。
- **退出码 75**：helper 连不上窗口服务，或截图卡死过了看门狗的限度，以 75 退出，主机当作不可用，下一次再拉。

协议版本对不上（`ready` 或 `handshake` 里的号不是主机的 `HELPER_PROTOCOL`）当 `mismatch`。不拉起它就没办法知道，所以这是拉起来之后才发现的：发现了就按原来的做法拒绝，状态变 `mismatch`，主机这一趟不再拉它，直到应用更新、主机重启；六个操作已经在 `hello.ops` 里，调到 helper 的 `requestPermission` 回 `helper_mismatch`，任何会话都不服务。同一个号以内，两边都把缺键当作 `null`，所以加可选字段不用升号。

### 暂停

暂停记在主机并落盘（设置 `computerUse.paused`）：主机重启不当成人恢复了。helper 重新握手后主机把暂停再发一遍。暂停期间每个动作都拒，helper 那边也拒。

只有人会暂停（原因只有 `user`）。停止一个会话不是暂停：停了的会话不再发调用，替它暂停会把别的会话也停掉；每个动作的按下和抬起在同一次调用里，没有按住的键，所以停止会话不需要谁去松开什么。停止会话会让它问出去的审批卡片结束。全局快捷键这一期没做。

### 能力的声明

- 主机不在 Mac 上，不声明任何 `computerUse.*`。
- 在 Mac 上始终声明 `computerUse.status`，状态目标 `computerUse` 有 `status` 和 `apps` 两个 section。这一页只画主机声明的，不看客户端自己的平台。
- 其余六个操作（`requestPermission`、`setEnabled`、`setApproval`、`revokeApp`、`pause`、`resume`）只要 helper 在就声明，不等握手：主机启动时只找它在不在，客户端连上时 `hello.ops` 就定了。helper 不在（`missing`）不声明这六个，客户端只看到说明和一条横幅。握手是后来才知道的事：拉不起来是 `error`、协议对不上是 `mismatch`，这时六个操作已经声明了，调到 helper 的被拒，页面按状态说原因。
- 给会话的工具按 helper 的握手筛：总开关关着时不为会话拉 helper，也没有工具；拉起来之后要 `ok`、握过手、helper 说自己在控制台会话里才有；`computer_state` 要 `elements`，动作要 `axActions`，`computer_launch` 要 `launch`。
- `computerUse.status` 还顺手做一件事：helper 还没拉过（`idle`）或上次起失败了（`error`），人打开设置页时在后台拉或重试。操作先回当时的状态（`idle`、权限未知），拉起来之后状态推送跟上。

## 状态转移

三台状态机的表在[状态机 §18](../state-machines.md#18-电脑操作helper-的状态审批提问和动作意向)：helper 的五种状态 `idle`、`missing`、`error`、`ok`、`mismatch` 之间怎么走，审批提问从 `pending` 到 `answered` 或 `canceled` 以及只活一轮的授权，动作意向什么时候算重放、什么时候算新动作。这一期没有 TLA+ 模型，表是照代码写的，最后一列是证明它的主机测试。

## 重要约束

**禁区。** 这些永远不是目标，helper 的 `resolve`、`state`、`launch` 和所有动作都查，主机在问人之前也查：System Settings 和它的各个面板、锁屏和登录窗口、授权对话框（TCC 提示、LocalAuthentication、SecurityAgent、系统的警告面板）、钥匙串提示和「钥匙串访问」、密码管理器、Dock、启动台（macOS 26 起的 Apps）、通知中心、控制中心、Spotlight、屏保，还有 Yuki 自己（批准卡片的「允许」、放宽规矩的设置页和确认码都画在它的窗口上）和 helper 自己。没有 bundle id 的 App 也拒。名单在两处（[blocked.ts](../../apps/host/src/computer/blocked.ts) 的 `LIST` 和 Swift 的 `BlockedTargets.bundleIds`），必须逐项一致、不分大小写地匹配；[computer-protocol.test.ts](../../apps/host/test/computer-protocol.test.ts) 的「is the helper's own list, id for id, read from the helper's source」从 Swift 源码读那一份，和主机这份逐项比，改一处另一处不改它就红。

**堵不上的一条。** 被批准的 App 如果自己能执行命令（终端、带终端的编辑器、能跑脚本的工具），智能体在里面能做的事和它自己的 shell 一样多。批准之前看清楚是哪个 App。

**危险组合键。** `computer_key` 在主机就拒掉退出、注销、锁屏、关机、强制退出这一类（`cmd+q`、`cmd+opt+esc`、`ctrl+cmd+q` 和电源、弹出这一类键，`blockedCombo`），helper 的名单相同。第 1 层的 `computer_key` 只走菜单栏：找不到同快捷键的可用菜单项就回 `suppressed`，不算错误，也不投递按键。

**租约。** 同一个 App 同时只许一个调用方操作，别的调用方回 `app_busy`，闲置 120 秒释放。只看不动的请求不拿租约，但别人正拿着时也回 `app_busy`。

**密码框不读不写**（`secure_field`），两边的说明里都写给模型。

**协议两头各写了一遍**（Swift 的 `Protocol.swift` 和主机的 `protocol.ts`）。[`Tests/Fixtures/wire-lines.json`](../../native/computer-use/Tests/Fixtures/wire-lines.json) 是用 Swift 这一头的编码器生成的真实样本行，两边的测试都读它。改了协议就两头一起改，再重新生成这个文件。

## 兼容与失败

- helper 的协议号变了是 `mismatch`：这是拉起来之后才发现的，六个操作已经声明，调到 helper 的被拒，不服务任何会话，设置页说「电脑操作助手和主机的版本对不上」。更新应用就好。
- 发布版里没有 helper（旧的应用包配新的主机）是 `missing`，只声明 `status`。
- helper 起不来是 `error`（`problem` 是 `helper_error`）：不服务任何工具，设置页有一条横幅，打开这一页会再试一次（`computerUse.status`），会话要工具时也会再拉。`missing` 和 `mismatch` 不重试。
- helper 还没拉起来是 `idle`：不是出了什么事，`problem` 是 `null`、权限未知，没有工具给会话。
- helper 的权限（辅助功能、屏幕录制）由它自己报，变了会主动通知主机。`screenRecordingExpired` 只能报出这个 helper 进程自己见过的过期，helper 重启后 macOS 每月一次的重新确认还没点时，报的是普通的「没授权」，主机和客户端别把这个字段当成可靠的信号。
- 意向记录读不出来或不是这个主机写的：挪到 `.unreadable`，一分钟内不发任何动作（`intents_unknown`）。`approvals.json` 读不出来也是挪开，在等的卡片和「允许这一轮」的授权都没有了；允许名单是另一份设置，不受影响。

## 这一期的边界

没做的，留给下一步：合成鼠标键盘（按像素点击、双击、右键、拖拽、逐键打字、投递快捷键）、防抢焦点的事件拦截器、全局快捷键、实时画面、`computer_drag` 和 `computer_select`、OCR。

有些只能在真 Mac 上验：两项权限的提示里写的是不是 helper 自己、各家 App 的控件树读不读得出来、动作后校验的表现。主机的测试用的是假的 helper，helper 的核心在 Linux 上也测，这两层都不碰真的 App；Mac 构建机上的[探针](../../scripts/mac-computer-use-probe.mjs)碰，但只碰 TextEdit 这一个。

## 现有的验证命令

- 主机：`pnpm exec vitest run apps/host/test/computer-*.test.ts`。假 helper 在 [`fixtures/fake-computer-helper.mjs`](../../apps/host/test/fixtures/fake-computer-helper.mjs)，不起真的 App。
- helper 的核心，没有 Mac 的时候：`docker run --rm -v <检出>/native/computer-use:/pkg -w /pkg swift:6.1-jammy swift test --scratch-path /scratch`。`app/` 那一层要 macOS SDK，只能在 Mac 上编。
- `app/` 那一层怎么用 SDK，在 Commit gate 里按源码文本守着（[`apps/host/test/computer-sdk-use.test.ts`](../../apps/host/test/computer-sdk-use.test.ts)）：只用逐个在 SDK 头文件里读到过的系统常量，每个常量用在哪儿都在那儿转类型，包清单写的最低系统和打包脚本编它的目标一致。这一层在 Linux 上编不了，对空壳模块做的类型检查又是照着代码写的空壳，Mac 构建机上第一次编它时这三样各红过一次。它不说明一个调用在 Mac 上对不对，那只有 Mac 能说。
- 客户端，在 `apps/client` 下：`node ../../scripts/nsh.mjs test test/computer-use-settings.test.tsx test/computer-use-ask.test.tsx test/computer-use-skins.test.tsx`。
- 打包：`node --test scripts/mac-*.test.mjs`。
- Mac 构建机上 `swift test`、编 helper、冒烟，再用 TextEdit 走一遍看和写（[探针](../../scripts/mac-computer-use-probe.mjs)：经 `open` 拉起，读窗口和截图、写文档再读回、按菜单项；构建机上没有人给这样起的助手授权，它先核对没有辅助功能权限时三个读的请求都回 `permission_missing`，再换一个直接起的助手做后面的步骤），都在 [`mac-release.yml`](../../.github/workflows/mac-release.yml) 里。探针的步骤在 Linux 上对着一个照协议回答的替身测：`scripts/mac-computer-use-probe.test.mjs`。
