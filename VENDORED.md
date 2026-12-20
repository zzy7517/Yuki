# Third-party sources and notices

Yuki's own code uses [Apache-2.0](LICENSE). Keep the notices below with the corresponding code and assets. The [lockfile](pnpm-lock.yaml) records package versions. Distribution checks are [at the end](#distribution-checks).

## eta · MIT

[0xfe-project/eta at `08321658484692973656d3d18500a3b4f0497a10`](https://github.com/0xfe-project/eta/tree/08321658484692973656d3d18500a3b4f0497a10) is the fork point recorded in [ETA_COMMIT](scripts/vendor/ETA_COMMIT). [Original licence](scripts/vendor/eta-LICENSE).

- [Client](apps/client/), [contracts](packages/client-contracts/), [wire protocol](packages/client-wire-proto/), [places](packages/places/) (upstream `packages/eta-places`) and [formatting](dprint.json) started from eta. Changes include project and SSH operations, Leader and Worker configuration, a new workspace, different fonts and branding, capability checks and stricter clone inputs. Some `eta.*` keys, the `eta` scheme and `X-Eta-Token` remain for compatibility.
- [Host](apps/host/src/) ports include the wire services in [pipe](apps/host/src/pipe/), [access checks](apps/host/src/access.ts), [conversation handling](apps/host/src/conversations/), [session translation](apps/host/src/sessions/) and [task board and runner](apps/host/src/tasks/). The Node host uses oar sessions, SQLite and per-task MCP tools. Source headers identify the upstream modules.
- [nsh wrapper](scripts/nsh.mjs) and [asset generator](scripts/client-assets.mjs) adapt eta's Bun scripts `scripts/nsh-client.ts` and `scripts/client-icons.ts` to Node. [scripts/vendor](scripts/vendor/) contains the two revision records and MIT licences.

> MIT License
>
> Copyright (c) 2026 eta contributors
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
> associated documentation files (the "Software"), to deal in the Software without restriction,
> including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
> BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

### Other sources in the fork

- **Paseo** `b24eab7`, Copyright (c) 2025-present Mohamed Boudra, [Apache-2.0 and original notice](packages/client-contracts/src/places/LICENSE). The [matcher](packages/client-contracts/src/places/match.ts) omits typo and multi-field scoring, the [path check](packages/client-contracts/src/places/openable.ts) uses the target machine's syntax and [directory search](packages/places/src/places.ts) bounds the walk and ranks matches.
- **[grokbot-field-notes](https://github.com/unicodef1wn/grokbot-field-notes/tree/02780c04ef5f412b28573bce6f82afd15d195d1f/roster)**. The [generator](apps/client/scripts/agent-templates.ts) joins wrapped lines from the role cards into the [template catalogue](apps/client/src/pages/templates/catalog.ts). See [additional MIT notices](#additional-mit-notices).

## Orca · MIT

[stablyai/orca at `8d834cd31c1668b6362fffcca2105dd734baedcb`](https://github.com/stablyai/orca/tree/8d834cd31c1668b6362fffcca2105dd734baedcb) is the code revision recorded in [ORCA_COMMIT](scripts/vendor/ORCA_COMMIT). [Original licence](scripts/vendor/orca-LICENSE).

- [markers.ts](packages/reposcan/src/markers.ts) ports [repo-git-marker-scan.ts](https://github.com/stablyai/orca/blob/8d834cd31c1668b6362fffcca2105dd734baedcb/src/main/git/repositories/discovery/repo-git-marker-scan.ts). `markerRoot` and `markerAbove` adapt `scanGitMarkerSync` and `scanGitMarkerAncestorsSync`. The port handles Git directories, linked worktrees and bare repositories, with asynchronous entry points and no WSL path translation. [Host Git probing](apps/host/src/git.ts) imports and re-exports the helpers and uses them when Git is inconclusive.
- [scan.ts](packages/reposcan/src/scan.ts) adapts Orca's `src/main/project-groups/nested-repo-discovery.ts` and `nested-repo-scan-rules.ts`. It checks the starting path with `markerRoot` and children with `markedRepository`, without invoking Git or reading ignore files. [Local dispatch](apps/host/src/machine-work.ts) and [SSH daemon services](apps/remote/src/daemon/services.ts) use the same package.
- Other adaptations cover [project registration](apps/host/src/projects.ts), [Git environment](packages/reposcan/src/git.ts), [dependency setup](packages/reposcan/src/deps.ts), [worktree inspection](packages/reposcan/src/cleanup.ts) and [cleanup policy](apps/host/src/tasks/cleanup.ts). Yuki strips repository overrides and keeps branches by default.
- [SSH](apps/host/src/ssh/) adapts target and config parsing, host keys, failure classification and reconnect timing to system OpenSSH. The remote program adapts Orca's [login environment capture](apps/remote/src/login-env.ts) to pass the full login environment to CLIs and its relay framing to [JSON-RPC with acknowledgements](apps/remote/src/protocol.ts).

### Runtime logos

The client bundles icons from [Orca at `9ff042859`](https://github.com/stablyai/orca/tree/9ff042859e51331ecff03ad44590e49d060aace2)
([MIT licence](scripts/vendor/orca-LICENSE), copyright 2026 Lovecast Inc.).
This revision applies to the icons only. Brand names and marks belong to their respective owners.

- `apps/client/assets/agent-icons/` contains unmodified PNGs from Orca's
  `src/shared/agent-icons/` for Amp, Antigravity, Cursor, Kimi, Mistral Vibe and Qwen Code.
- `apps/client/src/components/runtime-logos.ts` uses SVG paths from Orca's
  `src/renderer/src/components/status-bar/accounts/provider-icons.tsx` (Claude, OpenAI for Codex,
  Droid) and `src/renderer/src/components/agent/icons/agent-icon-glyphs.tsx` (Pi, OpenCode, Grok,
  Aider). JSX attributes were converted to SVG, React sizing and class props were removed, and
  the Claude mark uses Orca's default orange. The client tints `currentColor` with the theme ink.

> MIT License
>
> Copyright (c) 2026 Lovecast Inc.
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
> associated documentation files (the "Software"), to deal in the Software without restriction,
> including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
> BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Design references and data

- [ToneNote / Tone UI](https://github.com/realchendahuang/tonenote/tree/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479) is the revision in the [design study](docs/tonenote-research.md). The nsh [prompt composer](apps/client/src/pages/chat/prompt-composer.tsx) and [progress ring](apps/client/src/ui/progress-ring.tsx) credit adaptations of `TonePromptComposer` and `ToneProgressRing` from the component guides. Other references include spacing, interaction and accessibility. No Tone UI package is installed.
- [Multica](https://github.com/multica-ai/multica) (Multica License) informed the [project list, board and detail layout](docs/projects-ui.md). Yuki implements them in nsh without copying Multica code.
- [Magpie](https://github.com/yetone/magpie) (MIT) informed the [MCP](apps/host/src/mcp/) and [skill](apps/host/src/skills/) libraries and [pricing rules](apps/host/src/usage/pricing.ts). Yuki manages libraries by machine and runtime, including a [remote catalogue](apps/remote/src/daemon/library.ts). The library design was reimplemented in Yuki. Optional [quota import](packages/runtimes/src/magpie-usage.ts) reads saved cards without launching Magpie.
- [models.dev](https://github.com/anomalyco/models.dev) supplies price data. [bundle-prices.mjs](scripts/bundle-prices.mjs) filters the API response or a local export such as Magpie's cache into the [compressed snapshot](apps/host/src/usage/bundled-prices.json.gz). The file records no upstream commit.

### Additional MIT notices

The [role cards](https://github.com/unicodef1wn/grokbot-field-notes/blob/02780c04ef5f412b28573bce6f82afd15d195d1f/LICENSE), [Tone UI](https://github.com/realchendahuang/tonenote/blob/ab53e32b0b7f7c818d05b0ff52fe83e9e0833479/LICENSE) and [models.dev](https://github.com/anomalyco/models.dev/blob/dev/LICENSE) carry the following notices, respectively, with the same permission and warranty terms.

> MIT License
>
> Copyright (c) 2026 unicodef1wn
>
> Copyright (c) 2026 ToneNote Contributors
>
> Copyright (c) 2025 models.dev
>
> Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
> associated documentation files (the "Software"), to deal in the Software without restriction,
> including without limitation the rights to use, copy, modify, merge, publish, distribute,
> sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
> furnished to do so, subject to the following conditions:
>
> The above copyright notice and this permission notice shall be included in all copies or
> substantial portions of the Software.
>
> THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
> BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
> NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
> DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
> OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

## Client fonts · SIL OFL 1.1

[theme.ts](apps/client/src/components/theme.ts) imports unmodified WOFF2 files. [Geist 1.9.2](https://www.npmjs.com/package/geist/v/1.9.2) ([vercel/geist-font](https://github.com/vercel/geist-font)) replaces eta's text face. [JetBrains Mono 2.304](https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip) is used for code and paths. Keep both original licences with the fonts, [Geist](apps/client/assets/Geist-OFL.txt) and [JetBrains Mono](apps/client/assets/JetBrainsMono-OFL.txt). Neither names a Reserved Font Name.

- `apps/client/assets/Geist-Regular.woff2` ← `dist/fonts/geist-sans/Geist-Regular.woff2`:
  45,188 bytes, sha256
  `9b2554b1bab7a16b7e592f24a2928776ee337c1038739f6d09be95e16afcd5aa`.
- `apps/client/assets/Geist-Medium.woff2` ← `dist/fonts/geist-sans/Geist-Medium.woff2`:
  46,444 bytes, sha256
  `5f0af5c55a6853b550e5b70bac054fb70aca977a1d7a3195f5c6953b6b19d553`.
- `apps/client/assets/Geist-SemiBold.woff2` ← `dist/fonts/geist-sans/Geist-SemiBold.woff2`:
  46,420 bytes, sha256
  `adde6a779fb07a4fd4b52bc93d61cdcc8e3a466e6216de8ba7a84ff93fe02068`.
- `apps/client/assets/Geist-OFL.txt` ← `LICENSE.txt`: the licence whole, with the copyright
  notice ("Copyright (c) 2023 Vercel, in collaboration with basement.studio"), 4,368 bytes, sha256
  `930853ee1daa68554d9e35c8a9175affb74f699fad9a5da6ee5ebe76379d9137`.

- `apps/client/assets/JetBrainsMono-Regular.woff2` ← `fonts/webfonts/JetBrainsMono-Regular.woff2`:
  92,164 bytes, sha256
  `a9cb1cd82332b23a47e3a1239d25d13c86d16c4220695e34b243effa999f45f2`.
- `apps/client/assets/JetBrainsMono-Bold.woff2` ← `fonts/webfonts/JetBrainsMono-Bold.woff2`:
  94,588 bytes, sha256
  `c503cc5ec5f8b2c7666b7ecda1adf44bd45f2e6579b2eba0fc292150416588a2`.
- `apps/client/assets/JetBrainsMono-OFL.txt` ← `OFL.txt`: the licence whole, with the copyright
  notice ("Copyright 2020 The JetBrains Mono Project Authors"), 4,399 bytes, sha256
  `30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad`.

## Dependencies and external tools

- [oar](https://github.com/botiverse/oar) · Apache-2.0. The host, remote, runtimes and client manifests pin `@botiverse/oar` 0.155.0. [pnpm](pnpm-workspace.yaml) applies a [Codex patch](patches/@botiverse__oar@0.155.0.patch) that disables inherited MCP servers and verifies tool, sandbox and approval settings for [Leader sessions](packages/runtimes/src/leader.ts). The client [context tray](apps/client/src/pages/chat/context-tray.tsx) imports types. The host and remote run sessions. Coding CLIs are installed separately.
- [nsh 0.9.0](https://github.com/longbridge/nsh/blob/v0.9.0/LICENSE-APACHE) · Copyright 2026 Longbridge, Apache-2.0. The wrapper pins checksums for Linux x64 and both Mac architectures. The CLI is a build tool. Web output includes the nsh runtime and WebAssembly. [Mac packaging](scripts/mac-release.mjs) uses both native runtimes.
- [jsQR](https://github.com/cozmo/jsQR) 1.4.0 · Apache-2.0. The asset generator copies the resolved package entry to `qr-decoder.txt` and renders Yuki's own application icons from [SVG](apps/client/assets/Yuki-Logo.svg) with `@resvg/resvg-wasm`. The [diff viewer](apps/client/src/pages/chat/workspace-diff.tsx) uses [diff](https://github.com/kpdecker/jsdiff) 9.0.0, BSD-3-Clause. Installed notices are in `apps/client/node_modules/jsqr/LICENSE` and `apps/client/node_modules/diff/LICENSE`.
- [Node.js](apps/host/src/ssh/node-runtime.ts) 24.22.3 can be fetched, verified and transferred as a separate official archive for glibc Linux x64 or arm64. [Rust acceleration](docs/rust-acceleration.md) optionally downloads a [huacnlee/cargo](https://github.com/huacnlee/cargo) release on the execution machine.
- [LayerFS 2.0.0](https://github.com/Ephemeral-AI-Lab/layerfs/blob/1a8d46c24de70d217fa95e510c85beb2575ecfc6/LICENSE) · Copyright (c) 2026 Ephemeral-AI, MIT. Yuki [calls the external CLI](packages/reposcan/src/layerfs/cli.ts). No LayerFS binary is in the checkout. The separate [packager](scripts/layerfs-package.mjs) takes a clean build at `1a8d46c24de70d217fa95e510c85beb2575ecfc6`, includes the CLI, daemon, upstream LICENSE and, on Linux, the sealed platform bundle. It produces a SHA-256-named archive and `packages.json` for a trusted host directory (`tools/layerfs/` under the data directory or `YUKI_LAYERFS_PACKAGES`). Supply Linux `target/bundle/sources` separately as described in the [distribution instructions](docs/layerfs-install.md).

## Distribution checks

- **Remote.** Run `pnpm --filter @yuki/remote build` and `pnpm exec node apps/remote/dist/yuki-remote.cjs licenses`. [remote.mjs](scripts/remote.mjs) builds a daemon and a separate relay. It derives notices from esbuild inputs and writes `yuki-remote.meta.json` beside the bundles. The Pi SDK is excluded and [Pi is unavailable remotely](packages/runtimes/src/offer.ts). The notice collector falls back to the root Apache licence for workspace packages without a top-level licence. The resulting MIT-labelled `@eta/*` entries contain Apache text. Include the eta, Orca and Paseo notices separately.
- **Client.** Inspect `apps/client/dist/Yuki/` after `pnpm build:web`. The browser runtime’s `browser.*/LICENSES.txt` lists base64-js, ieee754, buffer and path-browserify. The build copies the fonts and runtime icons without the OFL files or the Orca notice. Check web and native archives separately for the notices above and the licences of bundled dependencies before distribution.
