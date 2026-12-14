# Cursor CLI 有没有变成 Grok CLI

调研日期：2026-12-10。每条结论都对着当天打开的官方页面或安装脚本。抓取失败的地址写在文末，不拿它们当依据。

这台 Linux 机器上的现象只当作本地证据：2026-12-10 17:52，`~/.local/bin` 里的 `cursor-agent`、`agent`、`grok` 被改成指向 `~/.grok/bin/agent-host`；`agent-host` 再指向 `../downloads/agent-host-2.0.15-linux-x86_64`；`cursor-agent --version` 打出 `grok 2.0.15 (f5c6f2a85b5a, public 1.0.106) [unified]`；`~/.local/share/cursor-agent/versions/` 里仍有 `2026.12.10-878bda3` 等旧构建；用 `cursor-agent` 这个名字启动时，提示未登录，并提到 `grok login --device-code` 和 `XAI_API_KEY`。

## 结论

2026-11-30，官方把 Grok 的终端界面和 Cursor 升级后的 agent harness 收成一个 CLI，版本线是 Grok Build 2.0。从旧的 Cursor CLI 切过去的公开命令是 `cursor-agent update --channel grok`。Cursor 的 CLI 文档 URL 现在跳到 Grok 文档，[cursor.com/cli](https://cursor.com/cli) 上写的安装命令也是 xAI 的 unified 安装脚本。

这台机器打出的 `grok 2.0.15` 是 xAI unified 频道当天的 `agent-host`，不是日期版本号那种 Cursor CLI 包把自己改名了。`https://cursor.com/install` 当天仍安装并自称 `Cursor CLI 2026.12.10-878bda3`，把 `agent` 和 `cursor-agent` 链到 `~/.local/share/cursor-agent/versions/`。版本目录还在、命令名却指向 `~/.grok`，符合 Grok 这一侧改写了 PATH 上的名字、没有删掉旧的 Cursor 构建。

## 有没有 2026 年的官方宣布

有。CLI 合并写在 Grok Build 的更新说明里，同一天论坛的 Announcements 也发了品牌合并。Cursor 自己的 changelog 正文没有另写一篇「CLI 二进制已替换」。

[Grok Build changelog](https://grok.com/product/build/changelog) 在 **2026-11-30** 的 **Grok Build 2.0.5** 写着：

> Grok Build 2.0 unifies the Grok Build terminal interface with Cursor's upgraded agent harness, bringing third-party models, JavaScript workflows, agent messaging, and Remote Control into one CLI

同一条还写了切换命令：旧 Grok CLI 用 `grok update --channel unified`，旧 Cursor CLI 用 `cursor-agent update --channel grok`，设置、MCP、skills、hooks 和 sessions 保留。同一天还有 **Grok Build 1.0.96** 和 **1.0.95**，所以 2.0 和 1.0 是两条版本线，不是把 1.0 的版本号改掉。

[The new Grok Build CLI](https://docs.grok.com/build/whats-new)（页面写 Last updated December 9, 2026）第一段说，新 CLI 把 Grok CLI 和 `agent` CLI 合在一起，保留 Grok 的终端界面，下面换上新的 agent harness。更新方式：

| 原来用的 | 命令 |
| --- | --- |
| 旧 Grok CLI | `grok update --channel unified` |
| 旧 `agent` CLI | `cursor-agent update --channel grok` |

同一页的 FAQ：`grok --version` 的版本号以 `2.` 开头，就是这条新 CLI。退回旧 `agent` CLI 的命令是 `cursor-agent update --channel cursor`。

[论坛 Announcements](https://forum.cursor.com/t/cursor-is-now-grok-build/179623) 里，显示名为 Colin 的帖子时间是 November 30, 2026, 6:38pm，标题是 “Cursor is now Grok Build”。帖子说当天把 SpaceXSI 和 Cursor 的编码产品收在 Grok Build 这个名字下；Grok Build TUI 保持原来的终端界面，下面换成 Cursor 的 agent harness；从 Cursor CLI 过来会多出第三方模型等能力；并写明调用 `agent` 的命令行和 API 自动化可以继续按原样用。这次抓到的正文没有给出 Colin 的职务，也没有写 `cursor-agent --version` 会变成 `grok 2.0.15`。

[cursor.com/changelog](https://cursor.com/changelog) 页头有一条 “Cursor is now Grok Build”，链到 `https://grok.com/product/build`。当天用 curl 打开这个产品页得到 HTTP 403，所以这里不引用该页正文。changelog 正文里读到的最新一篇是 **2026-12-07** 的 “Multiplayer Agents Everywhere you Work”，讲的是 Slack / Teams 里的 `@Build` 和 Grok Build，没有宣布 CLI 二进制被替换。更早的 [2026-01-08 CLI changelog](https://cursor.com/changelog/cli-jan-08-2026) 写的是另一件事：`agent` 成为 Cursor CLI 的主入口，`cursor-agent` 留下当兼容别名。

## 现在的 Cursor CLI 安装仍怎么称呼自己

两套入口同时活着。

文档 URL 已经让给 Grok。当天 curl 看到的是 Cursor 自己返回的 HTTP 308：

| 请求 | Location |
| --- | --- |
| `https://cursor.com/docs/cli/installation` | `https://docs.grok.com/build/overview#install` |
| `https://cursor.com/docs/cli/overview` | `https://docs.grok.com/build/overview` |
| `https://cursor.com/cn/docs/cli/installation` | `https://docs.grok.com/build/overview` |
| `https://cursor.com/docs/cli/reference` | `https://docs.grok.com/build/overview` |
| `https://cursor.com/docs/cli/headless` | `https://docs.grok.com/build/cli/headless-scripting` |

[Terminal UI 概览](https://docs.grok.com/build/overview) 把这个终端产品叫成 `grok` 命令，安装命令是 `curl -fsSL https://x.ai/cli/unified/install.sh | bash`。[cursor.com/cli](https://cursor.com/cli) 的页面正文里也是这一条，没有 `cursor.com/install`。

安装脚本还是 Cursor CLI。[https://cursor.com/install](https://cursor.com/install) 当天的脚本会打印：

```text
Installing Cursor CLI 2026.12.10-878bda3...
```

它从 `https://downloads.cursor.com/lab/2026.12.10-878bda3/${OS}/${ARCH}/agent-cli-package.tar.gz` 下载，解到 `~/.local/share/cursor-agent/versions/2026.12.10-878bda3`，然后删掉并重建两个链接：

```bash
# agent is the primary command; cursor-agent is the legacy name
ln -s ~/.local/share/cursor-agent/versions/2026.12.10-878bda3/cursor-agent ~/.local/bin/agent
ln -s ~/.local/share/cursor-agent/versions/2026.12.10-878bda3/cursor-agent ~/.local/bin/cursor-agent
```

成功时打印 `Cursor CLI 2026.12.10-878bda3 installed. Run 'agent' to get started.` 脚本没有把这两个名字链到 `~/.grok`。这次没有运行装出来的二进制，所以不能说 `cursor-agent --version` 的输出一定等于这句安装提示；安装器对外使用的名字和版本号就是上面这串日期版本。

这个日期版本 `2026.12.10-878bda3` 就是那台机器 `versions/` 里仍在的其中一个目录名。脚本不会在安装时清空整个 `versions/`，所以更早的 `2026.12.04-3564be9`、`2026.12.02-5c6ebdc`、`2026.12.01-2cce722` 留在磁盘上，和「当前安装器仍往这个目录放包」一致。这三串更早的版本号没有出现在当天读到的 changelog 里。

[Worker command reference](https://docs.grok.com/build/agents-window/cloud-agent/self-hosted/worker-reference)（Last updated November 23, 2026）仍教人用 `curl https://cursor.com/install -fsS | bash`，并写安装器会给同一个程序两个名字，`cursor-agent` 和 `agent`，放在 `~/.local/bin`，包来自 `downloads.cursor.com`。检查命令是 `cursor-agent --version`。这篇比 11 月 30 日的合并说明更早，和仍在发布的 `cursor.com/install` 对得上，也和已经跳走的 CLI 文档不是同一套入口。

公开仓库 [github.com/cursor/cursor](https://github.com/cursor/cursor) 当天的根目录只有 `.github`、`README.md`、`SECURITY.md`，README 把下载指到 cursor.com。在这个仓库里搜索 `cursor-agent` 没有命中。CLI 安装脚本的正文在 `https://cursor.com/install`，不在这个仓库里。

## Grok 安装器装什么，会不会占 `agent` 和 `cursor-agent`

会占 `agent`。`cursor-agent` 只在这个名字还空着的时候创建。已有的 `cursor-agent` 链接，当前这份 shell 安装脚本不覆盖。

[https://x.ai/cli/unified/install.sh](https://x.ai/cli/unified/install.sh) 的文件头写明它安装 unified build：二进制是 `agent-host`，放在 `$GROK_HOME/downloads/agent-host-<version>-<platform>`，再由 `$GROK_HOME/bin/agent-host` 用相对链接 `../downloads/...` 指过去。`$GROK_HOME` 默认是 `~/.grok`。`grok`、`agent`、`gork` 再指到这个 `agent-host`。然后把 `~/.local/bin` 里的 `agent-host`、`grok`、`agent`、`gork` 链过去；`gork` 只在名字空着或已经是它自己的链接时才占。

同一段写明两条例外：

- Cursor CLI 的 `grok-switch.json` 若读出来是 schema 1 且 state 为 `pending` 或 `active`，就不改 `grok`、`agent`、`gork`，也不写 `config.toml`。记录的位置是 `$CURSOR_CONFIG_DIR/grok-switch.json`，否则 `$XDG_CONFIG_HOME/cursor/grok-switch.json`，再否则 `~/.cursor/grok-switch.json`。
- 没有这份 switch 时，只有 `~/.local/bin/cursor-agent` 还不存在，才执行 `ln -s agent-host`。注释写的是：Cursor 编辑器的 `cursor agent` 会去跑 `cursor-agent`，这个构建会应答这个名字；只占用空名字。

脚本里对应的判断是：`cursor-agent` 既不是已有文件也不是已有链接时才创建；`grok`、`agent`、`gork` 则会先在 `~/.grok/bin` 里链到 `agent-host`，再把 `~/.local/bin` 里的同名命令链到 `~/.grok/bin` 里的那一个。因此当前脚本留下的第一跳是：

| 路径 | 第一跳 |
| --- | --- |
| `~/.grok/bin/agent-host` | `../downloads/agent-host-<version>-<platform>` |
| `~/.grok/bin/grok`、`agent`、`gork` | 同目录的 `agent-host` |
| `~/.local/bin/agent-host` | `~/.grok/bin/agent-host` |
| `~/.local/bin/grok`、`agent` | `~/.grok/bin/grok`、`~/.grok/bin/agent` |
| `~/.local/bin/cursor-agent` | 相对名 `agent-host`，而且仅当这个名字原本空着 |

changelog 的 **2026-12-03 / Grok Build 2.0.9** 用一句话记了同一件事：Grok Build 2.0 的安装器在 `cursor-agent` 这个名字空着时创建它。

若 switch 记录把名字留给了 Cursor，脚本打印的是：Grok 已安装，但把 `grok` 和 `agent` 留给已经切换过的 Cursor CLI，并且没有链 `gork`；要拿回来就运行 `cursor-agent update --channel cursor`，或者在 Cursor CLI 已经不在时删掉 `grok-switch.json`。

Cursor 的安装脚本也认识这份记录。它在链好自己的 `agent` 和 `cursor-agent` 之后，如果 `grok-switch.json` 存在，会再跑一次 `~/.local/bin/cursor-agent --version`。旁边的注释是：留下的记录由下一次 `cursor-agent` 启动结束。它没有把链接改去 `~/.grok`。

## `grok 2.0.15`、`agent-host`、`[unified]` 属于谁

属于 xAI 的 Grok unified 构建，不属于 Cursor 那个日期版本包。

当天这几个 URL 的结果：

| URL | 结果 |
| --- | --- |
| `https://x.ai/cli/unified/latest` | 正文是 `2.0.15` |
| `https://x.ai/cli/unified-alpha/latest` | 正文是 `2.0.19` |
| `https://x.ai/cli/unified/agent-host-2.0.15-linux-x86_64.sha256` | HTTP 200，文件名就是 `agent-host-2.0.15-linux-x86_64` |
| `https://x.ai/cli/unified/agent-host-2.0.15-linux-x86_64` | HTTP 200 |
| `https://x.ai/cli/latest`、`https://x.ai/cli/unified/changelog`、`https://x.ai/cli/unified/2.0.15` | HTTP 404 |

安装脚本把对象名拼成 `agent-host-${version}-${platform}`，并要求这个二进制的 `--version` 第一行第二个字段等于所装版本。注释写的版本行形状是 `grok X.Y.Z (<commit>)`，或者构建号和公开版本号分开时的 `grok X.Y.Z (<commit>, public <version>)`。这和观察到的 `grok 2.0.15 (f5c6f2a85b5a, public 1.0.106)` 是同一种形状。`f5c6f2a85b5a` 和 `public 1.0.106` 没有出现在当天读到的 changelog 或文档正文里。

`[unified]` 这四个括号字符也没有在安装脚本的版本行注释里出现。脚本把 stable 频道写成 feed `unified`、配置里的 `channel = "unified"`。changelog 2.0.5 把这条 CLI 叫 unified。whats-new 的 FAQ 用「版本号以 `2.` 开头」判断是不是新 CLI，不用 `[unified]` 这个后缀。

changelog 页上 2026 年 12 月列出的最新一条是 **12 月 5 日的 Grok Build 2.0.13**。页面上没有 2.0.14 或 2.0.15 的条目。2.0.15 的身份来自当天的 `latest` 指针和已发布的 `agent-host-2.0.15-linux-x86_64`，不是来自一条写了发布日期的说明。

Cursor 包的版本号形状是 `2026.12.10-878bda3` 这种日期加 git 短哈希，目录在 `~/.local/share/cursor-agent/versions/`。它和 `agent-host-2.0.15-linux-x86_64` 不是同一个发布物。

## 这台机器的现象是否就是 Grok 改写了命令名

是。命令名指向 Grok 的 `agent-host`，Cursor 的版本目录留在原地。公开材料没有写会删除 `~/.local/share/cursor-agent/versions/`。

和安装器逐项对得上的部分：

- `~/.grok/bin/agent-host` → `../downloads/agent-host-2.0.15-linux-x86_64` 就是脚本写下的相对链接，版本号就是当天 `https://x.ai/cli/unified/latest` 的内容。
- `cursor-agent --version` 以 `grok 2.0.15` 开头，符合脚本对这个二进制的版本行要求，也符合 whats-new 里「`2.` 开头就是新 CLI」。
- 未登录时提到 `grok login` 和 `XAI_API_KEY`，用的是 Grok 文档里的产品名和变量名。概览页写的无浏览器登录是 `grok login --device-auth`，API key 是 `export XAI_API_KEY="xai-..."`。[CLI reference](https://docs.grok.com/build/cli/reference)（Last updated December 1, 2026）写 `--device-auth` 做的就是 device-code authentication。Worker 那篇旧文档写的则是 `cursor-agent login` 和 `CURSOR_API_KEY`。观察到的提示用了 `--device-code` 这个字面参数；当天读到的文档写的是 `--device-auth`，没有把 `--device-code` 列成参数名。提示语属于 Grok 这一侧，和 Cursor worker 文档里的 `CURSOR_API_KEY` 不是同一套。

和当前 shell 安装脚本的第一跳不完全相同的部分：

- 脚本让 `~/.local/bin/agent` 指到 `~/.grok/bin/agent`，再由后者指到 `agent-host`。`grok` 同样多一跳。若 `ls -l` 的第一跳已经是 `~/.grok/bin/agent-host`，那就比这份脚本更短。
- 脚本只在 `cursor-agent` 这个名字空着时创建它，第一跳是相对名 `agent-host`。它不会改写一条已经指向 Cursor 版本目录的 `cursor-agent`。changelog 2.0.9 也是 “when that name is free”。

会改写已经存在的 `cursor-agent` 的，是文档里的频道切换，不是这段「名字空着才链接」的逻辑。Worker 页写：用 `cursor-agent update --channel grok` 迁到 Grok Build TUI 之后，`agent`、`cursor-agent` 和 `grok` 都会指向新构建，`cursor-agent worker` 仍是同一个 worker；迁回用 `cursor-agent update --channel cursor`。这篇没有写出三个符号链接的字面目标。changelog 2.0.5 和 whats-new 也只写了这条命令，没有写 `ln` 的目标。因此 17:52 那一次究竟是 unified 安装脚本、`cursor-agent update --channel grok`，还是 `grok update --channel unified`，单靠公开页面分不出来。三者的共同结果都是：PATH 上的这些名字落到 Grok 的 unified 构建，而 `~/.local/share/cursor-agent/versions/` 仍可留下。

有一个方向可以排除。若最后成功跑完的是 `https://cursor.com/install`，脚本会删掉 `~/.local/bin/agent` 和 `~/.local/bin/cursor-agent`，再把它们链回 `versions/2026.12.10-878bda3/cursor-agent`。现在这三个名字都落在 `~/.grok/bin/agent-host` 上，最后改它们的是 Grok 这一侧。`versions/` 里同时还有当天这份 Cursor 构建，只说明 Cursor 安装器曾经把包放进去，不能说明最后一次改链接的也是它。

## 当天没有用上的页面

| URL | 结果 |
| --- | --- |
| `https://grok.com/product/build` | curl HTTP 403。cursor.com/changelog 的页头链到这里，正文未读 |
| `https://x.ai/news`、`https://x.ai/blog` | curl HTTP 403 |
| `https://docs.grok.com/build/changelog`、`https://docs.grok.com/changelog`、`https://docs.grok.com/build/cli/changelog` | HTTP 404。概览页实际链出的更新说明是 `https://grok.com/product/build/changelog` |
| `https://x.ai/cli/unified/changelog`、`https://x.ai/cli/unified/2.0.15` | HTTP 404 |

## 来源

- https://grok.com/product/build/changelog
- https://docs.grok.com/build/whats-new
- https://x.ai/cli/unified/install.sh
- https://x.ai/cli/unified/latest
- https://cursor.com/install
- https://cursor.com/cli
- https://cursor.com/docs/cli/installation （308 到 Grok 文档）
- https://docs.grok.com/build/overview
- https://docs.grok.com/build/cli/reference
- https://docs.grok.com/build/agents-window/cloud-agent/self-hosted/worker-reference
- https://forum.cursor.com/t/cursor-is-now-grok-build/179623
- https://cursor.com/changelog
- https://cursor.com/changelog/cli-jan-08-2026
- https://github.com/cursor/cursor
