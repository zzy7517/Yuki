# 同类工具的快捷键体系，和 Setsuna 的落点

采用的规则见[客户端设计文档](DESIGN.md) §12、§15。本文记下调研的范围、各家怎么做的、它们的共性、要避开的问题，以及 Setsuna 这次收敛成了什么、没有做什么。

## 范围和方法

2026-12-25 只读调研了 11 个仓库，全部基于源码阅读，没有运行它们：paseo、cindy、codeg、DS-Bot、eta、loomr、magpie、oar、orca、raft（`raft-source`）、t3code。其中 oar 是运行时库，没有面向用户的快捷键；eta 的 TUI 不分平台，只有它的 Web 端在调研范围内。其余 10 个有界面的工具里，6 个是桌面壳（Electron、Tauri、Wails）加网页：paseo、cindy、codeg、DS-Bot、magpie、orca；3 个以网页为主：eta、loomr、raft；t3code 两者都有。

## 各家怎么做

| 工具            | 键位写在哪                                                                             | ⌘ 还是 Ctrl                       | 分发和防误触                                                                                                                                          | 提示怎么来                                                     | 要避开的                                                                                    |
| --------------- | -------------------------------------------------------------------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| paseo           | 动作表加键位表（`CORE_ACTIONS`、`CORE_BINDINGS`），可覆盖                              | `mod`                             | 一条管线：浮层、输入法（`isComposing`、`key === "Process"`）、按键；按焦点范围（输入框、终端、面板）决定生效；可打印的键在输入框里不抢                | 从生效的键位派生                                               | 一个动作 2 到 4 条绑定，匹配逻辑有三份，Electron 菜单的 accelerator 另外手写                |
| cindy           | 一张表 `APP_SHORTCUT_DEFINITIONS`                                                      | `mod`；meta 和 ctrl 不归一        | `useAppShortcut` 集中判断重复、输入法、终端、编辑器；Esc 的处理散在各组件                                                                             | 同一张表                                                       | 约 95 处零散的 keydown 监听，`isComposing \|\| keyCode === 229` 抄了约 50 遍                |
| codeg           | 没有集中的表，用 `mod` 语法                                                            | meta、ctrl 归一                   | 主分发器本身不判断输入法和焦点                                                                                                                        | `formatShortcutLabel`                                          | 6 处以上零散监听靠 capture 和 stopPropagation 互相抢键；⌘T、⌘W 靠「最近的鼠标活动」决定给谁 |
| DS-Bot          | 一张表 `SHORTCUT_DEFS`                                                                 | `Mod`                             | 守卫写在一处，终端复用；弹窗里哪些键生效用白名单；Esc 只关最上层；Esc Esc 停止                                                                        | 同一张表                                                       | 四套并行的按键机制                                                                          |
| eta（Web，nsh） | 就地 `keymap.bind`，约 30 处                                                           | 手写 `modKey`，网页端恒为 `Ctrl+` | nsh 的一个分发器，输入法由框架挡；`createDismissable` 的 Esc 栈                                                                                       | 手写的 `modKey` 和文案里的 `⏎`                                 | 提示和平台不符。Setsuna 的结构来自这里                                                      |
| loomr           | 没有注册表                                                                             | 到处写 `metaKey \|\| ctrlKey`     | 各组件自己监听                                                                                                                                        | 和实现分开手写                                                 | 同一个键，条件和提示各写一遍                                                                |
| magpie          | 没有注册表                                                                             | 内联 `MAC ? metaKey : ctrlKey`    | 零散的全局监听                                                                                                                                        | 和实现分开手写                                                 | 提示里的平台判断和按键条件不同源                                                            |
| orca            | DSL 注册表 `KEYBINDING_DEFINITIONS`，加主进程白名单                                    | `Mod` 按平台展开                  | 渲染进程的 capture 路由；冲突检测；输入框里的策略；区分合成中的 Enter 和随后的那个 Enter                                                              | `useShortcutLabel`                                             | 约 75 处手写的平台判断，49 个文件里手写 `⌘`                                                 |
| raft            | 一张表 `SHORTCUT_COMMANDS`（动作、分组、范围、默认键、文案、能否改键），加账号级的覆盖 | `mod` 归一，另有 `eitherMod`      | 一个分发器：打开的层、焦点路径上的范围、全局，新的先；输入框里默认只有带 ⌘、Ctrl、⌥ 的组合算命令；输入法判断放在最前；CI 断言默认键位没有冲突         | 同一个来源出四种写法：按键帽、菜单、读屏、aria；帮助页由表生成 | 7 个动作只在文档里，实际靠各处手写的判断；测试靠正则扫源码                                  |
| t3code          | 一张表 `DEFAULT_KEYBINDINGS`，每条带 `when` 表达式                                     | `mod`                             | 中央分发器分 capture 和 bubble 两组范围，新的先；是否让出输入框逐条声明；输入法判断分散在分发器、输入框、面板、终端；终端聚焦时把 Ctrl 组合让给 shell | `shortcutLabelForCommand` 派生，测试同时断言解析和显示         | `mod` 的展开写了六遍；分发器之外还有约 7 处并行的监听；四个发送动作叠在 `mod+enter` 上      |

## 高频动作的默认键

下表的「几家」数的是上面 10 个有界面的工具。

| 动作           | 惯例                           | 几家 | Setsuna                                                           |
| -------------- | ------------------------------ | ---- | ----------------------------------------------------------------- |
| 发送、换行     | Enter、Shift+Enter             | 10   | 同（聊天输入框）。任务描述这类表单里 Enter 换行，`mod+enter` 发送 |
| 命令面板、搜索 | `mod+k`                        | 9    | 同                                                                |
| 设置           | `mod+,`                        | 8    | 没有                                                              |
| 放大、缩小     | `mod+=`、`-`、`0`              | 8    | 没有                                                              |
| 停止           | Esc，输入框为空时              | 6    | 同，Esc 按情况依次撤回、停止。DS-Bot 另有连按两次 Esc             |
| 关闭标签页     | `mod+w`                        | 7    | 只在 macOS 和网页上，只关非会话的标签                             |
| 上一个、下一个 | `mod+shift+[`、`]` 或 Ctrl+Tab | 7    | 没有                                                              |
| 新会话         | `mod+n` 或 `mod+t`             | 6    | 没有                                                              |
| 切换侧栏       | `mod+b`                        | 6    | 没有。DS-Bot 和 raft 用的是 `mod+\`                               |
| 召回上一条输入 | ↑，输入框为空时                | 5    | 同。eta 只在它的 TUI 里有                                         |
| 快捷键帮助     | `mod+/` 或 `shift+?`           | 4    | 没有                                                              |
| 表单提交       | `mod+enter`                    | 4    | 同                                                                |
| 保存           | `mod+s`                        | 3    | 同（工作区文件、技能）                                            |
| 切换工作区区域 | F6、Shift+F6                   | 2    | 同                                                                |

## 共性

- **`mod` 是唯一随平台变的修饰键。** macOS 上是 ⌘，其余是 Ctrl。eta、loomr、magpie 没有把这件事收在一处，于是同一个判断写了很多遍，并且写错过。
- **先判输入法，再判按键。** 做得好的几款（paseo、DS-Bot、orca、raft、t3code）把「正在合成」放在最前面，判法是 `isComposing || keyCode === 229`，Safari 要靠后一项，有的再加 `key === "Process"`。差别在写了几遍：paseo、raft、t3code 写在一处到几处，cindy 抄了约 50 遍。漏掉的地方是失误：codeg 的主分发器不判，magpie 的全局监听不判，loomr 的网页端没找到对合成态的处理。
- **输入框里的规则是逐条声明的。** 带修饰键的组合是应用的，不带的可打印键归输入框，paseo、t3code、raft 都是这样逐条写的；终端聚焦时 Ctrl 组合让给 shell，⌘ 组合留给应用（cindy、DS-Bot、t3code）。
- **Esc 只关最上面的一层。** paseo、DS-Bot、eta、raft、t3code 都有层或栈，键给最上面那层。
- **提示从键位表派生，并且有测试守着。** paseo 的 `useShortcutKeys`、cindy 的一张表、orca 的 `useShortcutLabel`、raft 的四个显示函数、t3code 的 `shortcutLabelForCommand`。paseo、cindy、raft、t3code 有测试守着「显示的就是生效的」：raft 的测试在三个平台上按下并核对，t3code 的测试同时断言按下后解析出的动作和显示出来的字。orca 只有零散的几处。
- **改键是另一件事。** paseo、cindy、codeg、DS-Bot、orca、raft、t3code 可以改键，各有冲突检查。这是功能，不是把快捷键做对的前提。

## Setsuna 的底子

Setsuna 建在 nsh 的 `keymap` 上。上面的共性里，`mod`、输入法、Esc 的栈、列表的键盘行为都是框架给的：

- `keymap.bind(keystroke, handler, { when })` 就地绑定，随组件的寿命增减；`when: "notEditing"` 声明是否让出输入框；同一个键有几条绑定时，新的那条生效。
- `mod` 在 macOS 上是 ⌘，在 Mac 的浏览器里也是 ⌘，其余是 Ctrl。`keymap.label(keystroke)` 给出这个平台的写法：`⇧⌘L`、`⌘↩`、`↩`，或者 `Ctrl+Shift+L`、`Ctrl+Enter`、`Enter`。
- nsh 的分发器在匹配任何绑定之前先挡掉输入法正在合成的键。Web 运行时的源码里核对过，快捷键、打字定位和原生按键监听都挡；原生目标按 nsh 的文档是同样的规则，这次没有在原生目标上跑。
- `createDismissable` 是 Esc 的栈，`createRovingFocus`、`createTypeahead` 是列表和菜单的键盘行为，`pages/chat/card-keys.ts` 是替换输入框的卡片接窗口级按键的规则。

所以这次没有建新的分发器，也没有做键位表和改键界面。应用这一层缺的是最后一条共性（提示从按键派生），另外提示和按键各写各的，同一段按键代码抄了几份。

## 这次改了什么

- **按键写一次。** 界面上要写出提示的三个按键（`mod+k`、`mod+s`、`mod+enter`）写进 `ui/behaviors/shortcuts.ts`，绑定和提示读同一个名字。
- **提示由 `keymap.label` 给出。** `Button` 的 `shortcut` 收按键名；文案里放 `{{key}}`，传 `keymap.label(按键)`。`key-label` 检查拦住手写的 `⌘`、`⏎`、`Ctrl+`。Esc 和方向键不经 `keymap.label`，各平台都在文案里直接写 `Esc`、`↑`：键盘上印的就是 esc，而它在 Apple 平台上会写成 `⎋`。
- **修掉的错误。** 发送按钮的提示原来自己拼修饰键，只看 `platform.os`，网页端一律写成 `Ctrl+⏎`；在 Mac 的浏览器里实际要按 ⌘。
- **随之变化的写法。** Mac 上回车写成 `↩`，和 `⌘↩` 一致，原来是 `⏎`；Windows、Linux 上写成 `Enter`、`Ctrl+Enter`，原来是 `⏎`、`Ctrl+⏎`。
- **列表的方向键合成一处。** 命令面板、可搜索的下拉、分支选择原来各绑一遍，现在是 `bindListKeys`。
- **补上的提示。** 侧栏的搜索按钮悬停时说出打开它的键；工作区编辑器的保存按钮和技能编辑器一样写出保存的键。
- **去掉的重复。** 两个筛选栏已经上了 Esc 的栈，又各自监听了一次 Esc，去掉后者；没人引用的 `commentKeysHint` 删掉。

## 没有做的

下面每一项都是新的绑定或新的界面，这台机器上跑不了 macOS、Windows、Linux 的原生目标，验证不了，所以只记在这里。

- **Windows、Linux 桌面端关闭标签页。** `cmd+w` 只在 macOS 和网页上绑，关的是文件、Diff、终端、浏览器这些非会话的标签。网页上 Ctrl+W 归浏览器，没有办法。桌面端要补的是 Ctrl+W，它在终端里是删除前一个词，得先让终端聚焦时让出这个键，所以没有直接加。
- **`mod+,` 打开设置、`mod+b` 切换侧栏、`mod+n` 新建、`mod+shift+[`、`]` 切换标签页。** 都是惯例键。`mod+b` 在编辑器里已经是加粗，`mod+n` 在网页上归浏览器（新窗口），要按平台分别处理。
- **表单里在标题字段上按 `mod+enter` 不提交。** 这个键只在描述编辑器里生效（`submitKeys`），焦点在标题字段上时按它没有反应，而按钮上的提示说的是它会提交。要补的话得先定好叠在上面的对话框怎么让，以及代码块里「`mod+enter` 跳出」怎么保留。
- **快捷键帮助。** 没有一页列出全部按键。paseo、cindy、DS-Bot、raft 有。
- **改键。** 本次调研后，2026-12-27 在「设置 → 此设备 → 快捷键」中加入了[工作区搜索与代码跳转](workspace/README.md#搜索和跳转代码)五项操作的改键功能。
