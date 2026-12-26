# 给写代码的 agent

本文件是极短警报入口，完整铁律手册见[代码规范](docs/code-standards.md)。改代码前先过下面三条最常破戒的红线：

## 红线（最常破戒，动手前必看）

1. **改任何模块或修 bug 前，先搜 [postmortem/](postmortem/README.md) 与设计文档。** 先查对应领域的历史事故报告、受影响的[子系统设计参考](docs/subsystems/README.md)和 [ADR](docs/adr/README.md)，并核对页上链到的源码，不要重复踩已记录的坑。
2. **客户端只画主机声明的能力（`hello.ops`），设计值与文案对齐 [docs/DESIGN.md](docs/DESIGN.md)。** 禁止在 `apps/client/src` 里伪造 `ops` 数组或硬编码主机不存在的入口（由 `architecture-boundaries.test.ts` 守卫）；禁止编造语言文件；改客户端设计值或文案必须跑 `pnpm lint:client`。
3. **测试绝不碰活的 `~/.yuki`，修复必须带回归测试与同提交复盘。** 测试一律使用临时目录且无头运行（不弹窗、不上网）；修复必须有一条撤回改动就会失败的测试；修复 P0/P1、跨模块竞态或复发 bug 时，在同一提交里新增一篇精炼的 `postmortem/NNN-<slug>.md`。

## 铁律手册与参考入口

- **代码规范与验证门禁**：写、审、提交都对照[代码规范](docs/code-standards.md)。已在 GitHub Actions `Commit gate`（`.github/workflows/check.yml`）覆盖的测试（全量 `pnpm test`、`pnpm test:client` 等）不需要在本机重复跑，以 PR 上的 CI `Commit gate` 为准；本机只需跑开发定位所需的定向测试以及不在 `Commit gate` 里的检查（如 macOS/Windows 专有路径、真实环境/实验 sshd 或原生 LayerFS 验证）。
- **子系统设计与审阅**：准备或审阅 PR 时，按[子系统设计参考](docs/subsystems/README.md)执行文档更新、语义变更说明与审阅规则；涉及产品与主机硬约束时先核对 [ADR](docs/adr/README.md)。
- **事故库与教训台账**：改代码前先看 [postmortem/](postmortem/README.md)（单次事故的精炼根因与防线）和 [LESSONS.md](LESSONS.md)（同类问题复发计数与规范晋升台账）。
