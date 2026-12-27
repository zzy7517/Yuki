# 097 远端包把 dirname 改成了未定义的变量

2026-12-27 · PR #424 本地回归

## 发生了什么

SSH 握手停在部署，部分目录操作只能走降级路径。构建和打印许可证都成功。直接从本次构建的文件启动守护进程，加载 MCP 桥接模块时抛出 `ReferenceError: __yukiImportMetaDirname is not defined`。

## 根因

[远端打包脚本](../scripts/remote.mjs)用字符串替换适配 CommonJS。MCP 桥接模块开始使用 Node 的 `import.meta.dirname` 后，替换规则只命中了前缀 `import.meta.dir`，留下了多余的 `name`。普通字符串中出现的示例也会被误改。命令行入口按需加载模块，打印版本或许可证没有执行出错的代码。

## 修复

让 esbuild 分别绑定 `import.meta.dir`、`import.meta.dirname`、`import.meta.url` 和 `import.meta.resolve`。[打包测试](../scripts/mac-desktop-host.test.mjs)用同一个脚本编译临时入口并执行产物，核对目录、URL 和普通字符串。旧脚本在这条用例上抛出同一错误。修复后，真实远端包也能在隔离目录里监听并正常退出。

## 记住什么

处理源代码时让编译器识别表达式。对延迟加载的入口，回归测试要运行会加载该模块的命令。SSH 连接超时时，先检查远端进程的启动日志。
