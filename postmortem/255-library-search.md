# 255 远端机器和代理网络下的 MCP 与技能搜索失败

2027-01-01 · 用户反馈

## 发生了什么

切到 SSH 机器后搜索失败。通过 HTTPS 代理搜索时，部分关键词只返回内置条目或空列表。

## 根因

客户端把公开目录查询和机器配置操作一起发给远端，远端只返回本机清单。主服务调用 curl 时又把代理 CONNECT 的响应头当成目录的响应头，缓存正文混入了源站状态行。

## 修复

[客户端](../apps/client/src/pages/settings/library/machine-library.tsx)向主服务搜索，用所选机器的清单判断是否已添加。[请求层](../native/server/library_engine.blood)排除代理握手响应头。两个目录更换缓存键，避免继续使用旧结果。

## 记住什么

[客户端测试](../apps/client/test/machine-library.test.tsx)在两台机器安装状态不同的情况下搜索。[主机测试](../native/server/w3c10_library_tests.blood)用离线脚本模拟两段响应，检查两个目录返回的条目数。
