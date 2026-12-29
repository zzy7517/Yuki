# N2 · Blood ACP 客户端扩展验证

2026-12-29，Linux x64，Blood 0.0.25，Node 24.22.3，SQLite 3.50.2。旧版 Linux 依[仓库要求](blood-n7-sqlite-acceptance.md)用 `YUKI_SQLITE_LIB` 指定支持产品迁移的动态库。验证入口为本机 Blood Broker 和同一 [AcpClient](../native/server/acp_client.blood) 的 `acp-run`。未切换默认后端或厂商运行时。

## 来源和边界

- 参考 [Core 0.4.0 中文契约](https://github.com/LodyAI/acp-extension-core/blob/9fc8d81d3bcda55a731d8ceea297b195f09b3109/README.zh.md)、[源码](https://github.com/LodyAI/acp-extension-core/tree/9fc8d81d3bcda55a731d8ceea297b195f09b3109/src)和[测试](https://github.com/LodyAI/acp-extension-core/tree/9fc8d81d3bcda55a731d8ceea297b195f09b3109/test)。接收校验按该版移植，保留 [MIT 许可及 Lody 署名](acp-core-LICENSE)。生产代码不加载 TypeScript Core。
- [acp-extension-codex 1.12.0](https://github.com/LodyAI/acp-extension-codex/tree/7ff0aa3f9a15c08204bab4625c16ae0c591300a8) 和 [acp-extension-claude 0.79.0](https://github.com/LodyAI/acp-extension-claude/tree/97bf87944c39be0c3755a7545a0fb19e861ef212) 均为 Apache-2.0。直接启动上游构建产物，未修改、复制或打包其实现。厂商协议、SDK、子代理事件生成和用量累计器由 Adapter 维护。
- [本机入口](../apps/host/src/local-daemon/index.ts) 选择 `acp` 或 `acp.<slug>`，设置 `YUKI_ACP_COMMAND` 为已安装的 Adapter 可执行路径，或设为 Node 路径并用 `YUKI_ACP_ARGS` 指定其 `dist/index.js`。环境参数按空白拆分，路径含空格时用启动选项 `acpArgs` 数组。Broker 直接创建一个 Agent 子进程。缺少命令、启动失败、隔离账号或 Leader 限权无法保证时拒绝，禁止换驱动重试。
- [标准层](../native/server/acp_protocol.blood) 仍负责 ACP 帧、会话、工具与审批。已合并重复的新建、恢复、文本 prompt 编码和单一 prompt 回包关联，移除按 Agent 名称推断能力。未通过全部验收的运行时保留既有路径，未新增 OAR 依赖。回退须先释放该会话，再恢复原入口或回退本提交。

## 线协议与驱动事件

[协商与通知](../native/server/acp_extensions.blood)按项匹配数字版本 1。双向指客户端与 Agent 均声明，单向默认由 Agent 声明。标准 ACP 不依赖这些声明。无版本的附加字段按各自结构读取，不据此开放控制。协议字段只在 ACP 边界解释。

[控制编码](../native/server/acp_controls.blood)复用 stdio 连接的 RPC ID 与待处理表。`driver.control` 接收 `sessionId`、`op` 和参数，Broker 用 `session.control` 的 `args`。控制返回的 `accepted` 仅表示请求已写入。异步结果按 `requestId` 投递至 `control_result`，含操作名、成功标志和成功时的结果。插话单独投递回执。生产 [Broker](../native/server/broker_driver.blood) 通过 `session.record` 保留驱动帧，T03 承担转录、提交和账本。

待处理控制请求上限为 256，15 秒到期。表单答复不占发起请求的名额。控制结果先按解码后的字段名脱敏，表单只投影问题和受支持的注解。插话与停止子代理通过 `session.controlResult` 通知 Host，按连接代次、会话、轮次、操作和请求号匹配。插话只有明确拒绝才转入队列，结果不明时不自动重发。旧目标回执不能覆盖较新的请求或快照。Core 0.4.0 的目标动作无法表达预算，`/goal --tokens` 在这个通道会明确报错。

| 声明或载体                                      | 调用、结果与归属                                                                                                                                                                                                                            | 验证                 |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 双向 subagentEvents                             | [事件校验](../native/server/acp_subagents.blood)接收 snapshot、progress、output，按 sessionId + runId 区分执行。断流发 subagent_lost，状态 unknown。过长快照保留状态与能力并标记 outputIncomplete，其他过长载荷标记 subagent_truncated      | Blood、差分          |
| subagents.lifecycle 与独立 list、cancel、output | listSubagents 返回 tasks，cancelSubagent 按 taskId 取消，subagentOutput 按 tail 取 output。运行中的取消还校验 turnId。tasks.background 和 scheduled 独立投影任务状态                                                                        | Blood、stdio         |
| steering                                        | request 发送 steerId 和内容块，prompt 发送 steer.id。保留 upstreamTurn、configPolicy。steer_receipt 区分 accepted、injected、failed 和 applied。仅匹配会话、活动轮和 ID 的 applied 进入 Fold。换轮、取消、接管清除旧关联                    | Blood、stdio、Broker |
| 标准 fork、forkAtTurn、worktreeProject          | open 的 forkNativeId 选择 session/fork，forkTurnId 和 originProjectPath 分别检查扩展，不能同时恢复。loadSession 优先，其次标准 session/resume                                                                                               | Blood、stdio         |
| sessionConfig、标准 plan_mode                   | 启动选项 configOptionValues 接受字符串和布尔值，显式 modelId 优先。Core 文档列出 sessionConfig，但该提交能力类型及两款实测 Agent 未声明，缺少 v1 声明时拒绝显式请求。planMode 仅按实际 boolean configOptions 开放，走标准 set_config_option | Blood、stdio         |
| goal                                            | 按 actions 和 promptActions、controlActions 的交集分别开放。prompt 的 goal 携带动作，独立 goal 请求接收快照或 null。Host 的 /goal 走已协商通道，goalRead 读已确认快照，session.goalUpdated 通知变化                                         | Blood、stdio、Broker |
| compaction、工具元数据                          | 标准工具生命周期附加 session_metadata，保留 context_compaction、retry、稳定 toolName、task。压缩状态不代表可主动压缩                                                                                                                        | Blood、stdio         |
| usage                                           | [计量](../native/server/acp_usage.blood)分离标准上下文读数、最近操作 operation_usage 和分 scope、model 的 modelUsage。usage_delta 按累计值求差，不再加 delta。输入缓存与推理分桶，未知费用省略，实际零保留。向 Fold 提供其要求的连续累计值  | Blood、差分、Broker  |
| rateLimits 与 query                             | rate_limits 整体替换窗口，保留同时间窗、钱包与空值。rateLimits 查询可指定当前会话、账号、模型                                                                                                                                               | Blood、stdio         |
| sessionActivity、双向 promptSuggestions         | session_activity 可在 prompt 外更新，退出归零。prompt_suggestion 区分文本、null 和失败，不推测来源轮，不自动发消息                                                                                                                          | Blood、stdio、差分   |
| sessionTitle、会话元数据                        | 标准标题配合 titleSource。session_metadata 保留 notice、phase、nativeTurnId 和目标状态。原生轮次不能替代 Host 轮次                                                                                                                          | Blood                |
| sessionHistory、sessionArchive                  | history 请求后从标准更新接收历史。archive、unarchive 使用已释放的原生 ID，保留 native 和 title-marker 模式                                                                                                                                  | stdio                |
| 客户端 elicitation.answerNotes 与标准表单       | [表单](../native/server/acp_input.blood)保留问题、预览、密文提示、时间、customAnswerFor 和独立 noteFor。app_request 走审批归属，answerInput 回 accept、decline 或 cancel。Host 映射现有 ChatAsk，多选和备注分别提交                         | stdio、正式 Host     |
| 双向 mcpApps                                    | 仅向已标注的 toolCallId 发送 loadApp、readAppResource、callAppTool，接收 app 及工具输入输出、contents、content。这里验证协议，不执行 HTML                                                                                                   | stdio                |

## 复现与结论

[Blood 单测](../native/server/acp_tests.blood)覆盖标准 Agent、单方声明、未知版本、乱序和分片、审批、超时、取消及回收。[stdio 套件](../apps/host/test/fixtures/acp-extensions/extensions.test.mjs)默认运行离线协议进程。差分测试把同一组子代理、建议与跨作用域用量帧交给 Core 校验器、累计器和 Blood。三项可选测试缺少对应环境变量时明确跳过。升级时按上述提交在临时目录用各仓库锁文件准备依赖并构建，重跑上游测试与下列命令。测试期间不下载依赖。

```bash
# 预设 CORE、CODEX、CLAUDE 为三个已构建的绝对目录，PATH 中已有锁定工具链。
tmp=$(mktemp -d)
mkdir -p "$tmp/home"
HOME="$tmp/home" TMPDIR="$tmp" XDG_CACHE_HOME="$tmp/cache" \
  ACP_CORE="$CORE/dist/index.js" ACP_CODEX="$CODEX/dist/index.js" \
  ACP_CLAUDE="$CLAUDE/dist/index.js" node scripts/native.mjs server:test
```

两款 Adapter 测试均实际启动原版 Node 进程，完成初始化、创建、文本流、结束与回收。仅 [厂商端](../apps/host/test/fixtures/acp-extensions/vendor.mjs)模拟 Codex App Server 和 Claude CLI，未连接账号、模型或 SSH。两者均声明建议、子代理事件、生命周期、后台任务、用量、额度查询、压缩、分叉与 request 插话，均未声明独立 list、cancel、output。Codex 声明 active、历史、工作树、MCP Apps 和目标双通道。Claude 声明 apply、标题、活跃状态和目标动作，但未声明目标传输，只接收快照。控制全矩阵使用[离线 Agent](../apps/host/test/fixtures/acp-extensions/agent.mjs)。

[Broker 接管](../apps/host/test/blood-broker-n1.test.ts)验证旧连接、迟到回执、目标读取和重接后重复用量。[正式 Host](../apps/host/test/blood-cp1-formal-host.test.ts)验证表单选择和独立备注，保留标准审批、取消与恢复。范围切换由上游两个累计器实例模拟。计量水位在存活的 ACP 连接上保留，尚未验证跨 Broker 进程持久化同一范围的历史重放。未验证 SSH 安装、真实厂商认证、受限 Leader、账号隔离和所有旧运行时等价性。界面渲染、自动处理表单时限与厂商部署不属于本次协议验证。
