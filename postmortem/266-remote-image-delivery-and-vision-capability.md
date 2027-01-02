# 266: 远端智能体收不到图片并提示不支持视觉，受限 Leader 与任务聊天同样丢图

2027-01-02 · 用户反馈

## 发生了什么

用户向远端 SSH 主机上的 Antigravity 智能体发送 `image.png` 后，智能体回复系统提示 `this runtime takes no images` 且看不到图片。同步复查整条链路还暴露四处同源缺口：本机不支持视觉的 ACP 运行时会因预判为支持而直接报错中断整轮；受限 Claude/Codex Leader 拒绝图片块；任务执行聊天的图片按对话目录查找始终报 `deleted`；大于约 3 MiB 的截图经 Base64 膨胀后会触发 4 MiB 线缆与 ACP 行上限。

## 根因

1. `native/server/host_api_turns.blood` 的 `api_run_reply_with_mem` 和 `api_run_task_with_mem` 在打开会话前组装提示词，把 `HostAttachmentTarget.takes_images` 硬编码为 `!is_remote`；远端会话始终被判为不支持视觉，同时 `api_start_acp_turn` 的 `.Remote` 分支显式拒绝非空 `images` 且 `api_remote_build_prompt_params`（`native/server/host_api_remote.blood`）漏传 `images`（尽管远端守护进程已在 `broker_rpc_session_control.blood` 解析 `args.images`）。
2. `native/server/leader_acp.blood` 的 `leader_start` 未声明 `promptCapabilities.image: true`，`LeaderPeer.prompt` 仅允许单个文本块。
3. `conversations.attach` 与 `conversations.send` 将任务执行聊天附件存在 `attachments/task-<task_id>/`，但 `native/server/host_api_prompt.blood` 三处聊天提示词组装（`host_build_briefing`、`host_build_message_handoff`、`host_compose_chat_turn_prompt`）硬编码按对话目录查找；此外历史背景行将 `bg_target.takes_images` 设为 `false`，在支持视觉的运行时上也会误写 `this runtime takes no images`，且远端上传漏传 `ssh_env`。
4. 附件上限为 20 MiB，但 Broker/远端线缆帧（`WIRE_MAX_PAYLOAD_BYTES`）与 ACP 行帧（`ACP_MAX_LINE_BYTES`）均为 4 MiB，大截图 Base64 内联会超限失败。

## 修复

1. 将聊天与任务提示词组装延后到 `api_start_acp_turn` 打开或复用会话之后，以协商后的权威结果 `sess.engine.capabilities.images == .Some(true)` 驱动 `takes_images`；移除 `.Remote` 对图片的硬拒绝并在 `api_remote_build_prompt_params` 转发 `images`。
2. 在 `leader_acp.blood` 声明 `promptCapabilities.image: true`，按 Claude `stream-json` Base64 `image` 块与 Codex `app-server` `ImageUserInput` `data:` URL 编码多模态块。
3. 新增 `host_attachment_owner_for_conv` 统一解析任务聊天的 `.Task` 归属；在 `HostAttachmentTarget` 增加 `include_image_blocks` 使背景历史保留 `open it at <path>` 而不编码旧图字节；远端上传改用 `ssh_put_bytes_env` 透传 `ssh_env`。
4. `AcpImageBlock` 保留已落盘 `path`，超 2.5 MiB 内联阈值时通过 `{ mimeType, path }` 经由 `broker_parse_prompt_images` 在执行机读取编码，并将出站与 Leader 的 `session/prompt` 行上限提升至 `ACP_MAX_PROMPT_LINE_BYTES`（64 MiB）。回归见 `native/server/w3d2_turn_assembly_tests.blood` 与 `native/server/leader_acp.blood`。

## 记住什么

1. 视觉等协商能力绝不在握手前按本机/远端猜测：先打开或复用会话，再按权威 `capabilities.images` 组装附件与提示词。
2. 跨边界传输要对照整条链路核对两端：附件写入归属、远端推送环境、线缆帧上限、远端解析与上游 CLI 协议须逐段实测并保持单一来源。
