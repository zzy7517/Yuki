# 桌面输入框首字回归（#135、#157、#180）

三种测试都从仓库根目录运行，使用独立测试引擎或全新浏览器上下文、假主机和合成文本。不要连接已有窗口。普通测试覆盖切换和键盘归属，平台测试覆盖模拟引擎没有的输入事件。

## 客户端自动测试

`pnpm test:client` 包括以下对照。

- 展开项目后从[侧栏任务行](inbox-navigation.test.tsx)进入，验证首键、重复点当前行和切换后续写。慢读取用例让两条测试任务的单键读取一直等着，发件箱扫描已经确认没有草稿。输入时没有等编辑器或主动聚焦。切回已有草稿时检查追加位置，发送后立刻输入，检查存储的文档和待发消息。
- [自由聊天和 Leader](leader-workspace.test.tsx)、[中央标签](center-tabs.test.tsx)使用无目标按键。文件、终端、临时会话和主会话各自保留内容。[待答问题](task-question.test.tsx)和[消息刷新](outbox.test.tsx)覆盖恢复草稿时的键盘归属和发送期间的下一条草稿。

## Mac 原生

```sh
pnpm --filter @yuki/client test:ime:macos
node scripts/nsh.mjs test test/inbox-navigation.test.tsx --filter 'desktop task input' --target macos --headless --release
```

[原生用例](.native/composer-ime.test.tsx)单独运行。`--headless` 让 AppKit 窗口留在桌面壁纸层下方，不弹到用户屏幕上。无界面的 `compose` 没有 AppKit 标记范围的起点。nsh 0.9.0 下，发送或退格清空「你」「你好」后预编辑「你好啊」，回车确认再按 b，只看到「好啊b」「啊b」。0.10.1 的 [RichEditor](https://github.com/longbridge/nsh/blob/v0.10.1/crates/nsh-base/src/rich_editor/view/controller.rs) 在组合开始时根据标记起点排除不可能仍在输入框里的前缀。这里通过 AppKit 合成标记文本，未操作系统输入法或候选窗。

## Chromium 输入法协议

[浏览器测试](task-ime.cjs)自动打包假主机入口和生产用的 [web-host.js](../web-host.js)。Playwright 直接拦截请求返回打包文件，无需启动服务器。用 `CHROMIUM` 指定本机 Chromium 或 Chrome 可执行文件，例如在 Mac 上运行以下命令。

```sh
CHROMIUM="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" pnpm --filter @yuki/client test:ime:web
```

Web 不报告 AppKit 的标记起点。#135 在 `compositionstart` 前确认已清空的隐藏输入框，能保护重新选词。直接提交可能只触发 `beforeinput` / `input`，原先收到完整三字却只显示、保存「啊」。测试同时走预编辑和直接提交，核对光标中间插入、确认不误发、刷新及两条任务各自的草稿。只有最后一组清空重输会显式点击编辑器。
