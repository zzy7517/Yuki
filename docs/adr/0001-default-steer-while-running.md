# ADR-0001：群聊与任务聊天在运行中默认 steering

- 状态：Accepted
- 日期：2026-12-03
- 相关：任务 #19；对照 Multica（本机 `/data/test/multica`，不在本仓库）

## 背景

> **2026-12-17 的更新（[ADR-0004](0004-project-leader-shared-context.md)）。** 规则原样有效：插话、排队、停止都只在**同一条聊天**里。这一篇里的「群聊」现在读作「项目的聊天」；在它之上多了一条约束——同一个智能体在同一个项目里同一时刻只在一条聊天里工作，别的聊天不能给它发，也不替它排队。见 [接口说明 §4](../project-leader.md#4-发送互斥与恢复)。

人在智能体还在跑时继续说话，有两种送达方式：

- **steering（插话）**：把话送进当前这一轮，智能体在下一步边界读到，继续原来的任务。
- **queue（排队 / 本轮后再说）**：等当前轮结束，再开一轮（或并进下一轮的输入）。

Multica 产品内 Chat 与任务评论在可插话时**默认 steer**（偏好 `runningAgentReply` 默认 `"steer"`；Chat API 默认 `steer: true`，显式 Queue 才关掉）。Yuki 需要对齐这条产品预期，并写成约束，避免各入口各自选 `mode`。

## 决定

**群聊与任务聊天，在目标智能体有正在进行、且可插话的一轮时，默认 steering；排队是显式选择，不是默认。**

细则：

1. **群聊**
   - 对正在回复、且会话可 join 的成员，发送默认 `mode: "steer"`。
   - 用户显式选择「本轮结束后再发 / 排队」时才用 `mode: "queue"`。
   - 插不进去（轮次已结束、运行时拒收）时，退回为新的一轮回复，话不丢——主机已有这条退路（`conversations/engine.ts`）。

2. **任务聊天**（聊天入口和汇报边界见 [ADR-0002](0002-task-conversations.md)）
   - 任务聊天通过 `conversations.send` 发送。默认尝试插话，已汇报的轮次不再接收新输入。
   - 任务聊天可显式选择排队。看板内部投递和工具调用还支持 `queue`（本轮结束后在同一会话续跑）、`restart`（停掉当前运行，新会话从头开始）或 `record`（只留下，不唤醒）。
   - 没有运行、任务仍可做：评论唤醒执行者开续跑，不是「只记一笔」。`record` 除外。
   - 不可再做的状态（`backlog` / `done` / `cancelled`）只记录，不唤醒。

3. **不能 steer 时**（无进行中的轮、运行时不支持、带上当前路径无法随 steer 送达的附件等）退到排队或续跑；不得静默丢弃用户的话。

4. **默认可改入口**（若以后做设置）：只改变「未选手动选项时」的默认；单条消息发送前仍可改。缺省出厂值必须是 steer，与 Multica 一致。

## 不做

- 不为对齐而 vendor Multica 代码（许可证不允许）。
- 不把外部 IM 渠道群聊（若以后接入）自动当成默认 steer；渠道行为单独定 ADR。
- 不要求所有运行时都能插话；不支持时走第 3 条退路即可。

## 运行时是否真能插话（三条接入）

产品层一律**尝试** steer；主机能不能真正插进当前轮，看会话上有没有 `session.steer`（`apps/host/src/sessions/index.ts`：成员缺失则 `false`）。失败时群聊退成新回复，任务追问进入持久化的会话输入队列。

**先分清三层，勿把「Yuki 适配器没接线」说成「CLI / 协议不支持」。**

| 接入                                               | 产品 / CLI 是否支持 mid-turn 插话                                                                                                                                                                                                                                                                                                                             | Yuki 适配器现状                                                                                                                                                               |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **oar**（`defaultRuntimes`）                       | 视具体 CLI：Claude / Codex / Pi 等有原生 steer；Qwen 等没有。以会话是否暴露 `session.steer` 为准。                                                                                                                                                                                                                                                            | 已接线（有 `steer` 的运行时可用）。                                                                                                                                           |
| **cursor**（`cursor-cli.ts`）                      | **支持。** 交互 CLI：`Enter` 在安全边界把排队消息送进当前轮，再 `Enter` 才打断（[CLI changelog v2026.08.11](https://cursor.com/docs/cli/changelog)；[Agent overview](https://cursor.com/docs/agent/overview)）。Headless `--print`：无独立 stdin 插话通道，用 `postToolUse` / `postToolUseFailure` hook 的 `additional_context` 注入（Cursor ≥ 2026.10.14）。 | **已接线**（`cursor-hooks.ts`）：可装托管 hooks 时暴露 `session.steer`；cwd 已有非托管 `hooks.json`、版本过旧等装不上时省略 `steer`，退回 queue。                             |
| **mistral / vibe**（oar 的 `createVibeRuntime()`） | Vibe 的交互 CLI 能插话（原生是 `turn/steer`，[Work with the CLI](https://docs.mistral.ai/vibe/code/cli/work-with-cli)）；这里接的是它的 ACP 入口 `vibe-acp`，ACP 3.2.1 没有 `session/steer`，一轮进行中再发 `session/prompt` 答 -32603 "A turn is already running"。                                                                                          | **不暴露 `session.steer`**：本仓库不写 Vibe，用 oar 社区运行方式（`offer.ts`），其 `sessionCapabilities().steer === false`，忙轮发不进去，走第 3 条退路——本轮结束后再开一轮。 |

**结论：**

1. 交互 CLI 能插话——文档成立。
2. 本仓库写的适配器只有 Cursor（`cursor-hooks.ts`）：装得上托管 hooks 时暴露 `session.steer`，装不上时走第 3 条退路。Vibe 用 oar 的 `createVibeRuntime()`，不暴露 `session.steer`，一律走退路。
3. 不改变「默认尝试 steer、失败有退路」的产品约束。

## 后果

- 新的发送入口必须遵守本 ADR；代码评审时核对 `mode` / `#hand` 是否默认插话。
- 与 `docs/DESIGN.md` §1「用的时候要感到事情在自己手里」一致：纠偏不必先停再开。

## 现状（2026-12-03，运行时一行 2026-12-12 更正）

| 入口                                     | 约束要求                 | 现状                                                                                |
| ---------------------------------------- | ------------------------ | ----------------------------------------------------------------------------------- |
| 任务聊天                                 | 运行中默认 steer         | 已符合（`Engine.send` 与 `Engine.trySteer`）                                        |
| 群聊：插入到某条回复（`insert-message`） | steer                    | 已符合（`mode: "steer"`）                                                           |
| 群聊：主输入框发信（`composer-draft`）   | 默认 steer               | 已符合（`mode: "steer"`）                                                           |
| 主机 `conversations.send` 省略 `mode`    | 默认 steer               | 已符合（`mode !== "queue"` 即 join）                                                |
| 乐观 UI / 收件人提示                     | 不按排队猜位置；提示插话 | 已符合（`waitsForOf` 对 steer 返回空；文案「插话到当前这一轮」）                    |
| 各运行时都能 mid-turn 插话               | 不要求；失败有退路       | oar / Cursor hooks 能插话；Vibe（oar 的 `vibe-acp`）与装不上 hooks 的 Cursor 走退路 |

任务聊天和群聊都通过 `conversations.send` 显式传入 `mode: "queue"` 选择排队。看板的从头执行是独立操作。

## 依据摘录（Multica，只作对照）

- Chat：`packages/core/api/client.ts` → `steer: options?.queue !== true`
- 任务评论偏好：`packages/core/issues/stores/comment-composer-store.ts` → `runningAgentReply: "steer"`
- 文档：`apps/docs/content/docs/chat.zh.mdx`（渠道会话仍排队，产品内 Chat 默认可插话）
