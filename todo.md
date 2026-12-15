# 待办

第三期（远端机器上跑智能体、群组绑定项目、照 orca 添加项目和 SSH 主机）收尾时剩下的，按优先级排。每条写问题、位置、改法、怎么验。

原先的 1–8、10–15 条已经做完并进了 main（2026-12-01）。剩下的两条重新编了号：第 1 条是原来的第 9 条，第 2 条是原来的第 16 条。第 3 条是 2026-12-01 新记下的想法，不急着做。第 4 条是同一天向用户提问（PR #10）合并时记下的。第 6、7 条是 2026-12-11 评审 PR #46–#48 以后记下的。第 8 条是 2026-12-14 会话快照超限事故（见三、毛边里的连线）修完以后记下的后半截。

## 一、待验证

### 1. 真的 CLI 闲置之后再开口

「闲置十分钟（或主机重启）后在同一个群组里再发一句会失败」已经修了，但只在脚本化的假 CLI 上验过。修复时把假 CLI 改成先答 `initialize`、再说 `system/init`，这是照 oar 的 Claude 适配器推出来的，真的 Claude Code 是不是这个顺序，在没有编码 CLI 的机器上没法验证。

- 怎么验：真机上，远端智能体所在的群组闲置十分钟（或者重启主机），再发一句。应该正常回复。如果回复是 “Claude Code did not take the prompt (busy): busy”，就是推断错了，要回头查 oar 的适配器和 CLI 之间的这一段。

### 4. 向用户提问（`ask_user`）在真的 Claude Code 和 SSH 机器上

PR #10 把提问做出来了：任务里的智能体调 `ask_user`，这一轮结束并记作完成，任务「已阻塞」，「待处理」里有卡片；用户回答（或者点「不回答」）以后，同一个会话里起一轮新的接着做。这些只在脚本化的模型上验过。最脆弱的两条假设还没在真机上看过：Claude Code 会不会照工具返回的话结束这一轮；禁了它自带的 `AskUserQuestion` 以后，会不会改用 `ask_user`。SSH 那条线也没有端到端的用例：在远端机器上提问，主机停一阵再回来，问题还在、还能答。主机测试里只有本机重启的一条，盖着运行上 `asked` 的恢复（`test/task-runs.test.ts` 的「keeps the question across a restart」）；补 SSH 那条可以照 `test/ssh-remote.test.ts` 的搭法。

- 怎么验：真机上建一个必须二选一的任务，描述里写「拿不准就问用户」。应该看到它调 `mcp__yuki__ask_user`，「待处理」有卡片和角标，任务「已阻塞」。点一个选项，新的一轮带着这个选择接着做，时间线上有你的回答。让它列出能用的工具：没有 `AskUserQuestion`。把开发机当 SSH 机器重来一遍，提问以后把主机关掉一阵，回来时卡片还在。

### 5. 工作区清理在真机上走一遍

任务 #8（照 orca 的工作区清理）做完了：设置里「工作区」一节、三条规则和两个保护、手动删、本机和 SSH 主机上都由同一份代码判和删。主机测试里用真的 git 走了一遍（`apps/host/test/workspaces.test.ts`），SSH 那条用 `test/sshyard.ts` 的假 `ssh`（那道「任务收尾时机器没连着的 worktree 连上后删掉」的用例从这一步起走的是新代码）。真机上还没看过的是这几条：

- 怎么验：在一台有真项目的主机上跑出十几个 worktree，一个真 Claude Code 的任务跑完放在那里。打开设置里的「工作区」，应该看到每个 worktree 一行，写着机器、分支、未提交的改动、领先几个提交，以及「会被删除：任务结束」或为什么留着。点「读一下里面的情况」，行里的数字应该和 `git -C <项目> status` 对得上。开「分支已经合并」一天：一个已经合进主线的任务，隔一天（或者把系统时间往后拨）那条会写上「会被删除」，点「立刻清理」以后目录没了、分支还在（除非开了「分支已合并时连同分支一起删」）。再建一个有未提交改动的 worktree，它应该留着，行上写「还有未提交的改动」。
- SSH 那条：一台真 sshd 的机器上同样跑一遍，机器断开时那一行写「所在机器没连上」，连上后点「立刻清理」才动手。连上的那一下会经过好几步，现在只在最后一步之后看一遍；那头第一次装依赖可能要好几分钟，主机等它（有用例），真机上看一眼它等得住。
- 手动删（12-01 晚上改的，只有客户端和主机的用例）：工作区里有 `.env` 这类别处没有副本的文件时，点「删除」要再开一个开关才删；遗留目录 git 读不出来时，要点「不检查，里面的东西全部删除」；哪一样没说，主机留着，对话框不关、写明为什么。真机上看这三样的样子。
- 还有一个没验过的假设：`keepIgnoredFiles` 判「项目目录里有没有副本」时读的是项目的工作树根（`git rev-parse --show-toplevel`），项目是仓库里的一层子目录时（monorepo），行的名字里带不带子目录前缀、判得对不对，只有在真的 monorepo 上看过才知道。
- 客户端的样式规矩（`apps/client/scripts/check-design-values.ts`）现在在 Node 下跑：`pnpm lint:client`，也在 `pnpm check` 里，用的 ast-grep 是 `apps/client` 自己的开发依赖，哪台机器都一样（12-01 深夜改的）。12-01 晚上工作区页和删除对话框改完之后扫过，没有没写理由的命中。

### 6. 一条消息带几个附件时，chip 是叠着画的

默认的「紧凑」方式下，消息带的每个附件（图片和别的文件）在正文后面各是一条 chip。PR #48 升到 nsh 0.9 以后，`apps/client/test/pictures.test.tsx` 的点按改成了点 chip 左边 6 点（`pressChip`），因为被盖住的那部分点不动了。只改了用例，产品里还是叠的。2026-12-11 在无头引擎上量过（`pictures` 夹具，一条消息带 shot.png、notes.txt、photo.jpg；桌面 1024 宽，手机上三者相差的点数一样）：

| chip      | 起点 x | 宽  | 能点的部分                                      |
| --------- | ------ | --- | ----------------------------------------------- |
| shot.png  | 717    | 80  | 左边 17（734 起被 notes.txt 盖住）              |
| notes.txt | 734    | 128 | 左边 13 和右边 28（748 起被 photo.jpg 盖住 87） |
| photo.jpg | 748    | 87  | 整条                                            |

每两个 chip 的起点只差 13–17 点，chip 自己有 80–128 宽，所以后一个压在前一个身上，手指点不到被压着的那些。

- 位置：chip 是正文里的行内节点，各由自己那一个插件画：图片在 `apps/client/src/components/eta-editor/plugins/picture.tsx`（`renderCustom` 里的 `PictureChip`），不是图片的文件在同目录 `attachment.tsx` 的 `renderCustom`。留多宽是 nsh 的富文本排版定的。
- 改法（已做，2026-12-12）：「紧凑」不再把 chip 放进正文。图片和普通文件按发送顺序排成会换行的一行，放在文字下面；「展开」仍是图片卡片在下面，普通文件留在正文里。编辑器里的 chip 不动。
- 怎么验：`pictures.test.tsx` 读三个 chip 的 `app.layout`，任意两个的范围不相交，并且点 chip 的中心打开的是它自己。真窗口里再点每条 chip 的任何一处，打开的都是它自己。

### 7. nsh 0.8 起，对话框一打开焦点就在它的第一个控件上

PR #48 把客户端升到 nsh 0.9；0.8.0 的发布说明里有这一条（#3719）。危险的确认框如果第一个控件就是确认键，打开以后直接按回车就确认了。没有在真窗口里看过。`apps/client/src/ui/dialogs.tsx` 的 `ConfirmDialog` 在桌面和平板上「取消」排在确认键前面，手机上是确认键在前；正文里带了别的控件（比如开关）的，第一个控件是那一个。别处直接用 `Modal` 拼的对话框没有逐个过。

- 位置：`apps/client/src/ui/dialogs.tsx`（`ConfirmDialog`）、`apps/client/src/ui/dialog.tsx`（`Modal` 和它的 `modalFocus`），以及各个自己排按钮的对话框。
- 怎么验：真窗口里逐个打开会删东西、会断开的对话框，看焦点环落在哪个按钮上。按回车不该直接确认。
- 改法（看验出来的结果定）：有确认键的对话框打开时焦点统一放在「取消」或者对话框本身，`modalFocus` 管不管这件事也在真窗口里看一眼。

## 二、要定做法的

### 2. 优化添加 SSH 主机的交互

设置里的添加对话框：手动填写名称、地址、用户、端口和密钥；也可以读 `~/.ssh/config`，选一个别名填进表单，或把还没添加的一次全部导入。添加本身不发起连接。

这一条还没定要动哪一段。先记下，等说清别扭的是步骤、导入和手填抢同一个对话框，还是加完不连接。

### 3. 定时任务和工作流（先记下，不急着做）

想要的是「定义一次，反复跑」，有两种形态。**定时任务**是把一段说明和一个时间表存下来，到点让指定的智能体跑一遍。**工作流**（multica 的形态）是一串状态，每个状态写明交给谁、要做什么，任务进入哪个状态就交给谁。eta（Routines）、multica（自动化）、orca（Automations）做的定时任务是同一种东西，步骤都由智能体当场决定，没有一家是画好流程图照着走。不确定会不会好用，先不做。

- **定时任务**：一份说明、一个时间表、用哪个智能体、在哪台机器。任务、运行、排队和远端程序都是现成的，客户端里 eta 的例行页面也已经搬着（`apps/client/src/pages/routines`，主机不登记所以不显示）；缺的是主机这一头：时钟、说明的存放和运行记录。参考：eta 的 `apps/eta/src/routines`（MIT，可以照着移植），orca 的 `docs/site/content/docs/cli/automations.mdx` 和 `src/shared/automations`（MIT，可以搬），multica 的 `apps/docs/content/docs/autopilots.zh.mdx`（只参考设计）。
- **工作流**：把每个状态交给谁、带什么指令存在项目上，任务改状态时自动派发。任务图已有依赖和子任务，缺的是按状态自动交接。参考 multica 的 `apps/docs/content/docs/workflows.zh.mdx`。
- **做之前要定的**：到点跑的时候没人看着，做完的东西怎么让人看到、要不要人确认（eta 是每次必须交一份报告，或者说一句没什么新情况）；时钟放在哪，主机停着的时候定时的活还跑不跑（eta 的时钟只在它自己的进程里，停了就错过；orca 给一个宽限期，错过的补跑一次）。
- **怎么判断好不好用**：先只做定时任务，挑一件自己每周都要重复的事试两周，再决定要不要做工作流。

### 8. 运行日志和任务动态接分页（12-14 快照超限的后半截）

12-14 修了会话消息那一路：host 给 `conversations.<id>` 的 `timeline` 段加了 2 MiB 字节预算（超了置 `hasMore`，客户端走已有的 `conversations.history` 分页；`apps/host/src/conversations/views.ts`）。运行日志和任务动态两路还是只进不出的：`sessions.<id>` 的 `transcript` 段按行数开窗（200 行）但不限字节，当天实测一个 session 的状态帧已经 2 MiB；`tasks.<id>` 的 `activity` 段连行数窗口都没有。目前靠客户端 runner 的 32 MiB 兜底（`917a5bd`）顶着，任务跑得越长越接近上限。

- 问题：客户端这两处都是一把读全量，没有「加载更早」的入口——运行日志是 `apps/client/src/pages/tasks/run-blocks.tsx`（`transcript().messages` 按时间段过滤），任务动态是 `apps/client/src/pages/tasks/activity.tsx`。host 单方面截断会让旧日志无声缺一段，所以顺序必须是先接客户端分页、host 再开窗。
- 改法：运行日志这半边接口现成——host 已有 `sessions.history`（`beforeSeq`+`limit`，`apps/host/src/sessions/index.ts` 的 `history()`），transcript 段也带 `messagesBefore`；给 run-log 视图照 `conversation.tsx` 的 `history()`/`older()` 加游标翻页，然后 host 的 `transcript()` 加和 timeline 一样的字节预算。任务动态那半边要两头动：host 给 `board.activity(id)`（`apps/host/src/tasks/index.ts:1084` 一带）开窗并加一条 history 查询，客户端 `activity()` 同样接游标。
- 怎么验：副本库上起 scratch host（`sqlite3 -readonly ~/.yuki/yuki.sqlite ".backup /tmp/x/yuki.sqlite"`，`node --import tsx src/main.ts --port 8799 --data-dir /tmp/x`），探针订阅长任务用过的 `sessions.<id>` 和 `tasks.<id>`：状态帧落在 2 MiB 上下，`messagesBefore`/`hasMore` 和截掉的行数对得上；真窗口里往回翻能拉到旧日志、翻到底不缺行。清场时按 `/tmp/x` 路径杀（它会照副本配置连 SSH），别按进程名。

## 三、已知毛边（可改可不改）

- 连接放弃或点了「断开」以后，正在跑的运行在主机这边一直算「工作中」，直到重连或主机重启。任务页有断线的横幅。
- 主机停下时远端正在写的一条群聊回复：主机这边记作被中断，机器上接着说的那部分不进转录。（任务的运行不是这样：停下期间跑完的那一轮会读进转录。）
- 主机一直不回来时，远端程序留着它没读完的话不退出。以前也这样，只是那时还多陪着闲置的 CLI 进程；现在 CLI 过十分钟就收掉，只剩程序自己。
- 远端的 CLI 拿到的是登录 shell 的整份环境，其中也有 shell 自己顺手导出的变量（`SHLVL`、`PWD`、`COLUMNS`、`PROMPT_COMMAND` 这类），和从终端里启动 CLI 时拿到的一样多。
- 一条控制的回复正好丢在断线的那一瞬：主机把这一轮记失败，机器上照跑。窗口只有几毫秒。
- 「从没连上过」是按主机有没有探到过那台机器判断的（`SshConnection.remote === null`）。远端程序跑不起来、只按老办法连着的机器，之后断线会被写成「第一次连接失败」。想准确要在合约里加一个字段。
- 重试的次数没有分母（写「第 n 次」）。分母是主机重连梯子的长度，合约里没有。
- `kill` 掉 `pnpm start` 那个进程停不到主机（pnpm 不转发信号）。Ctrl-C 和关终端都是发给整个前台进程组的，没问题。
- 远端机器只支持 glibc 的 Linux x64/arm64；macOS 当远端要机器自己有 Node 24；musl（Alpine）被拒。
- 侧边栏「群组」的手动排序（PR #9）：列表比屏幕长的时候拖着不会自动滚，一次大约挪一屏；手机上标题里那个排序按钮能点到的范围是 38（24 的按钮，四周各加 7），设计上手指至少 44。
- 手机版布局下，用 `space-between` 排开的一行如果最后一项是排序菜单，菜单会站到行中间。`ActionMenu` 在手机上走 `MenuFrame` 的抽屉那条路（`apps/client/src/components/menu.tsx` 的 `viaSheet`），是两个节点（触发器和一个关着的 `Sheet`），会分走一份空隙。侧边栏「群组」标题里的已经包进一个 `View`；任务页签表头的还是老样子（`apps/client/src/pages/chat/panel-tasks.tsx`，600 宽时偏 114；390 宽时那一行没有空隙，看不出来）。治本是让 `viaSheet` 只返回一个节点，外面要多包一层，几十处调用要一起看。在那之前，往这种行的末尾放 `ActionMenu` 要先包进一个 `View`。
- 手机版「待处理」页和桌面版对话侧栏的「待处理」里，问题是在弹层里回答的：弹层里没有「不回答」，手机上也跳不到任务。桌面版「待处理」页和任务页评论框上方的卡片两样都有。这是 eta 客户端原有的样子（`apps/client/src/pages/chat/approvals.tsx` 的 `SheetQuestion`；`pages/chat/pending.tsx` 的 `QuestionDialog` 没有传 `onSource`），向用户提问（PR #10）打开以后才看得见。改法：弹层里也放「不回答」，给 `QuestionDialog` 传 `onSource`（客户端已有 `questionSource`）。怎么验：手机布局下打开一条提问，两个按钮都在，点了能跳到任务。
- `ask_user` 的问题、原因和选项都没有上限，模型可以传几百个选项，卡片和手机上那一行会全画出来。改法：`apps/host/src/tasks/tools.ts` 的 `ask` 里给 `question`、`context`、`options` 各定一个上限，超了拒掉，让模型缩短。怎么验：传 200 个选项，工具返回拒绝，时间线上没有这条。

## 四、等定的

- 第 2 条：添加 SSH 主机别扭在哪一段。
- 第 3 条：定时任务和工作流要不要做、先做哪一种。
- 侧边栏的群组列表要不要显示每个群组属于哪个项目（现在不显示，要到项目页的「群组」页签里看）。
- 确认一张旧的「建子任务」草稿，会把已经完成并归档的父任务拉回来。看板本来的规则就是这样（归档的任务上有新东西就回来），要不要给草稿单独拦一下？
- 深色主题的焦点环对比度约 3.9:1（PR #6 改的，原来约 7:1），要不要调？
- 触屏上的「手动」排序（PR #9）：手指拖不动行，所以选了「手动」和「最近」一模一样，有新消息照常往上跳。是拖不了的设备上不放这一档，还是选它的时候把当前顺序存下来？

- 命令面板的入口（PR #16）：现在只有 `mod+k` 和侧栏那个搜索键（`apps/client/src/components/command-palette.tsx`），顶栏要不要也放一个。
- `F6` 走的顺序（PR #16）：现在是侧栏、时间线、输入框、右栏绕一圈（`apps/client/src/app/focus-areas.ts:17` 的 `areaOrder`），要不要改成屏幕上的顺序（左、中、下、右）。
- 侧栏读作什么（PR #16）：`apps/client/src/i18n/messages/common.ts:114` 现在是 `sidebarLabel` 写成「Chats and tasks」和「会话与任务」，用在 `apps/client/src/navigation/sidebar.tsx:223`；PR 正文写的是「侧栏」，以代码为准，到底读哪个要定。
- 空状态留不留白（PR #16）：插画退场以后空页只剩两行灰字（`apps/client/src/components/empty-state.tsx`），某页显得太空时补一句说明，还是就这样留着。
- 侧栏顶部的记号（PR #14）：现在是程序图标里的记号去掉底板、单色、12 高，后面跟名字（`apps/client/src/navigation/sidebar.tsx:61` 的 `Mark`）；备选是带底板（同程序图标的小方块）或只留名字。
- 壁纸的原图存哪（PR #14，卡着壁纸整件事，要动合约）：存进主机设置里，还是放宽 `nsh.json` 的 `fs.write` 写进数据目录。
- 让智能体做主题从哪进（PR #14）：现在只有任务的执行者带主机工具，群聊的会话没有；先走任务，还是等群聊也有工具。
- 头像的八个内置图案（PR #14）：`apps/client/src/components/avatar-custom.ts` 的 `patternCount` 是 8，现在是临时画的几何图形，要不要重画、画成什么样。
- 群的「出了错的」标记（PR #14）：主机现在不给；要不要在 `ConversationSummary`（`packages/client-contracts/src/product.ts:215` 一带）上加字段（比如最后一条回复失败），给了以后折起的段里就能留出错行。
- 外观页照默认定的十条（PR #14）：分「字体」「聊天」两组、组标题下不画线（`apps/client/src/pages/settings/appearance.tsx:531` 与 `:535`）；「圈选元素」改成「选取元素」、「运行时默认模型」改成「默认模型」；行上有模型菜单时状态那栏只剩圆点；进编辑器的入口是一支铅笔。
- 两行没换（PR #14）：`apps/client/src/pages/settings/machines/machine-detail.tsx:218` 还是 `../setting-row` 的老 `SettingRow`（icon 加标题加说明）；`apps/client/src/pages/settings/agents/editor-row.tsx` 是自己写的 `EditorRow`（`fieldWidth` 是 160，并不叫 `SettingRow`）。要不要都换成 `apps/client/src/ui/setting.tsx` 的 `SettingRow`（name / hint / wide）。
- C7 只核不改（PR #14）：20 个用 `canHover` 的文件逐个读过，这条线的页面上没有「触屏把操作藏起来」的缺口，任务页那几处只是悬停底色（`apps/client/src/pages/tasks/view-menu.tsx:73`、`dependencies.tsx:72`、`menu.tsx:203`、`activity.tsx:429`）；`docs/DESIGN.md` §17 按「只核不改」记了一行，不认可删掉那行即可，代码没为它改过。
- `docs/DESIGN.md` §17 里 2026-12-01 起标着「待用户确认」的那十几行（说明长度、破折号、群组列表分段、归档可撤销、成员名字颜色、对话页右栏、模型选择、主理人的中文、引用规范、循环动效、外观个性化、主题卡、头像三种形式、让智能体做主题）这次没有逐条搬过来，回那一节看。

## 五、先不做的

- 群聊里的提问：任务执行者能调 `ask_user`（「待处理」里有卡片），群聊的会话没有主机的工具，智能体要问就把问题写在回复里等人回。要做就走同一个 `inbox`，给群聊的会话一个只提供 `ask_user` 的工具服务器。
- 「先由创建任务的负责人回答」（`tasks.autoAnswerAsks`）：设置存着不生效，因为现在任务都由用户建，没有可代答的对象。eta 的做法是先问建任务的智能体，十分钟不答再转给用户。
- 设置里的「运行方式」页列 SSH 机器上的运行方式。现在那一页只列本机的，从那里看不到远端 Claude Code 的登录状态，只能在新建智能体选机器时看到清单。
- 「启动时自动重连」的开关。orca 有；这里留着的连接启动时一律拉回来，除了退出前手动断开没有别的办法。
- 触屏上禁用按钮的原因提示（桌面是悬停才出现）。
- 自己加的 ACP 智能体（`acp.<id>`）：契约（`packages/client-contracts/src/acp.ts`）和客户端那几页（设置 → 外部智能体、`acp.test` / `acp.refresh` / `acp.deletePreview`）都是从 eta 搬来的，宿主侧一直没有实现，所以界面现在是隐藏的。Mistral Vibe 已经把 ACP 的客户端写好了（`packages/runtimes/src/acp/client.ts`），要做的时候把它接上 `~/.eta/acp.json`（每个 agent 一条 `{id, label, command, args, env}`）和宿主那几个方法即可，`vibe` 那时只是内置的一条。eta 的 `packages/eta-runtime-acp` 不能直接搬：它建在 eta 自己的 `@eta/server` 抽象上，不是 oar 的运行时。
- 群组排序在触屏上的拖动（长按以后拖）。PR #9 只让能悬停的指针拖。
- 群组的手动顺序跨设备同步。现在档位和顺序只存在这台设备上（`eta.groups-sort.v1`、`eta.groups-order.v1`）；要同步，主机得给对话加位置（`conversation.position`）和 `conversations.reorder`。
- 行上的键盘操作（A 线）：`F2` 重命名和 `Shift+F10` 的行菜单没做。`apps/client/src/navigation/chat-list.tsx` 里 `renaming`（第 136 行）、`GroupMenu`（281 行）和行上的 `onMenu`（271 行）都在，缺的是「键盘光标停在还没打开的行上」这个概念，现在选中就等于打开。
- 命令面板的页栈，和侧栏用 `↑↓` 走而不打开（A 线）：工作单里「搜索框 + 列表 + 页栈」是三样，第三样没做；侧栏现在没有方向键，只有点开。
- 右栏改成壳管的检查器槽位（A 线，工作单 C11）：三步是壳加 `Inspector` context、页面只说内容、页签跟着走。工作单标「大」，单开一件。
- 任务页那一片的 C7 逐页核（B 线）：本轮只核了设置和这条线自己的页面，`apps/client/src/pages/tasks/**` 还没逐页过。
- 头像的裁剪台（B 线）：`crop` 只出现在 `apps/client/src/components/face-frame.ts` 的注释里（第 86 行），用户传的图直接按方框画，没法自己挪。

## 六、任务逐步统一到单聊（接 PR #72）

保留看板、状态、工作区和通过 MCP 向来源聊天汇报结果的能力。任务会话只由执行者回复，不改群聊。

- [x] 第一步，移除旧详情页、评论输入框和独立日志展示。看板、收件箱和来源聊天打开同一条会话。旧任务能查看历史，缺少执行者时仍能只读打开。
- [x] 第二步，统一消息。客户端只走 `conversations.send`，移除 `tasks.comment` 和用户通过 @ 唤醒其他智能体的路径。新消息只存一份，验证重试、附件、插话、排队、停止、问答及完成汇报。
- [x] 第三步，统一执行生命周期。将 TaskRunner 中重复的运行、恢复、停止逻辑交给聊天引擎，保留任务调度约束和工作区。验证本机及 SSH 重启恢复、依赖和取消。
- [x] 第四步，清理剩余兼容结构和测试。验证旧数据库升级后历史、附件和汇报可读，重复启动不重复导入、不触发执行。
- [x] 第五步，统一会话归属。执行者和普通单聊都通过 conversation 持有 session。升级时保留会话 ID、运行记录、历史和用量，来源聊天仍有自己的上下文。
- [x] 第六步，任务与单聊共用客户端会话状态，统一订阅、历史、已读、草稿和发送队列。保留各自入口。
- [x] 第七步，TaskRunner 负责调度、依赖、工作区、任务状态和 MCP 汇报。任务提示词、附件准备和多轮对话独立处理，执行仍走聊天引擎。
- [x] 同一轮只显示一条答复。finish_task 的总结写入正在回复的消息，保留工具过程，来源聊天仍收到一次汇报。
- [x] 第八步，统一任务与单聊的消息路由、插话、附件和 MCP 挂载。任务说明只在新会话注入，续聊走聊天消息。排队的工作仍检查任务状态、依赖和工作区。汇报成功后的追问进入下一轮，保留原会话。
- [x] 核对 OAR 提问支持。普通单聊使用运行时支持的原生提问。任务保留 MCP `ask_user`，用于保存待答问题、结束本轮和收到答复后续跑，也覆盖 Cursor 等不支持原生提问的运行时。
- [x] 第九步，单聊和任务共用会话输入队列。排队消息引用原文和附件，重启后恢复未开始的输入，已开始的轮次沿用原有中断或远程接续逻辑。取消会清理队列，重试同一消息不重复执行。
- [x] 第十步，本地任务与单聊共用 OAR 原生提问、聊天问答卡片和收件箱，回答后继续当前轮。需要结束本轮等待、SSH 任务和不支持原生提问的运行时保留 MCP `ask_user`。
- [x] 第十一步，移除 TaskRunner 的内存等待队列，拆出结果投递和评审通知。调度器继续检查任务状态、依赖、工作区和运行资格，任务和单聊的工具统一使用 `@botiverse/oar/mcp`。群聊和外部 MCP 服务配置保持原样。
