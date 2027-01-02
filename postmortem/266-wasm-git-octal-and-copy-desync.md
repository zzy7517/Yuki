# 266: Wasm Git/Diff 解析遇到非 ASCII 八进制路径乱码、混引号头丢 hunk 及 C 复制记录错位

2027-01-02 · 本地排查

## 发生了什么

当仓库存在包含中文或 emoji 等非 ASCII 字符的文件路径（Git 默认 `core.quotePath=true` 输出八进制转义），或 diff 头部一侧加引号一侧未加引号，或 `git diff --raw --numstat -z` 包含 `C`（复制）记录时，Wasm 差异与工作区解析出现乱码、丢失后续 hunk、将复制文件误标为 `modified` 并导致后续条目和 numstat 游标整体错位丢失。

## 根因

1. [diff.blood](../native/core/diff.blood) 的 `git_path()` 将每个 3 位八进制转义直接当作单个 UTF-16 码元写入，把多字节 UTF-8 序列拆成 Latin-1 乱码，且未拦截 `400..777` 越界八进制值；`header_key()` 只支持双侧对称加引号或同路径场景，混引号 `diff --git` 头直接解析失败。
2. [git.blood](../native/core/git.blood) 的 `raw()` 仅将状态码 `R`（重命名）视为双路径记录而忽略同样带双 NUL 路径的 `C`（复制），把源路径当成目标路径并吞掉后续文件；独立 NUL 分隔 `numstat()` 也未按双路径格式解析重命名/复制条目。

## 修复

- 在 [diff.blood](../native/core/diff.blood) 为 `git_path()` 实现连续八进制字节串的 RFC 3629 UTF-8 解码（含合法性检查、最大子段 `U+FFFD` 替换与非 BMP 代理对编码），并为 `header_key()` 补齐左右独立引号的对称解析。
- 在 [git.blood](../native/core/git.blood) 将 `C` 状态归类为 `added` 并正确消费双 NUL 路径，同时修复 `numstat()` 的 `<plus>\t<minus>\t\0<src>\0<dst>\0` 双路径解析，并重建 `packages/native/src/core.gen.mjs`。
- 在 [native-diff.test.ts](../packages/reposcan/test/native-diff.test.ts) 与 [native-git.test.ts](../packages/reposcan/test/native-git.test.ts) 补齐非 ASCII 八进制路径、混引号 diff 头、`C` 复制记录与双路径 numstat 回归用例，撤回修复即失败。

## 记住什么

- 解析 Git `core.quotePath` 八进制输出必须按字节序列做完整 UTF-8 解码并拒绝 `>377` 越界值，不能逐字节当字符或 UTF-16 码元拼接。
- 凡处理 `git diff --raw -z` 或 `--numstat -z` 的状态码解析，`R`（重命名）与 `C`（复制）必须成对视为双路径记录，避免单路径假设破坏后续游标。
