# 043 同名标签让清理误判任务分支已合入

2026-12-27 · [PR #408](https://github.com/zzy7517/Yuki/pull/408)

## 发生了什么

真实 Git 测试中，任务经 squash 合入后有人为旧提交创建了与分支同名的标签。分支上后来又有新提交。清理误把标签指向的旧内容当成当前分支，删掉了还有未合入工作的分支。

## 根因

- Git 允许标签和分支同名。按短名解析时可能得到标签的提交，读取当前分支时还可能多出 `heads/`。
- [删除检查](../packages/reposcan/src/cleanup.ts)用短名比较提交，却按分支名执行删除。两个命令可能操作不同的提交。

## 修复

新建分支避开已知同名标签。重跑直接读取当前分支，按任务依赖切出和验证合入时明确使用分支引用。基线短名无法唯一确定时保留分支。

[工作树](../packages/reposcan/test/worktree.test.ts)、[清理](../packages/reposcan/test/cleanup.test.ts)和 [LayerFS](../packages/reposcan/test/layerfs.test.ts) 测试覆盖同名标签出现在分配之前与之后的情况。

## 记住什么

- 比较与删除必须指向同一条 Git 引用。
- 需要验证同名标签和分支分别指向不同提交的情况，尤其是合入后仍有新提交时。
