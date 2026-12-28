# 开发

系统行为以根 [README](../README.md) 和 [docs/subsystems/README.md](subsystems/README.md) 为准。改一个有文档的表面之前，先读那一页并核对源码。

## 改着的时候可以先跑

先跑真实的东西，看它做什么，再写测试。主机是 `pnpm dev`，客户端是 `pnpm dev:client`。一次性的 `tsx` 脚本可以用来看一条路径。

- **临时探针不能当作收尾。** 行为清楚了之后，把它写进能抓住回归的最便宜那一层测试。提交门说了算。
- **把杠杆留下来。** 值得留的脚本变成测试，不留成仓库里的散文件。
- **留给下一个人能接着做的东西。** 跨多轮的工作要写下现在的结论和下一步。一句没有下文的状态不是积累下来的结果。

## 怎么验证一次改动

环境：Node.js 24+，`pnpm install`。

每一层看的东西不一样，成本也不一样。先跑能抓住你这次最可能错的那一层，风险变大再往上，最后过提交门。

红测试不能靠放宽断言过关。测试红了，就是这项工作还没做完。

### 单测：纯逻辑对不对

两处：

- 根上的 `pnpm test`（vitest）：`apps/host/test/**/*.test.ts`、`apps/remote/test/**/*.test.ts`、`packages/*/test/**/*.test.ts`。不起真实的模型进程。任务和 git 的用例在临时目录里用真的 git。
- 客户端的 `pnpm test:client`（`nsh test`）。

这是共享机制的内环。跟时钟有关的用例用 `vi.useFakeTimers`，并把这条路径会读的每一个时钟都钉住，包括文件的 mtime。

### 提交门

PR 与 `main` 上的 GitHub Actions `Commit gate`（`.github/workflows/check.yml`，对应本地 `CI=1 pnpm run check`）在合入前必须是绿的。它现在跑：

1. 类型检查：主机 `tsc`、远端程序和各个包的 `tsc`（它们都继承 `tsconfig.base.json`）、客户端 `nsh check`。
2. `dprint check`。
3. 现有的 `lint:client`。
4. 增量 `pnpm lint:changed`（仅挡变更与新增文件上的新 `oxlint` 违规，不挡旧债）。
5. 单测：根 vitest（4 分片），以及客户端 `nsh test`（`pnpm test:client`，4 分片）。

**已在 `Commit gate` 覆盖的测试不需要在本机重复跑**，直接推上 PR 由 CI `Commit gate` 执行并以其全绿结果为准；本机只需按需跑开发调试用的定向测试以及不在 `Commit gate` 里的检查（如 macOS/Windows 专有路径、真实环境/实验 sshd 或原生 LayerFS 验证）。

全量 `pnpm lint`（`oxlint --type-aware --deny-warnings`）已经装上，现有树还过不了，暂不阻断全仓；由 `pnpm lint:changed` 先在 `Commit gate` 中兜底新增与改动文件（新增文件须零违规，改动文件的新增/修改行须零违规）。树清完、全量 `pnpm lint` 退出码为 0 之后，再切换为全仓门禁。

客户端的 `tsconfig.json` 继承 nsh 生成的配置，不继承 `tsconfig.base.json`。更严的编译选项作用在继承基座的那些工程上。客户端源码在 `pnpm lint` 的路径里。

仓库里现在没有快照测试。`vitest.config.ts` 规定：本地可以更新快照，`CI` 已设置时不许改写。一旦有人加入快照，这条已经生效。

### 临时探针不是收尾

探针、手点一遍、或者只跑了你以为改到的那个文件，都不能代替提交门。没跑的项必须写明没跑，不能省略。

## 测试约定

- **用断言，不要 `if` 加 `throw`。** 检查用 vitest 的 `expect`。
- **失败要自带诊断信息。** 断言里带上实际值，让人不用再跑一遍才知道差在哪。
- **红测试不能靠放宽断言过关。**
- **快照只允许本地更新，CI 不许改写。** 见提交门。

其余测试条文在 [code-standards.md](code-standards.md)。

## 类型门禁

`tsconfig.base.json` 使用：

- `strict`
- `noUncheckedIndexedAccess`
- `exactOptionalPropertyTypes`
- `noImplicitOverride`
- `noImplicitReturns`
- `noFallthroughCasesInSwitch`
- `noUnusedLocals`
- `noUnusedParameters`
- `useUnknownInCatchVariables`
- `verbatimModuleSyntax`
- `isolatedModules`

类型错误修到门禁变绿，不用大量的类型断言或 `any` 绕过。

## oxlint

根上的 `.oxlintrc.json`：`correctness` / `suspicious` / `pedantic` / `perf` / `style` 全为 error。禁止 `any`、禁止非空断言、类型断言 `assertionStyle: never`、全部 `no-unsafe-*`、显式返回类型、switch 穷尽、`strict-boolean-expressions`。命令是 `oxlint --type-aware --deny-warnings`。

路径是 `apps`、`packages`、`scripts`、`test`、`tools`。关掉的是风格噪音：魔法数字、`id-length`、`sort-keys`、函数长度、`max-params`、`max-statements`、`sort-imports` 等。

dprint 和 `client:lint` 仍在。

现有源码还过不了全量 `pnpm lint`，全仓清零前由 `pnpm lint:changed`（`scripts/lint-changed.mjs`）在 `Commit gate` 中拦截新增文件的全部违规与改动文件新增/修改行的新增违规，并核验实际扫描文件数与变更文件数匹配。规则测试用 `node --test scripts/lint-changed.test.mjs`。树修到全量 `pnpm lint` 退出码为 0 之后，再切换为全仓门禁。

## 可读性检查

在仓库根目录运行 `pnpm readability` 查看统计，运行 `pnpm readability --details` 查看文件、行号、函数名和各项指标。扫描 [apps](../apps) 和 [packages](../packages) 下各项目 `src` 中的 TS、TSX，跳过 `.d.ts` 与 `.gen.ts`。结果用来定位值得审阅的代码。

- 文件达到 1000 行、函数跨度达到 300 行、分支达到 40 个、嵌套达到 6 层或形参达到 7 个时分别记录。跨度包括内部函数，分支与嵌套按各自的函数统计。分支包括条件语句、条件表达式、循环、catch 和 case，连续的 else if 不额外加深。
- 对至少含 6 条语句与 60 个语法节点的函数，用 TypeScript 打印去掉注释的函数体，按打印结果分组。仅识别相同函数体，变量更名或局部复制可能不命中。分组号只用于同一轮报告。
- `pnpm readability --check` 与[已记录的基线](../scripts/readability-baseline.json)比较。按规则、文件路径和符号名逐条匹配，出现新条目时返回非零。移动行号不会报错，改名或移动文件可能被视为新增。已有条目的数值增加也不会另报。
- 此检查独立于提交门。复核清理结果后，可用 `pnpm readability --write-baseline` 更新基线并审阅差异。规则测试用 `node --test scripts/readability.test.mjs`。待处理的问题见[坏味道清单](code-smells.md)。

## 架构守卫搜过什么

守卫扫源码，把违规列出来，期望空数组，并有一条故意放进违规调用就会失败的测试。守卫须与测试或 CI 入口同提交生效，断言实际扫描文件数大于 0，并用负例或变异测试证明规则生效、不会因空扫描静默报绿。只给已经有唯一合法入口的接缝加守卫。

### 子进程：没有唯一入口，不加守卫

搜了 `node:child_process`、`child_process`、`spawn`、`execFile`、`execFileSync`、`spawnSync`。生产代码里各自起进程的有：

- `packages/host-core/src/git.ts`（经 `@yuki/runtimes/process`）
- `apps/host/src/ssh/run.ts`、`ssh/node-runtime.ts`、`ssh/deploy.ts`
- `packages/machine-library/src/mcp/backend.ts`
- `apps/host/src/upgrade/run.ts`、`upgrade/git.ts`
- `apps/host/src/tasks/workspace.ts`、`tasks/index.ts`
- `packages/machine-library/src/skills/git-source.ts` 经注入的 `RunGit`，不直接 `spawn`
- `apps/remote/src/run.ts`、`login-env.ts`、`main.ts`、`daemon/daemon.ts`
- `packages/runtimes/src/cursor-cli.ts`
- `packages/reposcan/src/cleanup.ts`、`deps.ts`
- `apps/host/supervisor.mjs`、`scripts/nsh.mjs`、`apps/client/scripts/check-design-values.ts`、`tools/tla/run.mjs`、`tools/tla-ts/run.mjs`

没有唯一的包装。测试和夹具里还有更多直接调用。不加扫描守卫。

### 临时目录：没有唯一入口，不加守卫

搜了 `mkdtemp`、`mkdtempSync`、`tmpdir()`。生产代码和测试里有很多调用。没有唯一函数。不加扫描守卫。

### git 环境清洗：不只有 `@yuki/reposcan`，不加守卫

`gitEnv`（`packages/reposcan/src/git.ts`）是任务 worktree、`packages/host-core/src/git.ts` 和远端 `services.ts` 用的那一条。搜 `GIT_TERMINAL_PROMPT`、`GIT_ASKPASS`、`GIT_OPTIONAL_LOCKS` 还能看到另外几处，策略并不相同：

- `apps/host/src/upgrade/git.ts` 的 `GIT_ENV`：更新检出时保留用户自己的 `GIT_SSH_COMMAND`。
- `packages/places/src/clone.ts` 的 `QUIET_ENV`：克隆走 simple-git，并去掉它拒绝转发的键。
- `packages/machine-library/src/skills/git-source.ts` 的 `fetchEnv`：先调用 `gitEnv`，再补上 batch ssh。
- `apps/host/src/ssh/hosts.ts` 里有一条远端 shell 字符串，自己 `unset` 那些 `GIT_*`。

不是所有 git 环境都只走 `gitEnv`。不加扫描守卫。

### 客户端能力：有唯一入口，有守卫

生产代码里，[Wire](../packages/client-transport/src/index.ts) 从主机的 `hello.ops` 初始化操作名单，并只在握手完成后接受同一主机发布的完整 `ops` 更新。`apps/client/src` 只读 `state.ops` / `host.can`。`apps/host/test/architecture-boundaries.test.ts` 扫 `apps/client/src`，出现赋给 `ops` 的数组字面量就失败。测试夹具在 `apps/client/test`，不在扫描范围内。

## 不在这套门禁里的

- 不发布 npm 包。更新是把这份检出快进到上游，见根 README。
- 不对着活的 `~/.yuki` 跑测试。数据目录默认是 `~/.yuki`，测试用临时目录。

## 电脑操作的 helper

[电脑操作](subsystems/computer-use.md)的 helper 是 Swift 写的 app 包，检出里没有编好的。

- **开发时指一个。** 发布版的主机从自己的目录数上去找随包的 helper；检出里没有，主机就是 `missing`，设置页说「这个版本的 Yuki 应用里没有电脑操作助手」。用环境变量 `YUKI_COMPUTER_USE_HELPER` 指向一个 app 包或可执行文件（[`locate`](../apps/host/src/computer/helper-link.ts)）：

  ```sh
  YUKI_COMPUTER_USE_HELPER="$HOME/Downloads/Yuki Computer Use.app" pnpm dev
  ```

  指了之后主机也不会一启动就拉它：helper 是第一次用到才起的（打开电脑操作的设置页，或开一个总开关开着的会话），之前状态是 `idle`。指向可执行文件时主机直接拉起它，不经 `open`（开发构建和测试的替身都走这条）。经 `open` 启动的 app 包才是自己的负责进程，两项系统权限才记在它名下；直接拉起的可执行文件不是，要看权限提示的效果就用 app 包。在 Mac 上编一份用 `node scripts/mac-computer-use.mjs --out <目录>`，冒烟（起它、握手、停它）用 `node scripts/mac-computer-use.mjs smoke --app "<目录>/Yuki Computer Use.app"`，在 TextEdit 上走一遍看和写用 `node scripts/mac-computer-use-probe.mjs --app "<目录>/Yuki Computer Use.app" --out <目录>`（要两项权限；截图和报告落在 `--out` 里）。探针在后台打开一个自己的 TextEdit 文档，TextEdit 之前没开着的话结束时把它结束掉，开着的话不动它，那个文档留着要你自己关。
- **helper 的测试。** 核心（`Sources/YukiComputerUseCore`）是纯 Foundation，`swift test` 在 Linux 和 macOS 上都能跑；`app/` 那一层要 AppKit 和 ScreenCaptureKit，只能在 Mac 上编。`swift test` 不在提交门里，CI 只在 [`mac-release.yml`](../.github/workflows/mac-release.yml) 的 Mac 构建机上跑它。没有 Mac 的机器上用容器：

  ```sh
  docker run --rm -v "$PWD/native/computer-use:/pkg" -w /pkg swift:6.1-jammy swift test --scratch-path /scratch
  ```

  改了协议就两头一起改，再用包自己的编码器重新生成 `Tests/Fixtures/wire-lines.json`，两边的测试都读它。
- **主机的测试不用 Mac。** `apps/host/test/computer-*.test.ts` 用 [`fixtures/fake-computer-helper.mjs`](../apps/host/test/fixtures/fake-computer-helper.mjs) 当替身，`HostOptions.computerUse` 里说 `platform: "darwin"`，在任何系统上都跑：`pnpm exec vitest run apps/host/test/computer-*.test.ts`。

## 主机和远端的模块边界

[架构测试](../apps/host/test/architecture-boundaries.test.ts)扫描应用和共享包的源码，检查静态导入、纯类型、再导出和动态导入。主机通过 Remote 和 Relay 在 `package.json` 中声明的公开入口复用执行能力。共享包不能回引应用。

| 共享包                                                      | 维护范围                                                    |
| ----------------------------------------------------------- | ----------------------------------------------------------- |
| [remote-protocol](../packages/remote-protocol/src/index.ts) | RPC 方法名、参数、应答、版本和能力协商                      |
| [mcp-bridge](../packages/mcp-bridge/src/local-bridge.ts)    | 本地 stdio 代理、随包 shim、JSON-RPC 请求与应答的关联       |
| [host-core](../packages/host-core/src)                      | 两端共用的 SQLite 访问、Wire 注册与分发、Git 执行和目录选择 |
| [machine-library](../packages/machine-library/src/index.ts) | 每台机器独立的 MCP 和技能目录、资源操作及数据库升级         |

本机和远端共用的 SQL 放在 [machine-library/src/migrations](../packages/machine-library/src/migrations)，登记在 [library-migrations.json](../packages/machine-library/src/library-migrations.json)。沿用主机全局编号和原始字节。主机把这组迁移合入自己的有序清单，继续检查编号冲突和校验和。远端按名称在事务里升级，独立构建时内嵌同一份 SQL。主机独有的迁移仍在 `apps/host/src/migrations`。

验证时运行 `node scripts/remote.mjs build` 和 `node --test scripts/mac-desktop-host.test.mjs`。后者可在 Linux 上验证迁移后的只读目录与 Node 入口。签名、公证及两种 Mac 架构的原生启动仍需平台验证。
