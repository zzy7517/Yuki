# 给写代码的 agent

## 子系统设计与审阅

改一个有文档的子系统之前，先读它的[设计参考](docs/subsystems/README.md)，并核对页上链到的源码。准备或审阅一个 PR 时，按同一页的文档更新、语义变更说明和审阅规则做。

来源：magpie `AGENTS.md`「Subsystem design and review」。

## 代码规范

写和审都对照[代码规范](docs/code-standards.md)。

来源：magpie `AGENTS.md`「Code standards」。

## 用户可见的文案

Setsuna 现在没有多语言表，不要编造语言文件，也不要写成 magpie 的 `i18n.js` 或五语言。

用户可见文案对齐 [docs/DESIGN.md](docs/DESIGN.md)，并由 `client:lint` 扫描（`apps/client` 的 `scripts/check-design-values.ts` 加上 ast-grep）。

来源：magpie `AGENTS.md`「Translations」指向 `docs/translating.md`。那一节的语言文件和韩语词表没有对应物，不搬。

## 教训

改代码之前读 [LESSONS.md](LESSONS.md)：最近合进去的工作错在哪里，以及本来能拦住它的那条规则。

来源：magpie `AGENTS.md`「Lessons」。

不搬 magpie 的「Built-in subscriptions that a plugin serves」，也不搬 `contributors.md` 的封禁名单。Setsuna 没有这两块产品表面。
