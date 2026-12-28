# Computer Use helper

Yuki 的 macOS helper：让智能体操作这台 Mac 上的 App。主机（`apps/host`）把它包成内置的 MCP 服务器
`yuki-computer` 交给运行时；这个包只负责「看」和「动」，不调模型、不做审批。职责和边界的散文在
`docs/subsystems/computer-use.md`，这一页写的是包的布局和主机与 helper 之间的协议。

这一期只做第 1 层（控件自己的动作），没有合成鼠标键盘：`capabilities.syntheticInput` 为 `false`。

## 布局

```
Package.swift                    只认识 YukiComputerUseCore 和它的测试
Sources/YukiComputerUseCore/     纯 Foundation：协议、编号、diff、坐标、名单、日志，和等系统异步调用的桥（带截图的看门狗）。Linux 和 macOS 都能编
app/                            只在 macOS 上编：AX、ScreenCaptureKit、socket、AppKit 主循环
Tests/YukiComputerUseCoreTests/ 纯逻辑的测试，`swift test` 在两个平台都能跑
Tests/Fixtures/wire-lines.json  协议的真实样本行：helper 写出来的，和主机发出去的
```

- 核心用 `swift test` 测，Linux 上也能跑，没有 Mac 的机器用 Docker（命令见 docs/development.md）。它不在 Commit gate 里：
  只有 Mac 的打包流程（`.github/workflows/mac-release.yml`）会跑它。`app/` 只能在 macOS 上编和跑。
- **在真的 App 上走一遍**也在那个流程里：[探针](../../scripts/mac-computer-use-probe.mjs) 经 `open` 拉起编好的包，让它读 TextEdit
  的窗口和截图、把文档写一遍再读回、按一个菜单项，截图和控件清单随构建上传。它证明不了两项权限是怎么提示的。经 `open`
  起的 app 包在自己的身份下，权限要有人给它；构建机上没有人授权，它起来时没有辅助功能权限。这时探针先看它读的三种请求
  （`apps`、`resolve`、`state`）是不是都回 `permission_missing`，停掉它，后面的步骤换一个直接起的助手来做（构建进程的子进程，
  有构建进程已有的权限），摘要里写明。
- **协议两头各写了一遍**（这里的 Swift 和主机的 `apps/host/src/computer/protocol.ts`），而主机测试里的假 helper
  和这里的测试都只认各自那一头。`Tests/Fixtures/wire-lines.json` 是用这个包自己的编码器生成的一批真实行，
  两边的测试都读它：Swift 这边断言自己写出来的还是这些行、读得懂主机发的那些；主机那边断言自己发出去的就是
  这些行、读得懂 helper 写的那些。改了协议就两头一起改，再重新生成这个文件。
- 发布时由 `scripts/mac-desktop-host.mjs` 用 `swiftc` 把 `Sources/YukiComputerUseCore/*.swift` 和
  `app/*.swift` 一起编成通用二进制，装进 `Yuki Computer Use.app`（bundle id `dev.yuki.computer-use`）。
- 语言模式是 Swift 5（`-swift-version 5`），工具链 5.9 起。

## 身份

helper 是独立的 app 包，有自己的 bundle id。辅助功能和屏幕录制两项系统权限只记在它头上；Yuki 的其他
进程，包括主机拉起的运行时和它们的 shell，都拿不到。

## 启动

```
yuki-computer-use --socket <路径> --token-file <路径> [--data-dir <目录>] [--idle-seconds 600]
```

- 发布版由主机用系统的 `open -g -n -a <app 包> --args …` 在后台启动；开发和测试里可以直接拉起可执行文件。
- 令牌不在命令行上：主机先把它写进 `--token-file`（0600）。
- helper 启动后：读令牌；保证 socket 的上级目录是 0700；清掉同一路径上的旧 socket 文件；监听，socket 权限
  0600；然后进 AppKit 主循环（`NSApplication` 加 `.prohibited`）。不跑主循环就不回窗口服务的 ping。
- socket 的读写放后台队列，不堵主线程。
- 连不上窗口服务时以退出码 75 退出，主机当作不可用。截图卡死超过看门狗的限度时也以 75 退出，主机重拉。
- 空闲超过 `--idle-seconds` 自己退出。

## 通话

一行一个 JSON（UTF-8，`\n` 结尾），单行上限 8 MiB。主机一条连接上同一时刻只发一个请求，等到答复再发下一个。

### 认证

连上后主机先发：

```json
{ "type": "auth", "token": "<十六进制>" }
```

helper 回 `{"type":"ready","protocol":1}`；令牌不对回
`{"type":"error","error":{"code":"unauthorized","message":"..."}}` 然后断开。

### 请求和答复

```json
{"id":"<主机生成>","method":"<名字>","params":{…}}
```

```json
{"id":"<同一个>","ok":true,"result":{…}}
{"id":"<同一个>","ok":false,"error":{"code":"<错误码>","message":"…","hint":"…"}}
```

### 通知（helper 主动发）

```json
{
  "type": "notification",
  "method": "permissionsChanged",
  "params": {
    "permissions": {
      "accessibility": true,
      "screenRecording": false,
      "screenRecordingExpired": false
    }
  }
}
```

## 公共参数

- `clientId`：主机按会话或任务生成的字符串，模型改不了。helper 按它分开存状态（控件编号、diff 基线、
  坐标映射）。
- `target`：`{"bundleId":"…"}` 或 `{"pid":123}`，可带 `"windowId":456`。
- `expect`：动作类请求必带，是上一次 `resolve` 回的身份
  `{"pid":123,"bundleId":"…","windowId":456|null}`。helper 动手前核对，对不上回 `target_changed`。
- `actionId`：动作类请求必带，主机生成，用于动作日志（见下）。

## 方法

### `handshake`

params：`{}`

```json
{
  "protocol": 1,
  "version": "0.1.0",
  "platform": "darwin",
  "osVersion": "15.1",
  "console": true,
  "locked": false,
  "capabilities": {
    "elements": true,
    "screenshot": true,
    "axActions": true,
    "launch": true,
    "treeDiff": true,
    "syntheticInput": false,
    "hotkey": false
  },
  "permissions": {
    "accessibility": false,
    "screenRecording": false,
    "screenRecordingExpired": false
  }
}
```

`console` 为假表示这个进程不在交互式的控制台会话里，主机不声明能力。

### `status`

params：`{}`。回 `{"console":true,"locked":false,"permissions":{…},"busyApps":0}`。

### `requestPermission`

params：`{"kind":"accessibility"}` 或 `{"kind":"screenRecording"}`。回 `{"permissions":{…}}`。

- `accessibility`：`AXIsProcessTrustedWithOptions` 带提示选项。
- `screenRecording`：`CGRequestScreenCaptureAccess`。

### `apps`

params：`{"clientId":"…"}`。列正在运行的常规 App，不含后台 helper、helper 自己和禁区名单里的 App。

- 要辅助功能权限：没有时回 `permission_missing`，不列。没有权限时窗口只剩窗口服务给的那一部分，一个都读不了，列出来会被
  当成没有窗口。

```json
{"apps":[{
  "pid":123,"bundleId":"com.example.app","name":"Example","path":"/Applications/Example.app",
  "signer":"ABCDE12345"|"adhoc"|null,"hidden":false,
  "windows":[{"windowId":456,"title":"…","minimized":false,"otherSpace":false,
              "bounds":{"x":0,"y":0,"width":100,"height":80}}]
}]}
```

`signer` 是团队标识；ad-hoc 签名是 `"adhoc"`；读不到是 `null`。`bounds` 是屏幕上的点，左上角为原点。没有 bundle id 的 App
`bundleId` 是空字符串，主机一律当禁区拒掉。

窗口取自窗口服务：常规层、不小于 40×40，全透明的（alpha 不大于 0.01）和标了「不让别的 App 读取」的（sharing state 为 0）不列，
那两种窗口既看不到也读不了。

**空值怎么写**：helper 里可选的字段没有值时不写这个键（`path`、`signer`、窗口的 `title`、`menuPath`）；标了 `null` 的字段
（`windowId`、`windowTitle`、`bounds`、`window`、`scale`、`screenshot`）写 `null`。读的一方两种都认：缺键和 `null` 一样。
没有截图时 `scale` 是 `null`，`frame` 用窗口内的点。

### `resolve`

params：`{"clientId":"…","target":{…}}`。只认人，不动手，也不改动任何窗口，所以不拿 App 的租约；别的调用方正拿着这个 App
的租约时回 `app_busy`，免得把两份状态混在一起。

```json
{
  "pid": 123,
  "bundleId": "com.example.app",
  "name": "Example",
  "path": "/Applications/Example.app",
  "signer": null,
  "windowId": 456,
  "windowTitle": "…",
  "bounds": { "x": 0, "y": 0, "width": 100, "height": 80 }
}
```

窗口的取法：给了 `windowId` 用它；否则这个 App 获得焦点的窗口、主窗口；再否则当前桌面上第一个没最小化的
窗口。都没有时 `windowId`、`windowTitle`、`bounds` 为 `null`，动作类请求会被 `window_not_found` 拒绝。

错误：`app_not_found`、`app_not_installed`、`window_not_found`、`window_minimized`、`other_space`、
`app_busy`、`forbidden_target`、`permission_missing`（没有辅助功能权限时不认：窗口读不了，认出来的会是一个没有窗口的 App）。
`other_space` 是窗口在别的桌面、在自己的全屏空间里，或者 App 被隐藏了（⌘H）：
这三种在窗口服务那里都是不在屏幕上，helper 不区分。

### `state`

params：`{"clientId":"…","target":{…},"depth":6,"interactiveOnly":true,"screenshot":true,"maxWidth":1280,"full":false}`

- `depth` 默认 6，上限 20。`maxWidth` 默认 1280，上限 2000。`full` 默认 `false`：这个调用方上次读过同一个
  窗口时只回变化的部分。
- 不启动任何 App，不恢复最小化的窗口（回 `window_minimized`）。
- 要辅助功能权限：没有时回 `permission_missing`，别的都不读。

```json
{
  "pid": 123,
  "bundleId": "com.example.app",
  "windowId": 456,
  "windowTitle": "…",
  "window": { "x": 0, "y": 0, "width": 100, "height": 80 },
  "axStatus": "populated",
  "tree": "…",
  "isDiff": false,
  "elements": 42,
  "changed": 0,
  "removed": 0,
  "unchanged": 42,
  "coordinateSpace": "window",
  "scale": 0.5,
  "screenshot": {
    "mime": "image/jpeg",
    "width": 1280,
    "height": 800,
    "data": "<base64>"
  }
}
```

- `axStatus`：`populated`、`woke_up`（树先是空的，退避重读后有了）、`empty_after_wakeup`、`other_space`。App 读不到窗口清单
  （它不提供无障碍树）时也是 `empty_after_wakeup`，`tree` 是空的。
- `tree` 的每一行是一个控件：

  ```
  [e7] AXButton=AXRoundedButton "标题" value="值" desc="说明" frame=12,34,56,78 actions=AXPress,AXShowMenu enabled=true focused=false selected=false
  [e2] AXCheckBox "开" value="1" actions=AXPress enabled=true focused=true selected=false
  ```

  有子角色时写成 `角色=子角色`，没有就只有角色。`desc` 和 `selected` 有值时才出现。`actions` 是控件自己的动作名。`frame` 用截图像素（没有截图时用窗口内的点），左上角为原点。`scale` 是截图像素宽除以
  窗口点宽。
- 读树有预算（深度上限 20、节点数 2500）。预算用完时返回的是不完整的树，这一期没有字段告诉模型被截断了。
  不完整的读不和上一次比，也不当下一次的基线：它按整棵树的行回（`isDiff` 为假），没读到的控件不会被报成
  消失；读回来是空的（`empty_after_wakeup`）也一样。下一次完整的读仍和上一次完整的读比。
- `isDiff` 为真时 `tree` 里只有变化的行（前缀 `~`）和消失的编号（前缀 `- e12`）。
- 截图只在内存里过。没有屏幕录制权限时 `screenshot` 为 `null`，别的不受影响。
- `screenRecordingExpired` 只能报出这个进程自己见过的过期：先读到过已授权、后来读到没有。helper 重启之后，macOS 每月
  一次的重新确认还没点时，报的是普通的「没授权」。macOS 没有公开的接口区分这两种，主机和客户端别把这个字段当成可靠的信号。
- Electron 和 Chromium 的 App 默认不吐控件清单：取树的那一小段时间里打开 `AXEnhancedUserInterface` 和
  `AXManualAccessibility`，读完立刻恢复原值。恢复时只恢复自己设过的那个值。

### `launch`

params：`{"clientId":"…","actionId":"…","bundleId":"…"}`。只接受已安装的 app 包，在后台启动，不把它提到前面。

回和 `resolve` 一样的身份，加 `"launched":true|false`（已经在跑时为 `false`）。没装回 `app_not_installed`。

### 动作类：`click`、`type`、`set`、`key`、`scroll`

共同的错误：`invalid_args`、`forbidden_target`、`screen_locked`、`not_on_console`、`paused`、`permission_missing`、
`target_changed`、`stale_screenshot`、`window_minimized`、`window_not_found`、`app_busy`、`ref_not_found`、
`ref_stale`、`secure_field`、`action_unsupported`、`duplicate_action`、`internal`。

- `invalid_args`：参数缺了或不对，不认识的方法也是它。
- `target_changed`：`expect` 里的进程号已经不在了、换成了别的 App；或者 `ref` 指的控件不在这个进程里、不在 `expect`
  的那个窗口里。动手前和 `resolve` 时对不上，一律拒绝。
- `stale_screenshot`：像素坐标和截图时窗口的位置对不上。第 1 层没有像素输入，这一期回不到，留给第 2 层。

`click`：`{"clientId":"…","actionId":"…","expect":{…},"ref":"e7","button":"left"}`

- 第 1 层只做左键单击：按顺序试 `AXPress`、`AXPick`、`AXConfirm`，都没有回 `action_unsupported`。
  `button` 不是 `left` 回 `action_unsupported`。
- 回 `{"ref":"e7","delivery":"ax","action":"press","verification":{"state":"verified"}}`。
- 禁用的控件不按（`action_unsupported`）。密码框不读不写（`secure_field`）。

`type`：`{"clientId":"…","actionId":"…","expect":{…},"ref":"e9","text":"…","replace":true}`

- 必须带 `ref`，且这个控件是文本类输入框。不带 `ref` 回 `invalid_args`。
- `text` 为空只在 `replace` 为真时收下，那是清空输入框。为假回 `invalid_args`：对着选区写空串不是「什么都不写」，
  是把选中的内容删掉。
- 值直接写进控件：`replace` 为真写 `kAXValue`；为假写 `kAXSelectedText`（写不进去时读出原值再写
  `kAXValue`）。不走键入。
- 回 `{"typed":5,"method":"ax_value","verification":{"state":"landed"}}`。`typed` 是字数，不是 UTF-16 的长度。`state` 是
  `landed`、`failed`、`unverifiable` 三种：写之前读一次控件的值，写之后再读同一个控件，变了是 `landed`，没变是 `failed`，
  读不到是 `unverifiable`（不算失败）。

`set`：`{"clientId":"…","actionId":"…","expect":{…},"ref":"e3","value":…}`。写 `kAXValue`，回法和校验同 `type`。

`key`：`{"clientId":"…","actionId":"…","expect":{…},"combo":"cmd+s"}`

- `combo` 用 xdotool 的写法：`cmd|command|meta|super`、`ctrl|control`、`shift`、`opt|option|alt`、`fn`。
- 第 1 层只走菜单：在 App 的菜单栏里找一个可用的、快捷键和 `combo` 相同的菜单项，直接 `AXPress`。
  回 `{"delivery":"menu_ax_press","menuPath":["File","Save"]}`。找不到回 `{"delivery":"suppressed"}`，不算错误。
- 菜单命令落在 App 的主窗口上。`expect` 带了 `windowId` 时，这个窗口必须正是该 App 现在的主窗口或焦点窗口，
  不是就回 `target_changed`：否则按的是一份没人看过的文档。多窗口的 App 里，主窗口最小化或在别的桌面上时，这个动作会被拒。
- 危险组合回 `key_blocked`：退出、注销、锁屏、关机、强制退出这一类（名单在核心的 `BlockedTargets`）。

`scroll`：`{"clientId":"…","actionId":"…","expect":{…},"ref":"e5","direction":"down","pages":1}`

- `direction` 是 `up`、`down`、`left`、`right`；`pages` 默认 1，上限 20。
- 所有翻页一共最多 15 秒。App 回得慢、没翻完时不再翻，回 `internal`，话里说翻了几页。这是助手答过了（不是没回音），
  所以下一次同样的调用是新的动作，不会被当成重放。
- 只用控件自己的 `AXScrollUpByPage` 一类动作，没有回 `action_unsupported`。
- 控件列着这个动作、App 按下去却不认，也是 `action_unsupported`。TextEdit 就是这样（macOS 15.8 上见过）：
  滚动区列着四个翻页动作，按哪个都回不支持。滚动条上的按钮（`AXIncrementPage`、`AXDecrementPage`，文档长过
  一页时才出现在树里）是能按的控件，`click` 按得动，一按是一页。
- 回法和 `click` 同形：`{"ref":"e5","delivery":"ax","action":"AXScrollDownByPage","verification":{"state":"…"}}`。

校验（`click` 和 `scroll`）：动作前取一次树的指纹，动作后等到画面变了或 600 毫秒用完，再取一次。变了是
`verified`，没变是 `suspected_noop`，读不到是 `unverifiable`。指纹是树的，不是像素的：超过 1200 个控件的大窗口读不完，
一律 `unverifiable`。

### `pause`、`resume`、`shutdown`

- `pause`：`{"reason":"user"}`，回 `{"paused":true}`。之后所有动作类请求回 `paused`。
- `resume`：`{}`，回 `{"paused":false}`。暂停状态归主机：helper 重启后主机握手完就重发。
- `shutdown`：回 `{}` 然后以 0 退出。恢复它改过的无障碍开关。

## 动作日志

`--data-dir` 下的 `actions.jsonl`，只追加。动手前先写一行开始，做完再写一行结束（带结果摘要，不含截图）。
收到重复的 `actionId` 时不再执行：上一次有结果就回上一次的结果（外加 `"replayed":true`），没有结果回
`duplicate_action`，意思是上一次做没做成不知道，没有重复执行。

## 硬规矩

写在 helper 里，主机改不了：

- 禁区名单（`BlockedTargets`）：系统设置、锁屏和登录窗口、授权对话框、钥匙串提示、密码管理器、Dock、启动台、
  通知中心、控制中心、Spotlight、屏保，还有 Yuki 自己和这个 helper。`resolve`、`state`、`launch` 和所有动作都查。
  Yuki 自己在名单里，是因为批准某个 App 的卡片、放宽规矩的设置页和守着它们的四位码都画在它的窗口上。
- 这道闸防的是模型的失误和只会调工具的注入，不是蓄意的本机进程，也管不到被批准的 App 自己能做什么：终端、
  带终端的编辑器、能跑脚本的工具，智能体在里面能做的事和它自己的 shell 一样多。批准之前看清楚是哪个 App。
- 锁屏、或这个会话不在控制台上：拒绝一切。
- 暂停中：拒绝一切动作。
- 密码框不读不写。
- 同一个 App（按 pid）同时只许一个 `clientId` 操作，别的调用方回 `app_busy`。闲置 120 秒后释放。
- 编号失效时不重新绑定，回 `ref_stale`，让模型重读状态。

## 超时

主机对每个请求等 30 秒，`state` 等 45 秒。helper 里取树、截图各有看门狗，不让一次调用卡死整个进程：读树连着读空后的
重读一共 20 秒；截图 15 秒没回来请求先放弃，`state` 回没有截图的树；一次滚动的翻页一共 15 秒，没翻完就停下来说翻了几页。
系统的那次调用本身还在跑，超过 45 秒进程以 75 退出，主机重拉。
