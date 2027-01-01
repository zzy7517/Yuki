# 253 两个窗口添加同名 ACP 会覆盖配置

2027-01-01 · #474 合入后验证

## 发生了什么

两个窗口用相同 ID 测试后先后保存，后者能改写前者的启动命令，使用原 ID 的智能体也会跟着换程序。

## 根因

界面只检查已加载的列表。测试不会预留 ID，保存又与编辑共用同一个写入操作。

## 修复

创建时带 `createOnly`。[本机](../native/server/domain_agents_connect.blood)在写事务内检查 ID，[远端](../native/server/remote_daemon_runtime.blood)在同一次请求内读配置、判重和保存。旧主机或守护进程不能确认支持时，客户端停止创建。

## 记住什么

唯一性由持有配置的一方保证。[本机测试](../native/server/w3b2_agents_profiles_tests.blood)验证第二次创建被拒绝，原模型仍可用。[远端测试](../native/server/w3b1b_remote_rt_tests.blood)还比对文件内容。
