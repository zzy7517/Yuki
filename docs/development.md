# 开发

Setsuna 是主机、客户端和远端程序组成的产品，不是运行时适配器库。不建 sea-trial、harbor、aimock，也不建空的 `experiments/`。oar 的「怎么加一个 runtime」和「怎么发布 npm 包」不搬。

系统行为以根 [README](../README.md) 和 [docs/subsystems/README.md](subsystems/README.md) 为准。改一个有文档的表面之前，先读那一页并核对源码。

来源：oar `docs/development.md` 的分层验证和测试约定（`feat/vibe-3-2-3`，`308d4cc2`）。对照过同一仓库的 `origin/main`（`aea7f20`）：`.oxlintrc.json`、`tsconfig.base.json`、`package.json` 的 check 脚本没有差异；`docs/development.md` 只有一处示例路径里的版本号不同。门禁强度没有更严的一边可取，Setsuna 采用检出上的这一套。

## 改着的时候可以先跑

先跑真实的东西，看它做什么，再写测试。主机是 `pnpm dev`，客户端是 `pnpm dev:client`。一次性的 `tsx` 脚本可以用来看一条路径。

- **临时探针不能当作收尾。** 行为清楚了之后，把它写进能抓住回归的最便宜那一层测试。提交门说了算。
- **把杠杆留下来。** 值得留的脚本变成测试，不留成仓库里的散文件。
- **留给下一个人能接着做的东西。** 跨多轮的工作要写下现在的结论和下一步。一句没有下文的状态不是积累下来的结果。

来源：oar `docs/development.md`「Ad-hoc runs while developing」里「Ad-hoc evidence never closes a change」。不搬 oar 的 CLI 子命令、配额和 aimock。

## 怎么验证一次改动

环境：Node.js 24+，`pnpm install`。

每一层看的东西不一样，成本也不一样。先跑能抓住你这次最可能错的那一层，风险变大再往上，最后过提交门。

红测试不能靠放宽断言过关。测试红了，就是这项工作还没做完。

来源：oar `docs/development.md`「How to validate the changes」开头，以及「never weaken an assertion」。

### 单测：纯逻辑对不对

两处：

- 根上的 `pnpm test`（vitest）：`apps/host/test/**/*.test.ts`、`apps/remote/test/**/*.test.ts`、`packages/*/test/**/*.test.ts`。不起真实的模型进程。任务和 git 的用例在临时目录里用真的 git。
- 客户端的 `pnpm test:client`（`nsh test`）。

这是共享机制的内环。跟时钟有关的用例用 `vi.useFakeTimers`，并把这条路径会读的每一个时钟都钉住，包括文件的 mtime。

来源：oar「Unit: is the pure logic right?」。oar 的 Windows CIM 准备、sea-trial 和 `vi.useFakeTimers` 的其余运行时套件不搬。

### 提交门

`CI=1 pnpm run check` 在每次提交前必须是绿的。它现在跑：

1. 类型检查：主机 `tsc`、远端程序和各个包的 `tsc`（它们都继承 `tsconfig.base.json`）、客户端 `nsh check`。
2. `dprint check`。
3. 现有的 `lint:client`。
4. 单测：根 vitest，以及客户端 `nsh test`。

`pnpm lint`（`oxlint --type-aware --deny-warnings`）已经装上，规则强度与 oar 一致，但还不在这道门里。原因写在下面的 oxlint 一节。验收时这一项写成没跑，不能省略。树清完、`pnpm lint` 退出码为 0 之后，再把它接进 `pnpm run check`。

客户端的 `tsconfig.json` 继承 nsh 生成的配置，不继承 `tsconfig.base.json`。更严的编译选项作用在继承基座的那些工程上。客户端源码在 `pnpm lint` 的路径里。

仓库里现在没有快照测试（搜过 `toMatchSnapshot`、`toMatchInlineSnapshot`、`toMatchFileSnapshot`，没有命中）。因此不为快照新增用例。`vitest.config.ts` 仍按 oar 的约定：本地可以更新快照（`update: "all"`），`CI` 已设置时是 `none`，CI 不许改写。一旦有人加入快照，这条已经生效。

来源：oar「The commit gate」和「Snapshot value shapes」。

### 临时探针不是收尾

见上面。探针、手点一遍、或者只跑了你以为改到的那个文件，都不能代替提交门。没跑的项必须写明没跑，不能省略。

## 测试约定

- **用断言，不要 `if` 加 `throw`。** 检查用 vitest 的 `expect`。来源：oar「Testing conventions」的「Assert, don't `if + throw`」。
- **失败要自带诊断信息。** 断言里带上实际值，让人不用再跑一遍才知道差在哪。来源：oar「Failures must self-diagnose」。
- **红测试不能靠放宽断言过关。** 来源：oar「never weaken an assertion to get past a failure」。
- **快照只允许本地更新，CI 不许改写。** 见提交门。来源：oar「Snapshot value shapes」。

其余测试条文在 [code-standards.md](code-standards.md)。

## 类型门禁

`tsconfig.base.json` 在原有的 `strict`、`noUncheckedIndexedAccess`、`verbatimModuleSyntax` 之外，加上 oar 有而 Setsuna 原先没有的：

- `exactOptionalPropertyTypes`
- `noImplicitOverride`
- `noImplicitReturns`
- `noFallthroughCasesInSwitch`
- `noUnusedLocals`
- `noUnusedParameters`
- `useUnknownInCatchVariables`
- `isolatedModules`

由此产生的类型错误修到门禁变绿，不用大量的类型断言或 `any` 绕过。

## oxlint

根上的 `.oxlintrc.json` 与 oar 的类别和规则强度一致：`correctness` / `suspicious` / `pedantic` / `perf` / `style` 全为 error。禁止 `any`、禁止非空断言、类型断言 `assertionStyle: never`、全部 `no-unsafe-*`、显式返回类型、switch 穷尽、`strict-boolean-expressions`。命令是 `oxlint --type-aware --deny-warnings`。

路径是 Setsuna 的源码（`apps`、`packages`、`scripts`、`test`、`tools`），不抄 oar 的 `packages/oar`。oar 关掉的风格噪音同样关掉：魔法数字、`id-length`、`sort-keys`、函数长度、`max-params`、`max-statements`、`sort-imports` 等。

不拆掉已有的 dprint 和 `client:lint`。

2026-12-18 在这棵 worktree 上，oxlint 1.79.0 不带 `--type-aware` 扫 `apps`、`packages`、`scripts`、`tools`、`test`，约 2.2 万条。最多的是花括号（`curly`，7081）、显式返回类型（3464）、非空断言（3005）、类型断言（1493）。这些是规则接上之前就在的写法。非空断言改成可选链、`sort` 改成 `toSorted`、`||` 改成 `??` 会改变运行时行为，所以这次不顺手改。配置先留在仓库里，`pnpm run check` 先不跑它。以后把树修到 `pnpm lint` 退出码为 0，再接进提交门。

## 架构守卫搜过什么

守卫的写法对齐 oar 的 `tests/spawn-boundary.test.ts`：扫源码，把违规列出来，期望空数组，并有一条故意放进违规调用就会失败的测试。只给已经有唯一合法入口的接缝加守卫。没有唯一入口的，写在这里，不编造 magpie 的 `agentenv` 或 `proc.Command`。

### 子进程：没有唯一入口，不加守卫

搜了 `node:child_process`、`child_process`、`spawn`、`execFile`、`execFileSync`、`spawnSync`。生产代码里各自起进程的有：

- `apps/host/src/git.ts`（`spawn`）
- `apps/host/src/ssh/run.ts`、`ssh/node-runtime.ts`、`ssh/deploy.ts`
- `apps/host/src/mcp/backend.ts`
- `apps/host/src/upgrade/run.ts`、`upgrade/git.ts`
- `apps/host/src/tasks/workspace.ts`、`tasks/index.ts`
- `apps/host/src/skills/git-source.ts` 经注入的 `RunGit`，不直接 `spawn`
- `apps/remote/src/run.ts`、`login-env.ts`、`main.ts`、`daemon/daemon.ts`
- `packages/runtimes/src/cursor-cli.ts`
- `packages/reposcan/src/cleanup.ts`、`deps.ts`
- `apps/host/supervisor.mjs`、`scripts/nsh.mjs`、`apps/client/scripts/check-design-values.ts`、`tools/tla/run.mjs`

没有一个像 oar `spawnChecked` 那样的唯一包装。测试和夹具里还有更多直接调用。不加扫描守卫。

### 临时目录：没有唯一入口，不加守卫

搜了 `mkdtemp`、`mkdtempSync`、`tmpdir()`。生产代码和测试里有很多调用（技能拉取、会话捕获、Cursor CLI、以及几乎每个 host 测试）。没有 oar `privateTempDir` 那样的唯一函数。不加扫描守卫。

### git 环境清洗：不只有 `@yuki/reposcan`，不加守卫

`gitEnv`（`packages/reposcan/src/git.ts`）是任务 worktree、`apps/host/src/git.ts` 和远端 `services.ts` 用的那一条。搜 `GIT_TERMINAL_PROMPT`、`GIT_ASKPASS`、`GIT_OPTIONAL_LOCKS` 还能看到另外几处，策略并不相同：

- `apps/host/src/upgrade/git.ts` 的 `GIT_ENV`：更新检出时保留用户自己的 `GIT_SSH_COMMAND`。
- `packages/places/src/clone.ts` 的 `QUIET_ENV`：克隆走 simple-git，并去掉它拒绝转发的键。
- `apps/host/src/skills/git-source.ts` 的 `fetchEnv`：先调用 `gitEnv`，再补上 batch ssh。
- `apps/host/src/ssh/hosts.ts` 里有一条远端 shell 字符串，自己 `unset` 那些 `GIT_*`。

不是「所有 git 环境都只走 `gitEnv`」。强行加一条守卫会把这些合法路径判成违规。不加。

### 客户端能力：有唯一入口，有守卫

生产代码里，客户端能调用的操作名单只由 `Wire.hello` 从主机的 hello 帧写入（`packages/client-contracts/src/wire.ts`）。`apps/client/src` 只读 `state.ops` / `host.can`。`apps/host/test/architecture-boundaries.test.ts` 扫 `apps/client/src`，出现赋给 `ops` 的数组字面量就失败。测试夹具在 `apps/client/test`，不在扫描范围内。

## 不在这套门禁里的

- 不发布 npm 包。更新是把这份检出快进到上游，见根 README。
- 不对着活的 `~/.yuki` 跑测试。数据目录默认是 `~/.yuki`，测试用临时目录。
