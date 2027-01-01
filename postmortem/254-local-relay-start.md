# 254 手机配对显示 ws://null，开启后拿不到二维码

2027-01-01 · 用户反馈

## 发生了什么

升级后中转地址显示为 `ws://null`。新主机点击开启后也可能拿到一个没有服务监听的端口。

## 根因

旧主机把模式、地址和密钥存为 JSON 标量。原生主机按明文读取，把空值拼成了地址。未配置中转时又没有启动控制服务，端口探测结束就关闭了监听。另有一种时序会让界面用旧状态清掉新二维码。

## 修复

[主机](../native/server/host_boot.blood)启动回环控制服务，按需开启局域网监听。[设置服务](../native/server/domain_relay_devbox.blood)等待握手成功再保存地址。界面等待该地址的连接状态后展示二维码。

## 记住什么

[旧配置测试](../native/server/w3d1_boot_registry_tests.blood)直接写入原有存储格式。[冷启动测试](../apps/host/test/blood-w13-08-devbox-relay.test.ts)用手机协议兑换邀请，[界面测试](../apps/client/test/remote-access-settings.test.tsx)让连接状态晚于配对码到达。
