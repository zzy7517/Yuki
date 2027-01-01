# 252 多种智能体的聊天正文等到结束才出现

2027-01-01 · 用户反馈

## 发生了什么

切换 Blood 后，Codex 等智能体工作时只显示状态，结束才出现正文。连续发两段再暂停，第二段也可能一直留在主机里。

## 根因

[客户端](../apps/client/src/pages/chat/conversation-policy.ts)只从有本轮起点的会话读取实时内容，忽略了 Blood 已推送的助手消息正文。[主机](../native/server/host_api_turns.blood)只在收到变化时检查节流期限。旧测试搜索整条时间线，用户提问就能命中。

## 修复

没有会话起点时展示工作中消息自身的内容，保留工具运行状态。轮询到期后发布积压的变化，沿用原有节流间隔。

## 记住什么

[主机测试](../apps/host/test/blood-remote-chat-exec.test.ts)按助手消息 ID 验证结束前的完整前缀。[界面测试](../apps/client/test/live-reply.test.tsx)检查同一条消息持续增长，结束后只留一份答案。
