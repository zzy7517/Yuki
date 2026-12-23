# 给写代码的 agent

## 子系统设计与审阅

改一个有文档的子系统之前，先读它的[设计参考](docs/subsystems/README.md)，并核对页上链到的源码。准备或审阅一个 PR 时，按同一页的文档更新、语义变更说明和审阅规则做。

## 代码规范

写和审都对照[代码规范](docs/code-standards.md)。已在 GitHub Actions `Commit gate`（`.github/workflows/check.yml`）覆盖的测试（全量 `pnpm test`、`pnpm test:client` 等）不需要在本机重复跑，以 PR 上的 CI `Commit gate` 为准；本机只需跑开发定位所需的定向测试以及不在 `Commit gate` 里的检查（如 macOS/Windows 专有路径、真实环境/实验 sshd 或原生 LayerFS 验证）。

## 用户可见的文案

用户可见文案对齐 [docs/DESIGN.md](docs/DESIGN.md)，并由 `client:lint` 扫描（`apps/client` 的 `scripts/check-design-values.ts` 加上 ast-grep）。不要编造语言文件。

## 教训

改代码之前读 [LESSONS.md](LESSONS.md)：最近合进去的工作错在哪里，以及本来能拦住它的那条规则。
