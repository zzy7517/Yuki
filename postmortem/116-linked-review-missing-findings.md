# 116: 联合审阅丢了后一个 PR 的建议，仍显示完整

2026-12-28 · PR #436（合入前审阅）

## 发生了什么

两个 PR 共返回 33 条有效建议，重新打开只剩 24 条。唯一的建议缺少正文时，报告甚至会显示未发现阻塞问题。纯改名文件的建议虽已保存，页面也看不到。

## 根因

[解析器](../apps/host/src/plugins/code-review/analyzer.ts)把静态检查的条数限制用到了模型结果上，过滤无效条目后也没有告知调用方。[完整性判断](../apps/host/src/plugins/code-review/evaluate.ts)只核对了输入和导览。[差异列表](../apps/client/src/pages/chat/workspace-change-rows.ts)只在匹配到代码行时插入建议。

## 修复

保留全部有效建议。只要丢弃过条目，就标为部分审查并允许重试。联合报告换用新的缓存标识，避免命中旧结果。没有匹配行的建议显示在文件下，省去行号和按行发送操作。

[主机测试](../apps/host/test/linked-pr-review.test.ts)核对缓存重读后的最后一个仓库，并验证缺正文、路径歧义时能重试。[客户端测试](../apps/client/test/plugin-review-safety.test.ts)核对行内和文件级建议各出现一次。

## 记住什么

[导览完整](111-incomplete-linked-review-cache.md)不能证明建议完整。分别验证每个集合从解析、保存到展示的最后一项。
