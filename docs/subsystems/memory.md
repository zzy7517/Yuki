# Leader 长期记忆

## 入口和范围

[设置 → 记忆](../../apps/client/src/pages/settings/memory.tsx) 只在主机同时提供 `conversations.setMemory`、`conversations.testMemory` 时显示。主机初始关闭，设置对连接到同一个 Yuki Host 的客户端生效。先选服务和配置，再开启。测试连接可以在关闭时单独执行，只发送固定样本。

[主机](../../apps/host/src/product.ts) 依据实际聊天、项目和回复者选择范围，客户端、Worker 和模型不能指定任意检索范围。

| 入口                                   | 可读取               | 加入整理队列             |
| -------------------------------------- | -------------------- | ------------------------ |
| 首页 Leader                            | 个人偏好             | 新的用户文字             |
| 项目主聊天，由项目 Leader 回复         | 个人偏好、本项目决定 | 新的用户文字，写入本项目 |
| 其他项目单聊和任务执行                 | 仅本项目             | 无                       |
| 普通私聊、旧话题、外部渠道、运行时命令 | 无                   | 无                       |

普通聊天从 [Engine](../../apps/host/src/conversations/engine.ts) 组装提示词时读取，任务在[发起新的一轮](../../apps/host/src/tasks/conversation.ts)时读取。已在运行的会话加入的补充消息不重新组装提示词。项目范围使用稳定的项目 ID，不跟随路径、模型或 SSH 机器。整理只处理文字，不送附件、工具输出、汇报、助手回复或历史聊天。超过 16000 字符、常见密钥格式和命令跳过。模式筛选无法保证识别所有秘密。

## 存储与传输

- [Mastra](../../apps/host/src/memory/mastra.ts) 按需加载。观察和反思共用所选 Claude Code 或 Codex 配置，复用其机器、模型、思考等级和登录，消耗该运行时的额度。每次使用独立的受限会话，不挂载 Yuki 工具，不继续用户的会话。SSH 配置会将待整理文字和同一范围的既有观察发送到该机器。结果存在 Yuki 主机数据目录的 `leader-memory.db`。本地存储不保证模型推理离线。
- [EverOS Cloud](../../apps/host/src/memory/provider.ts) 使用 v2 的 add、flush 和 search。API 密钥保存在主机数据目录的 `everos.key`，在支持 POSIX 权限的系统上文件权限为 0600。客户端只能读到是否已配置。开启后符合条件的用户消息和检索文字会发给云端。Worker 的检索用固定的项目约定查询，不直接上传任务描述。取回的记忆会随提示词送给实际回复的运行时。
- 提示中的记忆是历史资料，服从当前指令，不改变执行权限。已进入模型上下文的内容不会因关闭开关而从原生会话撤回。

## 后台处理和失败

[LeaderMemory](../../apps/host/src/memory/index.ts) 将来源消息 ID 和范围放入主机设置，重启后继续。整理前重新检查来源，已删除、已归档或不再属于同一范围的消息跳过。短时间内同一范围的消息合并成批，最多八条。SSH 离线时等待重连。其他失败在后台退避重试。EverOS 确认接收一批消息后，队列会记录待提炼的会话 ID，提炼失败重启后只重试 flush。检索最多等 2.5 秒，失败照常聊天。新决定进入记忆有延迟，重要操作仍以当前明确指令为准。

关闭后暂停队列，保留已有记忆。客户端更换整理配置、服务或密钥时关闭开关，需再次开启。切换服务或替换密钥会丢弃旧队列，既有记忆留在原服务。移除密钥不会删除云端数据。

## 验证

- `pnpm exec vitest run apps/host/test/leader-memory.test.ts`
- `pnpm exec vitest run apps/host/test/ssh-agents.test.ts -t "holds memory"`
- `pnpm test:client test/leader-memory.test.tsx --release`

使用临时数据目录、本地 libSQL、脚本化模型、模拟 SSH 和模拟云端响应。不验证真实模型的提炼质量或云端配额。
