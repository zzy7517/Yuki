# 002: 改名/迁移仓库的右侧工作区边栏不显示 PR 状态标识

2026-12-26 · #444（PR #346 回归）

## 发生了什么

右侧工作区「更改」页签不再显示关联 PR 状态标识（本机与 SSH 远端均静默降级为空），一键建单查重与回执解析同步失败。例如本仓库旧检出 `origin` 仍指向 `zzy7517/Setsuna.git`（GitHub 已改名为 `zzy7517/Yuki`），全部已有 PR 分支均不显示徽章。

## 根因

- `packages/reposcan/src/hosted-review.ts` 的 `parseReviews` / `hostedReview` 用 `reviewNumber(url, target.repo, lab)` 强校验返回 PR 链接前缀等于本地 `git remote get-url` 解析出的 `target.repo`。
- 仓库同域名改名或迁移后，`gh pr list --repo <old>` 经 GitHub 透明重定向返回列表，但每条 `url` 为规范新路径（`https://github.com/zzy7517/Yuki/pull/<N>`），前缀不匹配被 `reviewNumber` 判为 `undefined` 并静默丢弃。

## 修复

- `hosted-review.ts`：用统一的 `parseReviewUrl` 收口链接解析，并在 `listReviews` / `hostedReview` 中仅当同域名出现异路径且无精确匹配时，经 `gh repo view <repo> --json url` 确认重定向后的规范仓库并按 `exec` 缓存（10m/1m）后复验；未改名仓库零额外调用，跨域名、未确认异仓库、fork 与非当前分支仍严格拒绝。
- 回归测试：`hosted-review.test.ts` 补齐改名重定向、缓存复用、跨域名与未确认异仓库拒绝测试；`workspace-ops.test.ts` 补充守护进程 `workspace.pullRequest` 能力断言。

## 记住什么

1. 本地 Git remote URL 与远端托管平台规范 Web URL 并非强等价（改名或迁移会使两者路径不同）。
2. 放宽链接校验必须以平台权威确认（`gh repo view`）为锚，不能无条件放行同域名异仓库链接。
3. 静默降级返回 `null` 的链路在收紧解析规则后，须对照真实仓库输出验证。
