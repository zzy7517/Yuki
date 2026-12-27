<p align="center">
  <img src="apps/client/assets/Yuki-Logo.png" width="80" height="80" alt="Yuki">
</p>

<h1 align="center">Yuki</h1>

<p align="center">在电脑和手机上管理多个 AI 编码智能体。</p>

<p align="center">
  <a href="https://github.com/zzy7517/Yuki/releases"><strong>下载</strong></a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#手机配对">手机配对</a> ·
  <a href="#文档">文档</a> ·
  <a href="#开发">开发</a>
</p>

![Yuki 桌面端主界面，左侧是任务和子智能体，中央是 Leader 对话，右侧是任务队列，底部显示订阅用量](docs/images/yuki-desktop.png)

在电脑上把需求交给全局 Leader，让它安排不同的 Worker 在本机或 SSH 主机上改代码、跑测试。离开电脑后，你可以用手机查看进度、回答提问和验收任务。

## 核心功能

- **跨项目协作**。Leader 拆分和分派任务，多个 Worker 可以并行执行。侧栏按项目或任务分组，展开任务就能看到子智能体的进度。
- **独立工作区**。所选目录全是 Git 仓库时，Yuki 用 Git worktree 或 LayerFS 隔离各个任务的改动。只要有一个非 Git 目录，整项任务就会在原目录执行。
- **SSH 远程执行**。Worker 直接使用远端的开发环境。断开连接后任务继续运行，重连后可以查看期间的输出。
- **代码审阅**。在差异中按行批注，把意见发回给 Worker。打开终端运行测试，或在内嵌浏览器里检查页面。
- **交互式产物**。通过 Generative UI 在聊天中操作图表。将图表、文档或 HTML 页面保存为产物（Artifacts），随时查看历史版本。
- **记忆与检索**。长期记忆保存个人偏好和项目决定，历史日志索引帮你找回消息、工具调用和任务记录。两项都可单独开启。
- **订阅用量**。底栏显示本机和在线 SSH 主机的订阅配额与重置时间。在「设置 → 用量」按模型查看用量和费用。
- **电脑操作**。主机在 Mac 上时，Worker 和普通聊天里的智能体可以操作这台 Mac 上的 App。默认每换一个 App 先问你，放开任何一条规矩都要在电脑上输入 Yuki 显示的确认码，手机和网页端只能拒绝。

## 快速开始

在电脑上准备 Git，安装并登录 Claude Code、Codex 或 Antigravity 中的一个。然后打开 macOS 应用，或从源码启动网页端。

> **只在可信的账号和仓库里运行。** Worker 默认以执行账号的权限运行命令。工作区隔离不限制进程访问其他目录、凭据或网络。模型调用可能产生费用。

### macOS 桌面端

从 [GitHub Releases](https://github.com/zzy7517/Yuki/releases) 下载 macOS 通用 ZIP，解压后打开 `Yuki.app`。应用内置 Yuki 主机（Host），会自动启动或连接本机服务。

文件名以 `-adhoc.zip` 结尾的是临时签名试用包，未经 Apple 公证，可能被 macOS 拦截。

### 从源码启动网页端

准备 Node.js 24、pnpm 12.21.0、`curl` 和 `tar`。

```sh
git clone https://github.com/zzy7517/Yuki.git
cd Yuki
pnpm install --frozen-lockfile
pnpm build:web
pnpm start
```

打开 <http://127.0.0.1:8788>。保持终端运行，按 Ctrl+C 停止主机。

### 第一个任务

1. 在首页选择已登录的运行方式作为全局 Leader。
2. 在「项目」里点「添加项目」，选择一个已有提交的 Git 仓库。
3. 回到首页，把下面的项目名换成你的项目，发给 Leader。

   > 请在「我的项目」中派一个 Worker，找出启动开发环境和运行测试的命令，附上对应的文件路径。只读检查，不要修改文件。

4. 确认任务草稿后，在侧栏打开任务查看执行记录。需要补充信息时，在「收件箱」回复。核对汇报后，把任务改为「已完成」。

### 手机配对

从 [GitHub Releases](https://github.com/zzy7517/Yuki/releases) 下载并安装 Android APK。让手机和电脑连接同一 Wi-Fi，在电脑端打开「设置 → 手机远程连接」，点击「开启并生成二维码」，用 Yuki 手机端扫码。

## 支持的运行方式

| 用途              | 运行方式                                                                    |
| ----------------- | --------------------------------------------------------------------------- |
| 全局 Leader       | Claude Code、Codex、Antigravity                                             |
| Worker 和普通聊天 | 除以上三种外，还可选 Cursor、Mistral Vibe、OpenCode、Pi 和自定义 `acp.*` 等 |

在「设置 → 运行方式」查看每台机器的可用选项。只有支持 Yuki 任务工具的运行方式才能用于 Worker。Mistral Vibe 需要 `vibe-acp`，SSH 远端程序不含 Pi。

## 文档

- [任务与工作区隔离](docs/subsystems/tasks.md) · [文件与差异](docs/workspace/README.md) · [产物](docs/subsystems/artifacts.md)
- [SSH 主机](docs/subsystems/ssh-hosts.md) · [定时任务](docs/subsystems/schedules.md) · [记忆](docs/subsystems/memory.md)
- [电脑操作](docs/subsystems/computer-use.md) · [客户端能力](docs/subsystems/client-capabilities.md) · [架构决策](docs/adr/README.md)

### 更新

「设置 → 更新」作用于当前连接的主机。更新前核对主机地址，更新后查看「上次更新」和运行提交。仅更新主机不会替换 [macOS 应用](docs/mac-updates.md)。

## 开发

安装依赖后，在仓库根目录开两个终端，各运行一条命令。

```sh
pnpm dev --allow-origin http://127.0.0.1:3000
pnpm dev:client
```

打开 <http://127.0.0.1:3000/?host=http://127.0.0.1:8788>。用 `pnpm run check` 运行提交检查。详见[开发说明](docs/development.md)和[子系统设计参考](docs/subsystems/README.md)。

## 许可与致谢

Yuki 使用 [Apache-2.0](LICENSE) 许可，第三方代码与资源保留各自的许可。

- Yuki 使用了 [eta](https://github.com/0xfe-project/eta)（[MIT](scripts/vendor/eta-LICENSE)）、[Orca](https://github.com/stablyai/orca)（[MIT](scripts/vendor/orca-LICENSE)）和 [Paseo](https://github.com/getpaseo/paseo)（[Apache-2.0](packages/client-contracts/src/places/LICENSE)）的部分代码。
- 感谢 [oar](https://github.com/botiverse/oar) 提供会话运行支持、[nsh](https://github.com/longbridge/nsh) 提供多端客户端框架，以及 [Multica](https://github.com/multica-ai/multica) 和 [Magpie](https://github.com/yetone/magpie) 提供设计灵感。
- [Tone UI](https://github.com/realchendahuang/tonenote)（© 2026 ToneNote Contributors）、[角色模板](https://github.com/unicodef1wn/grokbot-field-notes)（© 2026 unicodef1wn）和[价格数据](https://models.dev)（© 2025 models.dev）适用相同的 [MIT 许可条款](scripts/vendor/eta-LICENSE#L5-L21)。
- [全局 ADHD 模式](docs/subsystems/sessions.md#全局回复风格)改编自 [i-have-adhd](https://github.com/ayghri/i-have-adhd/blob/main/skills/i-have-adhd/SKILL.md)（© 2026 Ayoub Ghriss），适用 [MIT 许可条款](scripts/vendor/eta-LICENSE#L5-L21)。
- 内嵌字体 Inter、Instrument Sans 与 IBM Plex Mono 使用 SIL OFL 1.1。商标归各自所有者所有。
