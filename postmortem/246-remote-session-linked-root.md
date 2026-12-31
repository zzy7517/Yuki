# 246 远端数据目录链接到数据盘时聊天启动失败

2026-12-31 · 本地排查

## 发生了什么

Devbox 把 `~/.yuki-remote` 链接到私有数据盘。SSH 已连接，但发消息时 `session.start` 返回 `Refusing symbolic link on remote root directory`。

## 根因

部署和守护进程能使用这个目录。[会话启动](../native/server/remote_daemon_runtime.blood)读取运行配置时，拿到的仍是软链接路径。即使没有配置文件，根目录检查也会拒绝启动。

## 修复

[远端守护进程](../native/server/remote_daemon.blood)启动时解析根目录链接，核对目标目录的所有者和私有权限。配置、日志和会话状态使用同一个真实目录，桥接仍走原套接字地址。保留配置文件及账号子目录的防软链检查。

## 记住什么

[聊天回归](../apps/host/test/blood-remote-chat-exec.test.ts)覆盖软链接根目录下的远端回复、重连和执行。[路径测试](../native/server/ssh_w13_tests.blood)验证改指链接不会重定向配置写入，断链和普通文件目标会被拒绝。
