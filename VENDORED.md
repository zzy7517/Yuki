# Vendored and ported code

Yuki stands on three open-source projects, takes the design of a page from a fourth, ships the
font of a fifth, and wrote the behaviour of its skill library after a sixth. This file says what
came from where, under which licence, and what was changed. It is the record the MIT and OFL
licences ask for: keep it with the code.

## oar — botiverse/oar, Apache-2.0

Yuki uses the npm package `@botiverse/oar`, pinned to `0.155.0`. Every
agent runs through it — it starts the coding CLI (Claude Code, Codex, Pi, …), feeds it the
conversation and reports what it did as events. Yuki's host has no agent loop of its own.

**Bundled into the remote program** (`apps/remote`, built by `scripts/remote.mjs`): the daemon
and its dependencies, oar among them, are built into one minified CommonJS file by esbuild, and
so are `@eta/places`, `@yuki/reposcan` (the repositories by their markers, a task's worktree
and git's environment), `@yuki/runtimes` (the
Cursor CLI adapter and the runtimes the program offers) and the parts of
`@eta/client-contracts` it reads.
The file carries, in itself, the licence text of every package in it — oar's and
`@agentclientprotocol/sdk`'s whole (both Apache-2.0), and the rest MIT, ISC, BSD-2-Clause and
BlueOak-1.0 — and `node yuki-remote.cjs licenses` prints them. Pi's SDK is left out of the build: its `pi` runtime is
reported as not available rather than failing a session later.

## Runtime logos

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

## nsh — longbridge/nsh, Apache-2.0

Not vendored either: the client is an nsh application, built with the nsh CLI (`0.9.0`, the
current release; eta's client was written for `0.7.1`). On Linux x64 a new checkout has it fetched from its release
into `.tools/` and checked against a pinned checksum (`scripts/nsh.mjs`); elsewhere it is
installed as nsh's own instructions say.

## eta — 0xfe-project/eta, MIT

At commit `08321658484692973656d3d18500a3b4f0497a10`. Its licence text is kept whole in
`scripts/vendor/eta-LICENSE`:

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

What Yuki took from eta is its **protocol and its client**: the wire a page speaks with a host,
the shapes they exchange, and the nsh application that draws them. eta's server (its kernel, its
agent loop, its storage, Captain, plugins and providers) was not taken; the host here is written on
Node and runs agents through oar. Its **task board** is the one part of the server that was ported:
tasks are made, moved, linked, written to and put away, and run — each in a worktree of its
project, in a session of its own on a runtime oar starts.

### Copied without a change

- `packages/client-contracts` ← eta's `packages/client-contracts`: byte for byte, tests included,
  but for three files: two with fields of Yuki's own (`src/product.ts`, `src/tasks.ts`) and
  `src/places/github.ts`, which takes no remote helper (see “The projects” under the host below).
  Since then it has targets of Yuki's own, which eta's host does not: `mcp` (`src/mcp.ts`) and
  `skills` (`src/skill-library.ts`, new), both listed in `src/operations.ts` (see “MCP servers” and
  “Skills” below).
- `packages/client-wire-proto` ← `packages/client-wire-proto`: byte for byte.
- `packages/places` ← `packages/eta-places`: byte for byte, the directory renamed, but for
  `Places.list`, which takes a flag of Yuki's own (`files`, after orca's host browser) and then
  names the files beside the directories too: the directories first, both under the one cap, a file
  as `kind: "file"` and never a repository.
- `dprint.json` ← `dprint.json`: so the client keeps eta's formatting.
- `scripts/vendor/` ← eta's `scripts/client-icons.ts`, `scripts/nsh-client.ts` and `LICENSE`: the
  originals, kept beside the Node ports for reference (`ETA_COMMIT` names the commit). orca's
  licence is there too (`orca-LICENSE`, `ORCA_COMMIT`).

### The client: `apps/client` ← eta's `apps/client`

eta's nsh client in its entirety (source, tests, assets), changed as follows. Every file not
named here is as it is in eta at the commit above.

**A fork, not a copy that follows.** The client was taken from eta at the commit above and has been
Yuki's since: what eta's upstream does next is not pulled in, and what this client becomes is
decided here, in [docs/DESIGN.md](docs/DESIGN.md). The commit above says where the code came from,
which is what the licence asks to be kept; it is not a version to move to. A fix or a design worth
taking from eta later is taken as a change of this repository, named here like the rest, under
eta's MIT licence.

**Made Yuki's**

- `nsh.json`: the app's name (`Yuki`), its id (`dev.yuki.client`), its icons, and the three
  camera and local-network strings that name the app. The `eta` URL scheme, the capability lists and the names of the
  process variables are eta's still (see "Not changed" below).
- `package.json`: `@yuki/client`; the scripts call `scripts/nsh.mjs` instead of eta's
  `scripts/nsh-client.ts` (which needs bun); the template and publish scripts were dropped. The
  lint stayed (`client:lint`): `scripts/check-design-values.ts` now runs under Node, over eta's
  rules and cases in `lint/ast-grep/` and two rules of Yuki's own (`copy-em-dash`,
  `copy-hint-length`), and `pnpm check` runs it.
- `src/product.ts` (new): the product's name, where the interface says it.
- `App.tsx` and `src/services/random-uuid.ts` (new): as the app starts, `crypto.randomUUID` is
  made where the page has none. A page opened over plain http at an address that is not loopback
  (a host on the LAN) is not a secure context, and there a message could not be sent at all.
- `assets/Yuki-Logo.svg` (new) and the icon `scripts/client-assets.mjs` writes from it; eta's
  `assets/Eta-Logo.{ico,png,svg}` were removed.
- The word "Eta" as the name of the app in the user's hand, in the message catalogs:
  `src/i18n/index.ts`, `src/i18n/messages/{chat,connection,onboarding,machines,updates}.ts`,
  and where the client said it in code: `src/pages/tasks/creator.tsx`, where what the
  host writes on a task's timeline by itself (a status it gave a parent, an archive, a block) is
  the app's doing, under its own name. What names eta's own host software, its files and its
  services (`eta-host`, the daemon a machine installs, `~/.eta/…`, the token plan, the gateway) is
  left as it was.
- Tests that pin those words: `test/flatpak.test.tsx`, `test/sidebar-alignment.test.tsx`,
  `test/host-update.test.tsx`, `test/machines-remove.test.tsx`, `test/member-inspect.test.tsx`,
  `test/task-creator.test.ts`, `test/task-thread.test.tsx`.

**Ships another font.** eta's client is drawn in a face it ships: three `AKRDWGSCNFM-*.woff2` files
(19 MB — Cascadia Code's Latin, Nerd Font's icons and Alibaba PuHuiTi's Chinese, merged). None of
it is in this repository: PuHuiTi is under Alibaba's own legal notice, which is not the OFL and
does not grant redistributing it; and the three files were most of what a page waited for before
anything showed. The app is drawn in two shipped faces instead (each has its own section below):
Geist for the text people read, JetBrains Mono for what machines name, with the system's fonts
after them for what those faces have not.

- `src/components/theme.ts`: the font imports are Geist's and JetBrains Mono's. `systemFont` there
  (Geist, then the system's faces for Latin, then the system's Chinese face) is behind the text
  people read, and `monospaceFont` (JetBrains Mono, then a monospace stack, then the system's
  Chinese face) behind what machines name: each is the one place its shipped face goes first. Its
  comment says how.
- `assets/`: `AKRDWGSCNFM-{Regular,Light,Bold}.woff2` and their three notices, `InterVariable.woff2`
  and `Inter-OFL.txt` were removed; the three JetBrains Mono files and the four Geist files are
  there instead.
- `src/pages/chat/widgets/widget.tsx`: the font imports and the loop that sent their bytes to an
  embedded widget. The frame is still drawn in the system's fonts: nothing sends it the face.
- `src/components/index.ts`: `appFont` went with the face.
- `src/pages/settings/appearance.tsx`, `src/i18n/index.ts`: the font fields' placeholders and hints
  name the shipped font (`shippedFont`), as eta's named its own.
- `test/font.test.ts` (new): the stack begins with the shipped face, and Appearance's placeholder
  is that face's name.

**Settings availability.** The client uses the host's advertised operations to select the
settings it displays. Yuki omits eta's ACP configuration editor. A machine can still offer
custom runtimes under `acp.<id>` through the regular runtime list.

- `src/services/features.ts` (new): what the host serves, read from its `hello`. The inbox
  ("Pending") follows its own calls (`inbox.*`), not `tasks.*`: a host may serve a task board that
  never asks a question.
- `src/navigation/{routes.ts,sidebar.tsx,tablet-rail.tsx,phone-tabs.tsx}`, `src/pages/more.tsx`,
  `src/app/workspace.tsx`: the sections (Captain, Tasks, Routines, Plugins) by feature.
- `src/pages/chat/{conversation.tsx,conversation-panel.tsx,conversation-info.tsx,composer.tsx}`:
  the Tasks tab and section, and the attach button.
- `src/pages/settings/{overview.ts,navigation.tsx}`, `src/pages/settings/agents/form.ts`: the
  settings sections (Model services, Network, MCP servers, Skills, Plugins,
  Tasks, Update), and an agent's runtime list without eta's own runtime unless the host has it.
- `src/services/host.ts`, `src/pages/connection/{index.tsx,connection-errors.tsx,phone-form.tsx}`
  and `src/i18n/messages/connection.ts`: the host is called a host ("Connect to a host first."),
  and the first page's words are Yuki's.

**What this host does not serve.** Yuki's host registers `places`, `projects`, `sshHosts`,
`tasks`, `workspaces`, `inbox`, `agents`, `conversations`, `sessions`, `mcp` and `skills`, so of
the keys in `src/services/features.ts` only `projects`, `sshHosts`, `tasks`, `workspaces`,
`pending`, `mcp` and `skills` are on. The others stay false against it, and what they leave out is
unreachable. It is still in the
repository (the routines pages are the base for the scheduled work in `todo.md`, and a key turns
on again when a host serves it), so a search for "task" or "agent" lands in it: this is the list,
with the key that keeps each part out.

| Key           | What a host would have to serve        | What is left out                                                                                                                   | Where it is                                                                                                                                                                |
| ------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `captain`     | `captain.*`                            | Captain's card and page, its review, its share of Pending                                                                          | `src/navigation/captain.tsx`, `src/navigation/captain-context-ring.tsx`, `src/pages/chat/captain-review.tsx`, parts of `src/pages/chat/{conversation,message,pending}.tsx` |
| `routines`    | `routines.*`                           | The Routines section and its editor                                                                                                | `src/pages/routines/` (9 files)                                                                                                                                            |
| `plugins`     | `plugins.*`                            | The Plugins section, the market, the plugin and skill editors of eta's                                                             | `src/pages/plugins/` (26 files), `src/pages/settings/plugins.tsx`, `src/pages/settings/agents/plugins.tsx`                                                                 |
| `models`      | `providers.*`, `llm.*`                 | Model services, model sources, a provider's detail, an agent's model fields                                                        | `src/pages/settings/models/` (9 files), `src/i18n/messages/model-sources.ts`                                                                                               |
| `upgrade`     | `upgrade.*`                            | Update of the checkout the host runs from (its page and the screen of the update under way); the app updating itself was taken out | `src/pages/settings/updates/` (3 files), `src/app/upgrade-overlay.tsx`, `src/services/upgrade-watch.ts`                                                                    |
| `attachments` | `conversations.attach`, `tasks.attach` | The shared composer and the task description editor                                                                                | parts of `src/pages/chat/composer.tsx`, `src/pages/tasks/description-box.tsx`                                                                                              |

**MCP servers.** The host keeps one catalog (`mcp`, `src/pages/settings/mcp/`): a name, a stdio
command or an http/sse URL, whether it is on, and which agents receive it. The page adds, edits,
removes and ticks agents. OAuth tokens and header values stay on the host; the page shows whether
a URL is signed in, and not the token. A new session of a ticked agent is given one
router entry beside the task tools (`mcp__yuki__*`, left as they are). The same stdio command is
one process, stopped after ten minutes with no call. A command marked direct is started by that
session in its project directory, not in the shared process. More than ten tools, for a runtime
the host cannot tell searches for itself, are `find_tools` and `call_tool`. A URL that needs a
sign-in is signed in once on the host; sessions call it through the router. Agent config files
are read, never written: since 2026-12-15 the page is a library in Magpie's shape (see Magpie
below). Each server is asked for its tools and its row says how that went (`src/mcp/check.ts`),
with the tools and a switch for each under its status; agents are ticked on the row; the servers
the runtimes keep in their own configuration files are listed (`src/mcp/found.ts`) and brought in
as copies; the official MCP Registry is searched (`src/mcp/market.ts`) beside a few the host
names itself; the editor takes a `.mcp.json`; and the sign-in waits for the browser on a loopback
address of its own. A saved value is never sent to the page: a line left empty keeps it.

**Skills.** The host keeps one library (`skills`, `src/pages/settings/skills/`): a skill is a
folder with a `SKILL.md`, added from a folder on the host's computer (copied in; the folder is not
read again) or from a git address (fetched). Settings lists them by name, with their description,
where each came from and the agents it is ticked for; one is opened to edit its `SKILL.md`, to
tick agents, to see where it is placed, to update or remove it. A ticked agent's runtime gets the
skill in the skills folder it already reads, as a link to the library's folder, so that a change
made once is what every runtime reads next; where no link can be made, a marked copy. One runtime
has one skills folder a computer, shared by every agent of that runtime on it, and the page says
so. Something of the same name that the host did not put there is never touched: the page shows
a conflict and the user chooses. A git skill is checked for updates by hand; one changed in the
library is not replaced without asking, and what was changed goes to the backups first. A
project's page gives it skills of its own, in `.claude/skills` and `.agents/skills` inside the
project. Since 2026-12-15 the list is a library in Magpie's shape too: agents are ticked on the
row; skills are looked for in a folder or a repository and chosen from what is found
(`src/skills/more.ts`); those in the agents' own skills folders are listed and brought in, the
original kept under `skill-origins` and a link left where it was; a new skill is made from its
name and a line; every repository is looked at and updated at once; and skills.sh is searched
(`src/skills/market.ts`). eta's pages under `src/pages/plugins/` stay behind `plugins`, which a
`skills` target no longer turns on (until 2026-12-14 it did). The behaviour is Magpie's (see
Magpie below); none of its code is here.

**Artifacts are gone, not behind a key.** eta's artifacts (versioned pages an agent publishes, with
a preview, PDF export, ZIP download and a public share) are deleted from this client rather than
kept out by `features.artifacts()`: nothing on this host publishes one (`publish_artifact` is not
among the tools an agent has here), so there was nothing for any of it to draw. `src/pages/chat/
artifacts/` (10 files), the Artifacts tab of the conversation panel and of the info sheet, the
artifact row in a reply, the artifact preview on a task, its i18n catalog
(`src/i18n/messages/artifacts.ts`) and its test are gone; a sentence of a task's timeline that
names one still reads, as text. The file saver those screens used is not: a message's file still
saves (`src/services/file-saver.tsx`, from `src/pages/chat/artifacts/file.tsx`), and its files go
to `${dataDir}/saved-files` now. The wire vocabulary of the protocol (`packages/client-contracts`)
is untouched.

Behind no key, and reached only by a link of the `eta://template` scheme or a page's
`?template=`: the template gallery, `src/pages/templates/`, whose Import makes an agent from a
bundled catalog with a model, which this host has none of.

**One sentence of the board's.** `src/i18n/messages/tasks.ts`: the empty board no longer says that
an agent proposes a task in a conversation and gets to work once it is confirmed. On this host
nothing proposes a task (the tools an agent has in a conversation are not ported): it says to make
one with “New task” and pick who does it, that a task needs somewhere to work (a conversation, or a
parent task), and that every change to it is kept in its timeline.

**The projects page.** eta's client has no page for projects: to it a project is the directory a
conversation is started in, chosen in the New conversation picker. Yuki adds a page of its own,
with the ways of adding one that orca's Add project menu has, and the look of multica's Projects
page; the design is borrowed, and none of multica's code is (its licence does not allow it — see
below). New: `src/pages/projects/{projects,project-detail,add-project}.tsx`,
`src/pages/projects/project-failure.ts`, `src/i18n/messages/projects.ts`. Changed: `src/navigation/{routes.ts,location.ts,phone-tabs.tsx}`
and `src/components/{icons.ts,empty-art.ts}` (the Projects entry, before Tasks, shown for a host
that registers `projects.add`); `src/services/features.ts`; `src/app/workspace.tsx` (the page, and
a task made from it); `src/pages/tasks/{tasks.tsx,new-task.tsx,task-workspace.tsx}` (the board
with one project's tasks alone, the Project filter on the Tasks page, and a new task that belongs
to a project and is not asked for a conversation); `src/i18n/{index.ts,messages/index.ts}` and
`src/i18n/messages/tasks.ts` (the empty board's sentence, above).

**Not changed, on purpose.** Each is a wire format or a stored key, and renaming one is a
migration, not a find and replace:

- the `eta` URL scheme (`eta://…` links between the apps) in `nsh.json`;
- the `eta.*` storage keys of the client (`eta.language.v1`, …);
- the header the phone app sends its token in (`X-Eta-Token`), which the host also reads;
- `icon.iconset/`, `dmg/` and `dmg.json`, which are still eta's artwork and names;
- the first-run flow of the native apps, which still names eta's host binary (`eta-host`,
  `eta-bootstrap`).

### Ported into the host (`apps/host`)

Rewritten in TypeScript on Node for a host without eta's kernel, with eta's decisions kept. Each
file's header says what it took.

- `src/pipe/*` (the socket, the registry, the ring, the pacer, the state sender) ←
  `packages/eta-server/src/{connection,registry,ring,pacer,state-sender}.ts` (`createConnection`,
  `serveWire`, `WireService`).
- `src/pipe/types.ts` ← the contracts of `packages/eta-plugin-sdk`.
- `src/access.ts` (the origin check, the token gate, the cookie) ←
  `packages/eta-server/src/access.ts`.
- `src/wire.ts` (`op`, `publish`, `Refusal`) ← `apps/eta/src/wire.ts`.
- `src/conversations/briefing.ts` ← `apps/eta/src/conversations/briefing.ts`. Changed for
  [ADR-0004](docs/adr/0004-project-leader-shared-context.md): a "context cleared" divider starts
  an agent over only when the divider names it (`data.agents`; one divider sits in every agent's
  timeline of a project's chat), and the header's one line about a shared context is Yuki's own.
- `src/tasks/conversation-tools.ts` — "ported in spirit" from eta's `conversationTools` (see its
  header). Yuki's own since [ADR-0004](docs/adr/0004-project-leader-shared-context.md): the
  `scope: "leading"` and `view: "open"` readings of `list_tasks`, the roles and occupations in
  `list_agents` / `list_projects`, and the three tools of `src/collab/` it serves with.
- `src/conversations/views.ts` ← `apps/eta/src/conversations/views.ts`.
- `src/conversations/store.ts` ← the table shape and the reading rules of
  `apps/eta/src/conversations/{store,timeline}.ts`.
- `src/conversations/engine.ts` ← the rules of `apps/eta/src/conversations/engine.ts`
  (`judgeMention`, the wake budget); changed where its header says.
- `src/conversations/reply.ts` ← `runBlocks`, `splitReply` and `savedTools` of
  `@eta/client-contracts`.
- `src/sessions/fold.ts` ← the translator, `packages/eta-runtime-oar/src/translate.ts`.
- `src/sessions/index.ts` ← in its decisions, the oar delegate
  `packages/eta-runtime-oar/src/delegate.ts`; and, for a task's session (`forTask`), the decisions
  of `apps/eta/src/session-owner.ts` on what a session belongs to. Of Yuki's own, where eta
  keeps a busy session to its next wake (`saveAgent`, `applySettings`): a task's session that a run
  is working in is left to the run when its agent's model or runtime changes, and takes the change
  when the run is over (`remodel`, `retireAgent`, `runOver`); and a task's sessions are let go and
  stopped being shown when the task is deleted (`forgetTask`). A session on `claude` is opened
  without Claude Code's own `AskUserQuestion` (`disallowedToolsFor`): a task's question is
  `ask_user`'s (`src/tasks/questions.ts`), and that tool's question would wait where nothing
  answers it.
- `src/sessions/context.ts` ← `packages/eta-server/src/session-context.ts`, the usage and turn-end
  cases of the translator, and `packages/eta-runtime-oar/src/claude-context.ts`.
- `src/sessions/failure.ts` ← in its turn, `describeFailure` of
  `packages/eta-core/src/kernel/failure.ts`.
- `src/runtimes.ts` (`effortFor`) ← `packages/eta-runtime-oar/src/models.ts`.
- `src/places.ts` ← on `@eta/places` (eta's package, whole). Changed: `clone` refuses a `name`
  that is not one folder's own (a slash or `..` in it), as orca's does; eta took any.
- `src/machines.ts`, `src/product.ts` ← eta's views (`MachineView`, the product's op names), so a
  client lifted from eta needs no change to call them.
- `src/http.ts` (a built web client on the port) was written for Yuki.

**The task board, and the running of its tasks.** eta's board and its runner; each file's header
says what it took and what it changed. Left out of all of it: the conversation's task cards and
their drafts, Captain, eta's several machines, the tools
an agent has in a conversation (so nothing proposes a task there: a task is made from the page),
the steps block, usage by run, and an executor's `create_subtask`. Not of eta's, though eta asked
such questions too: the questions an executor asks the user, which are this host's own
(`src/tasks/questions.ts`, below).

- `src/settings.ts` ← the `SettingStore` of `apps/eta/src/settings/store.ts`: a key and a JSON
  value, in the same `setting` table the recent places are kept in; and several settings kept as
  one write (`transaction`), for the board's.
- `src/migrations/0002-tasks.sql` ← the tables `task`, `task_activity` and `task_dependency` as
  eta's migrations left them (`0009`, `0034`, `0039`, `0051`, `0052`, `0054`), without Captain's
  two columns and without the table of runs.
- `src/migrations/0003-task-runs.sql` ← the table `task_run` as eta's migrations left it
  (`apps/eta/src/migrations/0034`, `0036`, `0038`, `0048`, `0051`), without two columns:
  `session_key` (a session is a row of this host's, not a file kept under a key) and
  `usage_counted` (no usage is counted by run). One column is Yuki's own: `session.task_id`,
  which says a session is a task's. eta files those under a key of their own
  (`apps/eta/src/session-owner.ts`); here the row says it, so nothing that looks a conversation's
  session up by its conversation finds a task's. Three indexes of it that no query reads are
  dropped again by `0005-unused-indexes.sql`; `0003` itself is left as applied.
- `src/tasks/status.ts` ← `apps/eta/src/tasks/status.ts`, as it is.
- `src/tasks/graph.ts` ← `apps/eta/src/tasks/graph.ts`; a task's branch is
  `yuki/task-<number>`, where eta's is `eta/task-<number>`, or, when another task of the
  repository has that name, `yuki/task-<number>-<the project's mark>` (a
  repository is shared by every host and project that lists it, and numbers are a host's own),
  the names read of `@yuki/reposcan` (`branches.ts`), which the remote program makes the
  worktree's branch by too;
  a task that builds on another starts at the branch that one's worktree is on, whichever it is.
- `src/tasks/store.ts` ← `apps/eta/src/tasks/store.ts`: the rows go through this host's `Store`
  (`store.ts`), not bun:sqlite; Captain's columns are gone; and what only a task card reads
  (`lastComment`) and writes (`annotate`) went with the cards.
- `src/tasks/assignee.ts` ← `apps/eta/src/tasks/assignee.ts`, without the refusal that is
  Captain's, reading the agents and the conversations through this host's classes.
- `src/tasks/archiver.ts` ← `apps/eta/src/tasks/archiver.ts`: the settings are kept through
  `src/settings.ts`; the look at startup and the hourly one can be left off for a test, which then
  hands in the time to read (`timer`, `now`, as `product.ts` and the tests' `World` pass them);
  and the four writes that keep the settings are one transaction (eta writes them one by one). A
  change of the settings puts away what is due under the new one at once, as in eta.
- `src/tasks/archived.ts` ← `apps/eta/src/tasks/archived.ts`, as it is.
- `src/tasks/runs.ts` ← `apps/eta/src/tasks/runs.ts`: the rows go through this host's `Store`.
- `src/tasks/board.ts` ← `apps/eta/src/tasks/board.ts`, without the cards' `create` (only an
  agent's tool calls it), the refreshing of cards in the same write as a change; the attachments'
  hooks
  (`imagesUnseen`, `artifactPublished`, `artifactsChanged`); and what belongs to Captain and to
  several machines. Three of Yuki's own: a comment's files are kept by this host's own module
  (`attachments.ts`), claimed in the write that records the comment, rather than by eta's; the news
  of a change waits until
  the outermost write is in, so nobody is told of a change that was rolled back (eta tells from
  inside its nested transactions); after a write, every task whose page reads the changed one is
  told of it, whether or not its own status moved (`#readersOf`), where eta tells of a parent
  only when its status moved, so a parent's page that was open grew stale as its subtasks moved;
  and a base a task names that git would take for an option is refused, an empty one being none
  (eta keeps the empty string, and never derives a base for a task that sent one). A parent made
  done by its subtasks keeps its worktree until it is archived, as in eta.
- `src/tasks/workspace.ts` ← `apps/eta/src/tasks/workspace.ts` (`prepareWorktree`,
  `removeWorktree`): not one shell script over a machine's transport but git run in a child
  process here (`execFile`, with the git the host was given), since this host has the one machine
  the project is on. The rules are `@yuki/reposcan`'s (`worktree.ts`, `branches.ts` there),
  the same the remote program applies on an SSH machine, where each had a copy: the branch is
  `yuki/task-<number>`, or the next of the task's names when
  another task of the repository has that one; a worktree found
  again is reported on whatever branch it is on, and one whose task had a branch is made again on
  it; and a failure is a sentence for a task's timeline (`WorktreeFailure`), saying which way it
  went (a branch another worktree has, a base that is not there, anything else), where eta's is a line for its
  shell: the project's path and git's own words go to the host's log, and a git that is not there
  is said to be that (eta's one sentence, of a project that is no repository, is for both). What
  is this file's own is how git is asked here, and that in the environment `git.ts` gives git
  (`gitEnv`). The two programs did not say quite the same of a failure, nor read git's answer of
  whether a directory is in a work tree the same way; both are one now, and of the build is where
  a page reads git's own words alone.
- `src/tasks/runner.ts` ← `apps/eta/src/tasks/runner.ts`. The rules are eta's: the queue and its
  reasons (three of the four: the one machine here is never away or offline), the two at once on a
  machine, how a run starts, how a comment reaches a run, the continuation
  against the rerun, a parent that does not run itself,
  the gate of dependencies, the worktree that stays, and the recovery after a restart. Of the
  three prompts (a first run, a continuation, an agent that was mentioned), the third is eta's
  word for word, and the first two differ in their reporting alone: how a run reports is this
  host's wording, of three tools (`questions.ts`, below) where eta names two. An ordinary answer ends the run without
  a reminder or a task report. Changed: a run's session is this host's, a row owned by the task (`sessions/index.ts`) that is
  opened on the agent's runtime through oar, and told the agent's standing instructions as a
  conversation's session is; one machine, so nothing is told of a run elsewhere; one sentence is
  added to the first and the continuation prompt, under "Where you work" (a worktree is a new
  checkout, without the files the project ignores); and what is left out is what its header
  lists — the hooks around a run, usage by run, files with a comment, the failures of several
  machines, and the watch on a session's activity, which eta's Captain reads and nothing here
  does. Five more of Yuki's own, each in the header too: every sentence a run ends with is one
  a page shows (the client's rule), with git's and the runtime's words in the host's log, and on
  an SSH machine in that host's Details too; a run
  that is going when its task is made done, cancelled or archived ends with that on the timeline
  ("The task is cancelled."), where eta writes "Stopped by the user." of each; what a run's tools
  say after the run was stopped is not written, though its last turn is still going for a moment
  (eta takes a late `finish_task`); `detach` waits no longer than a grace, as the engine's
  shutdown does; and a finished task's worktree, whose removal was asked while its machine was
  away, is asked for again as the machine is linked (eta's one machine is never away). A run that
  asked the user (`ask_user`) ends as a completed one that asked: nothing is reminded, where eta's
  run waits in place for the answer.
- `src/tasks/questions.ts` (new): the questions an executor asks the user (`ask_user`), on a table
  of its own (`src/migrations/0011-task-questions.sql`). This host's own, where eta asks inside
  the run: there the run waits where it is, with a deadline it does not set by default, and what
  was still waiting when the host stopped is expired. Here the question ends the run as a
  completed one that asked and blocks the task; the answer is a comment of the user's, which wakes
  a run in the session that asked, or goes into the run that asked if it is still going. One
  question waits for a task, with no deadline. What is eta's is the shape a page draws (the
  client contracts' `inbox.ts`, and the client's cards), which this host serves as it is.
- `src/tasks/tools.ts` ← `apps/eta/src/tasks/tools.ts` (the executor's `runTools`, a mentioned
  agent's `mentionedTools`, and the reading they share) and `packages/eta-runtime-kit/src/
  host-tools.ts`. The words a model reads are eta's, but for `ask_user`, a tool of this host's
  own, and for what `finish_task` and `comment_task` say of it. Changed: a tool is an oar host tool, served
  with oar's `serveMcpTools`, under the name `mcp__yuki__<tool>`; a server of its own for each
  task session; the tools that write do so only for a run that is going of its own will, since
  one that was stopped is in its last turn for a moment yet; and nothing of `create_subtask`,
  `list_tasks`, `conversationTools`, the tools that answer a question, or artifacts.
- `src/tasks/index.ts` ← `apps/eta/src/tasks/plugin.ts` and the `workspaceChooser` of
  `apps/eta/src/tasks/workspace.ts`: no cordis, so it is a class that registers on `wire.ts`
  (`Tasks`, made by `product.ts`); the actions of what is not here are not registered (`usage`,
  `attach`, `unattach`, `attachment`); the drafts an agent proposes are a row of the conversation's
  timeline and the user's two answers to it (`src/tasks/drafts.ts`, `confirmDraft`,
  `discardDraft`), where eta's also came from Captain and from a conversation's agent; whether a
  project is a git
  repository is asked of the git the host was given (`ProductDeps.git`, the one its clones run
  with; the machine's `git` unless a test says another) in a child process, not over a transport;
  and of the `workspaceChooser` only the half a user's task meets is here. A user's task is never
  refused its workspace, as in eta: what the call asks for is kept as said. The chooser's refusal
  of a worktree where there is no repository meets only an agent's proposal, and comes back with
  the agents' tools in a conversation, when those are.

**The projects.** Written for Yuki, on rules taken from orca (see orca below); each file's
header says which.

- `src/git.ts` (new): what a directory is, asked of git in a child process — orca's probing of a
  repository with its reading of the markers ported (see orca below), and the `git init` and empty
  first commit of its `repos:create`. `runGit` runs git in an environment of its own, as a process
  group that is stopped whole when its time runs out; `pathKeys` is a path as typed and as its
  links resolve.
- `src/projects.ts`: the four passes that find a project already added (orca's `addLocalRepoFromPath`;
  the first two and the race check compare normalized keys, the fourth asks git on the spot of a
  main checkout it never asked), the tasks' count and the last change of a project, and a
  description of up to 10,000 characters (`MAX_PROJECT_DESCRIPTION`).
- `src/product.ts`: the ops `projects.add`, `projects.createFresh` and `projects.update`'s
  `description`; `projects.create` (a conversation's directory, eta's op) records whether it is a
  repository, without merging it to the repository's root as `projects.add` does. `createFresh`'s
  name is one folder's own (`folderNameOk`, in `places.ts`: the places' own rule, and no control
  character, and not `.git`), and a target that is a project already, however its parent is
  spelled, is the project.
- `src/nested.ts` (new): the repositories inside a folder, for adding several projects at once
  (`projects.scanNested`), on the rules of orca's scan before an import (see orca below), read of
  the markers alone. `places.list` names the files beside the directories too when asked
  (`files`), on this machine and on an SSH host.
- `src/migrations/0004-projects.sql`: `project.git` (NULL until git was asked), `project.description`,
  and an index of a task's project.
- `src/tasks/{board.ts,index.ts}`: a task's `projectId` when it is made from a project's page, and
  the field on every task the board lists, so a client can filter a project's tasks without opening
  them.
- `src/tasks/runner.ts`: one section of Yuki's own in the first prompt, “The project”, with what
  the user wrote about the project; the continuation and the mentioned prompts are eta's word for
  word still.
- `packages/client-contracts/src/{product,tasks}.ts`: the fields above on `ProjectView`
  (`git`, `description`, `tasks`, `lastActivityAt`), `ProjectActions`, and `projectId` on a board
  task and on `tasks.create`.
- `packages/client-contracts/src/places/github.ts`: `isCloneable` takes a remote by what git
  reaches itself (`https`, `http`, `ssh`, `git`, `file`) and no remote helper (`ext::…`, `fd::…`),
  which git runs a program for; eta took any protocol git-url-parse read.

**The skills.** Written for Yuki, on the behaviour of Magpie's library (see Magpie below); each
file's header says what it is for.

- `src/skills/{index,catalog,place,frontmatter,files,git-source,backups,project}.ts` (new) and
  `src/migrations/0026-skill-library.sql`: the library (`<data dir>/skills/<id>/`), its rows
  (`skill`, `skill_kept`, `project_skill`) and the target `skills`: the ops `add`, `remove`, `read`,
  `save`, `setAgents`, `resolve`, `checkUpdate`, `applyUpdate`, `addToProject` and
  `removeFromProject`, and the sections `list`, `roots` and `projects`. Where a skill is placed is
  not kept: it is read from the disk each time a view is made. Each runtime's skills folder is
  named once (`SKILL_ROOTS`, in `place.ts`), checked against oar's readers and the CLI's own. A
  placement is this host's when it is a link whose text is the library's folder, or a folder
  holding `.yuki-skill.json`; anything else there is a conflict and is never touched. What is taken
  away goes to `<data dir>/skill-backups/` first (the newest thirty stay).
- `src/git.ts`: `runGit` takes an environment of the caller's, for a fetch of an address a user
  typed (`skills/git-source.ts`: no prompt of any kind, no shell, the address after `--`,
  `ext::` never allowed, a link checked out as the text it holds).
- `src/product.ts`: an agent whose runtime changed, and an agent deleted, reconcile the placements
  again.
- `src/host.ts`: `startSkills`, beside `startMcp`.

### Ported to Node

eta's scripts need bun; these do the same work in Node, for a checkout with pnpm alone:

- `scripts/nsh.mjs` ← `scripts/nsh-client.ts`: the pinned nsh CLI (`0.9.0`), run natively where it
  runs and in a container where the system's C library is older than nsh's Linux binary needs,
  fetched from nsh's release where its checksum is pinned here. The web target is what Yuki
  uses; the staging eta's script does for native packages (icons by platform, signing,
  publishing) is not ported.
- `scripts/client-assets.mjs` ← `scripts/client-icons.ts` and the asset copies of
  `scripts/nsh-client.ts`: the icons `nsh.json` names, written from Yuki's own logo.

## Geist — vercel/geist-font, SIL OFL 1.1

Vendored: the face of the text people read in the client, first in `systemFont`
(`apps/client/src/components/theme.ts`). Version `1.9.2`, the `geist` package of the npm registry
(<https://www.npmjs.com/package/geist/v/1.9.2>; its source is <https://github.com/vercel/geist-font>),
and kept as it is, byte for byte: no glyph added, taken out or changed, so nothing here is a
Modified Version and the name is kept. Four files, and nothing else of the package:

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

The licence is the SIL Open Font License 1.1, on the terms the JetBrains Mono section below
says of its own. It names no Reserved Font Name.

What it has: Latin in both of its ranges, the punctuation and the signs of prose, arrows and
mathematical signs (728 codepoints). What it has not: Greek and Cyrillic, the keyboard's signs
(⌘ ⏎), the marks of an interface (✓ ✗ ■ □), Chinese, Japanese and Korean, and emoji. The
client's stack names the system's faces after it and those fill each missing glyph in. Three
weights, Regular (400), Medium (500) and SemiBold (600), each its own file: nsh registers an
imported font under the family name of the file, and all three say `Geist`. It is a proportional
face, with no fixed advance: what has to line up in a column is set in JetBrains Mono instead.
One place is not drawn in it: the frame a widget runs in is a document of its own (under "The
client" above).

## JetBrains Mono — JetBrains/JetBrainsMono, SIL OFL 1.1

Vendored: the face of what machines name in the client (code, a path, a branch, a hash, a
shortcut), first in `monospaceFont` (`apps/client/src/components/theme.ts`). Version `2.304`,
from the archive of its release
(<https://github.com/JetBrains/JetBrainsMono/releases/download/v2.304/JetBrainsMono-2.304.zip>),
and kept as it is, byte for byte: no glyph added, taken out or changed, so nothing here is a
Modified Version and the name is kept. Three files, and nothing else of the project:

- `apps/client/assets/JetBrainsMono-Regular.woff2` ← `fonts/webfonts/JetBrainsMono-Regular.woff2`:
  92,164 bytes, sha256
  `a9cb1cd82332b23a47e3a1239d25d13c86d16c4220695e34b243effa999f45f2`.
- `apps/client/assets/JetBrainsMono-Bold.woff2` ← `fonts/webfonts/JetBrainsMono-Bold.woff2`:
  94,588 bytes, sha256
  `c503cc5ec5f8b2c7666b7ecda1adf44bd45f2e6579b2eba0fc292150416588a2`.
- `apps/client/assets/JetBrainsMono-OFL.txt` ← `OFL.txt`: the licence whole, with the copyright
  notice ("Copyright 2020 The JetBrains Mono Project Authors"), 4,399 bytes, sha256
  `30f0c136e3c88e422d0791acd97238870f9054a9729bc34cf2ff0d4ed8cac4ad`.

The licence is the SIL Open Font License 1.1. The font is not under this repository's Apache-2.0
and does not need to be: the OFL lets it be bundled and redistributed with software as it is,
provided each copy carries that notice and that licence, which is what the third file is for. It
names no Reserved Font Name.

What it has: Latin, Greek and Cyrillic; the arrows, box-drawing, block elements, geometric shapes
and mathematical operators a terminal shows; the keyboard's signs (⌘ ⌥ ⇧ ⏎) and a few others
(✓ ✗ ⚠). 1,363 codepoints, and a fixed advance of 0.6 em (the combining marks aside), so columns
line up wherever it is drawn. What it has not: Chinese, Japanese and
Korean, their punctuation included (，。：「」 are not in it), and emoji. The client's stack names
the system's fonts after it and those fill each missing glyph in, so Chinese and emoji are each
system's own. Two weights only, Regular (400) and Bold (700): where the client asks for 600 in
monospace, 600 is drawn with the Bold file. No italics, nothing lighter or heavier. Its code
ligatures
(`calt`: `=>`, `!=`, `>=`, `->` are each one glyph) are in the files and on wherever the face is
drawn; nsh has no setting to switch them off. Two places are not drawn in it: the text people
read, which is Geist's (the section above), and the frame a widget runs in, a document of its own
(under "The client" above).

## orca — stablyai/orca, MIT

At commit `8d834cd31c1668b6362fffcca2105dd734baedcb` (`scripts/vendor/ORCA_COMMIT`). Its licence
text is kept whole in `scripts/vendor/orca-LICENSE`:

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

Nothing of orca is vendored. Two kinds are taken from it, in `apps/host/src/git.ts`,
`apps/host/src/projects.ts`, `apps/host/src/nested.ts` and the projects ops of
`apps/host/src/product.ts`, and its SSH hosts are ported into `apps/host/src/ssh/`; each header
names the orca file it follows.

**Ported, function for function**, in TypeScript and async where orca is sync: the reading of a
repository's markers when git cannot say, in `apps/host/src/git.ts`, from
`src/main/git/repositories/discovery/repo-git-marker-scan.ts` (all paths under `src/main/` and
`src/shared/`):

| here                   | orca                                                                                                                                      |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `markerRoot`           | `scanGitMarkerSync`                                                                                                                       |
| `markerAbove`          | `scanGitMarkerAncestorsSync`                                                                                                              |
| `insideDotGit`         | `isInsideDotGitMarker`                                                                                                                    |
| `sameEntry`            | `pathsReferToSameEntry`                                                                                                                   |
| `worktreeMarker`       | `scanWorktreeMarkerSync`                                                                                                                  |
| `gitDirectoryNamed`    | `parseGitdirFile`, with the two helpers it calls (`shared/git/metadata/gitdir-marker-payload.ts`, `git-metadata-path.ts`) written into it |
| `isGitDirectory`       | `hasValidGitDirectorySync`                                                                                                                |
| `isCommonGitDirectory` | `hasValidCommonGitDirectorySync`                                                                                                          |
| `isBareRepository`     | `hasValidBareRepoMarkerSync`                                                                                                              |
| `configValue`          | `normalizeGitConfigValue`                                                                                                                 |

The regular expressions and the list of git's false values are the same. Left out: the WSL paths
`resolveGitMetadataPath` translates for a Windows reader.

**Rules, rewritten:**

- The probing of a directory (`repo-detection.ts`: `inspectGitRepoForRegistration`, `probeGitRepo`,
  `mainRepoPathFromProbe`): `git rev-parse --is-inside-work-tree --is-bare-repository` is a sure
  answer when the pair is clean, anything else is not sure and the filesystem's own markers are
  read instead; the root of the work tree is git's `--show-toplevel`; a linked worktree is told by
  its git directory lying apart from the common one, and its main checkout is found. What is done
  with that is Yuki's (`projects.add`'s fourth pass): the worktree is merged into a project
  only when its main checkout is one already; a main checkout that is not a project leaves the
  worktree a project of its own, as orca's `addLocalRepoFromPath` leaves it.
- `normalizeRuntimePathForComparison` (`shared/file-access/cross-platform-path.ts`) → `compareKey`:
  a key to compare paths by (NFC, one separator, no trailing slash, case folded on a Windows root
  only); and `getSavedProjectPathKeys` (`repo-clone-path.ts`) → `pathKeys`, a path as typed and as
  its links resolve, so a project is found again however its parent is spelled.
- `addLocalRepoFromPath`: a path must exist and be a directory; four passes find a project that is
  already added (the path as typed, the work tree's root, the real path, and the main checkout of
  a linked worktree); a directory that is not a repository is a project too.
- The git half of `repos:create` (`src/main/ipc/repos/repo-creation-handlers.ts`): a name that is
  not empty, has no slash in it and is not `.` or `..`; a target that is empty or not there;
  `git init`, then an empty first commit because a worktree needs a HEAD; the failure that says
  git has no author is told apart from any other; and on a failure only what was made is removed.
- The scan of a folder for the repositories in it (`src/main/project-groups/nested-repo-discovery.ts`
  and `nested-repo-scan-rules.ts`, `scanNestedRepos`) → `apps/host/src/nested.ts`, `scanNested`:
  breadth-first; a link not followed; a repository, once found, not looked into; the folders a
  project holds without being one (`node_modules`, `dist`, …) and a version control's own passed
  over; a hidden folder looked into directly under the folder asked of and nowhere deeper; the
  folders up to three below the one asked of read, and a repository in any of them found; at most
  a hundred. Changed: git is never asked, the markers are read alone (`markedRepository`, of
  `git.ts`), where orca asks git of the folder asked of; no `.gitignore` is read, where orca skips
  what one names; and the walk says so when its depth left a folder unopened (`truncated`), where
  orca's says so only of its count.
- `nonInteractiveGitEnv` (`git-environment/git-process-env.ts`): git's words in English whatever
  the machine's language, and no prompt of any kind. `ownedPosixGroup`
  (`process-capture/exec-file-capture.ts`): a git that does not answer in time is stopped with
  whatever it started.

**The worktrees' cleanup** — `src/shared/workspace-cleanup/` and the runner that uses it, in
`packages/reposcan/src/cleanup.ts` (what one worktree holds, and taking it away) and
`apps/host/src/tasks/cleanup.ts` (the rules, one verdict per worktree, and the runs):

| here                                      | orca                                                                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `inspectWorktree`, `WorktreeFacts`        | `evaluateWorkspaceCleanup`'s reading of a workspace: its branch, the work not committed in it, how far its branch is ahead, and the ignored files a removal would lose |
| `verdictOf`, `WorkspaceVerdict`           | `evaluateWorkspaceCleanup` (`workspace-cleanup-evaluation.ts`): the rules, the first that matches, and the reason a workspace is kept                                  |
| `keptForIgnoredFiles`, `AtRiskFiles`      | `WORKSPACE_CLEANUP_KEEP_WHEN_VALUES`' `any-local-files`, with the reading of what a `.env` or a local config would lose                                                |
| `takeAwayWorktree`, `WorktreeTaking`      | the removal a run does, and its branch policy (a merged branch goes, an unmerged one stays)                                                                            |
| `leftoverWorktrees`, `removeDeadWorktree` | the candidates orca lists that no session claims, and the ones whose repository is gone                                                                                |
| `RUNS_KEPT`                               | `WORKSPACE_CLEANUP_REPORT_RUN_LIMIT`                                                                                                                                   |
| `WorkspaceCleanupTrigger`                 | `WorkspaceCleanupRunTrigger`, without `cli`                                                                                                                            |

Rules, rewritten: three of orca's five — a finished task's worktree (`inactive`, done as "the task
is done, cancelled or archived" rather than a number of days), a branch whose work has landed
(`merged`, counted in days the task has been quiet), and a task quiet for so long (`unchanged`) —
and the two protections it has (work not committed, and ignored files with no copy in the project's
checkout). A worktree's facts are asked by a scan and kept, and a run reads them again, twice for
one it takes: what the table shows and what is on the disk are not the same thing. A day count is
one of a fixed menu (1, 3, 7, 14; 7, 14, 30, 60, 90) rather than any number up to 3650, and a
branch goes only when the user says so (`deleteMergedBranch`, off by default) — orca deletes a
merged branch as it takes the worktree. Left out: orca's per-project policy (`global` /
`project-off` / `project-custom`), the `archive` action (`WORKSPACE_ARCHIVE_SUPPORTED` is false
there, and Yuki archives tasks, not directories), its rules for automation runs and orchestration
workers (Yuki has neither), the facets, filters and sort of its cleanup table, and its `cli`
trigger.

Changed: git runs in a child process here (`runGit`, with a time limit on each question), not
over orca's transport; what orca has for WSL paths and for a Windows host routing to another git
is left out; and a machine whose git cannot be asked at all says so (`asked`), so “not a
repository” is told from “nobody knows yet”. Yuki's own, beyond orca's: a project added again is
brought back from the put away rather than refused; the user's description of a project, which
orca does not have; git's environment has nothing that would point it at another repository
(`GIT_DIR`, `GIT_WORK_TREE`, …), which orca's does not strip — `@yuki/reposcan`'s `gitEnv`,
which every other git of the host's is given too (the one asked whether a project is a repository,
the one of a task's worktree), and the git of a worktree on an SSH machine; a name that is `.git` or has a
control character in it is refused; and `places.clone` (eta's op) refuses a `name` that is not one
folder's, as orca's clone does.

**The SSH hosts** (`apps/host/src/ssh/`), ported from orca's `src/main/ssh/`, `src/main/ipc/ssh/`
and the form's one file under `src/renderer/`:

| here                                                                                                                                                                            | orca                                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `target.ts`: `parseSshHostInput`, `parsePort`, `isValidPort`                                                                                                                    | `src/renderer/src/components/ssh-host-form/ssh-target-draft.ts`: the same functions, as they are (`parseSshUrl`, `parseSshUrlWithInvalidPort`, `decodeSshUrlUsername`, `parseHostAndOptionalPort` written into them)                            |
| `config.ts`: `parseSshConfig`, `expandSshConfigIncludes`, `loadSshConfig`, `resolveSshConfigHomePath`, `normalizeSshConfigAlias`, `parseSshGOutput`, `expandIdentityFileTokens` | `config/ssh-config-parser.ts`, `config/ssh-config-include-expander.ts`, `config/ssh-config-path-expansion.ts`, `../../shared/remote-runtime/ssh/ssh-config-alias.ts`, `config/ssh-g-config-resolution.ts`, `config/ssh-identity-file-tokens.ts` |
| `failure.ts`: the kinds, the patterns and the next steps                                                                                                                        | `connection/ssh-connect-failure-next-step.ts` and the patterns of `connection/reconnect/ssh-reconnect-error-classification.ts` (`isAuthError`'s rule for "permission denied")                                                                   |
| `hosts.ts`: the rules                                                                                                                                                           | `../ipc/ssh/ssh-target-crud-handlers.ts` (a host is a record), `ssh:testConnection`, `filesystem/ssh-remote-directory-browse.ts` (the listing's `command ls`), `targets/ssh-target-readoption.ts`                                               |
| `hosts.ts`: `routeKey`, `proxyOf` and what the import, and the picker, do with them                                                                                             | `targets/ssh-target-identity.ts` (`sshRouteKey`) and `targets/ssh-target-route-resolution.ts` (`findSshRouteDuplicates`, `RESOLVE_CONCURRENCY`), for system `ssh` alone                                                                         |
| `hosts.ts`: the directory the control sockets go in (`#socketDirectory`)                                                                                                        | `ensurePrivateDirectory` of `system-transport/ssh-control-socket.ts`                                                                                                                                                                            |
| `run.ts`: the arguments, written out                                                                                                                                            | `system-transport/system-ssh-args.ts` and `system-transport/ssh-control-socket.ts`; nothing copied, and eta's `packages/eta-ssh/src/transport.ts` (the key left to OpenSSH, a control socket) as the design                                     |
| `connection.ts`: the ladder of tries, what is stable, what is tried again and what is not, and the time a connection has                                                        | `connection/reconnect/ssh-reconnect-ladder.ts` (`RECONNECT_BACKOFF_MS`), `ssh-reconnect-error-classification.ts`, `connection/ssh-connection-timing.ts` (`STABLE_CONNECTION_MS`)                                                                |
| `askpass.ts`: a word of the user asked while the connection is being made, one at a time, declined when nobody answers                                                          | `connection/ssh-connection-timing.ts` (`SSH_CREDENTIAL_TIMEOUT_MS`); the way of asking is OpenSSH's (`SSH_ASKPASS`), and Yuki's own: orca asks in its own handshake (ssh2)                                                                      |
| `knownhosts.ts`: a key known is taken, one changed is refused with the remedy, one not known is taken and remembered                                                            | `host-keys/ssh-host-key-decision.ts`                                                                                                                                                                                                            |

**Ported, function for function:** the parsing of what a person types for a host; the reading of
`~/.ssh/config` for its concrete aliases (no `*`, `?` or `!` in a pattern, a `Match` block ending
the one before it, `Include` followed with its tokens expanded); what `ssh -G` prints; and the
reading of the directory the control sockets go in (`lstat`, not `stat`, so a link is not followed;
a directory, owned by this user, with no permission for group or other). The regular expressions
are the same. Changed: the home directory, the user and the host name that the tokens expand to
are the caller's to give; and what orca has for Windows' `%ProgramData%` and for a `-F` of a
divergent home is left out.

**Rules, rewritten:** a host is a record and nothing more; tested by connecting, each time it is asked; browsed with
one `sh -c` over a directory, a name a line; forgotten without a file being touched, its projects
kept and claimed back when the same host is added again, as it is described then (what it said of
itself before is not said of it). Imported from the config by its concrete aliases, an alias a host
is already by its name being that host whatever its route; an alias the config does not name
refuses the whole import before anything is added; two names for one way in are one host, as orca's import tells them apart (`sshRouteKey`:
the host name whatever its case, the port, the user as spelled, and the proxy with OpenSSH's
`%h %p %r %n %%` expanded), here for system `ssh` alone: an alias as `ssh -G` resolves it, a host
that came from the config by the same for its alias, and one described by hand by what its record
says, which is what ssh is given for it. A route that cannot be read (ssh could not say, or a
token only ssh expands, or a `ssh -G` not answered within the ten seconds all of a call's have
together) never matches another, and the alias is added as the alias says; at most four `ssh -G`
run at once, each alias once. The picker says an alias is added when a host there is
already is its way in, by the same key (by its alias alone when `ssh -G` could not say), so that
it offers to import none that would come to nothing. A control socket is put in the host's directory only while that
directory is the user's alone, as `ensurePrivateDirectory` reads it: otherwise nothing is shared,
and `-S none` keeps a connection out of a master of the user's config too, as orca's does.
The failure kinds are orca's six (host key, sign-in, refused, name, unreachable, timeout), read
from OpenSSH's own stderr rather than ssh2's errors, the sign-in one by `isAuthError`'s rule
("permission denied" counts only as ssh says it of a sign-in: the ways it offered in brackets, or
asking to try again, since a proxy command of the user's may print the same words); a key's
passphrase is asked of the user here, as orca asks for it, where orca has a kind of its own for
one ssh2 could not unlock; and the sentences are this host's, written for a page to show (one
line, no code, under 240 characters) with a next step for each.

**The kept connection** (`connection.ts`), on orca's connection model: asked for by the user
(`sshHosts.connect`, which returns at once; how it goes is read off the host's `connection`),
made when asked and kept up while they do not say else, and made again when it goes. The ladder
is orca's, `1, 2, 5, 5, 10, 10, 10, 30, 30` seconds, nine tries in a row and then giving up; a
connection that held `STABLE_CONNECTION_MS` (a minute) makes the next drop count from the start;
and the classes are orca's — a sign-in refused and a host's key changed are never tried again,
the rest are. The statuses are the model's, put into words for a page (`disconnected`,
`connecting`, `connected`, `reconnecting`, `reconnection-failed`, `auth-failed`, `error`). A
word of the user is asked one at a time, and is declined when nobody answers in
`SSH_CREDENTIAL_TIMEOUT_MS` (two minutes): a declined word is a refused sign-in, told apart in
the sentence, and is not tried again either. Changed, since the connection here is the system
`ssh`'s and not a handshake of Yuki's: it is a master process the host holds (`ssh -N`,
`ControlMaster=yes`, on a socket of its own), asked whether it is up by `ssh -O check` (which
says so only once signed in) and lost when that process ends, where orca's ends are events of
its own connection; the master is bounded in the time it has to come up (a word waited for is
no time), which orca's handshake is by its own; and a connection that was up and ended is said
apart from one that never was (`failureOfDrop`). How the last asking ended is kept for a page
opened since the host's start again (`auth-failed`, `reconnection-failed`, `error`); the
connection itself is not brought back on its own (the fourth step's).

**Different on purpose:** a connection here only reads a directory and runs what Yuki's own
asks of it, so `-o ClearAllForwardings=yes`, `-o ForwardAgent=no`, `-o ForwardX11=no` and
`-o PermitLocalCommand=no` go with every call, and the forwardings, the agent and the
`LocalCommand` of the user's config do not apply to it. orca's connection is the user's way of
working on the host, and leaves them to the config.

**Yuki's own, beyond orca's:** a host is a machine too (`machine`, kind `ssh`), so a project on
it is a machine and a path and the places flow walks it; a word of the user is asked through
OpenSSH's askpass (`askpass.ts`: `SSH_ASKPASS` forced with `SSH_ASKPASS_REQUIRE=force`, the helper
a small program of the host's own in the data directory, which brings each question to a Unix
socket of that one `ssh`'s and waits there for the word — nothing of the word is in ssh's
arguments, the log or the state), where orca asks in its own handshake; orca keeps the keys it
takes in a store of its own and reads `known_hosts` itself, where here the system `ssh` does both
and is only told where to look (`knownhosts.ts`: `UserKnownHostsFile` with the host's own file
under the data directory first and the user's after it, `StrictHostKeyChecking=accept-new`, so
that a key seen the first time is written to the host's file and never to the user's, a key the
user's file has is honoured, a key that changed is refused whichever file has the old one, and
the user's own `StrictHostKeyChecking yes` or `no` is kept). What orca puts on the computer it
connects to, a server of its own, is Yuki's own here (`apps/remote`, below); a machine that
cannot run it is still reached with `ssh` alone. And these rules, each with a test:

- an identity file that a change sends as the record has it is not looked for again (a form sends
  every field each time it is saved, and a config shared among computers names keys this one may
  not have); one that is the change is;
- the user, the jump host and the proxy command take no space or control character (the proxy
  command: no control character), and a proxy command beside a jump host is refused
  (`host_invalid`) where the two would be given to ssh, which takes one way in — a host described
  by hand, or one become so by a change; a host kept as its alias describes it may have both, as
  its block in the config does;
- what a host reports of itself is read as anyone's: its home, and the root its git names, count
  only as a POSIX path of at most 4096 characters with no control character in it (else there is
  no answer, or the directory asked for), and its system only as a name (`[a-z0-9_.-]{1,32}`);
- a listing past its cap keeps the folders that are not hidden first, as this machine's does, and
  says when the host stopped before the end; it looks at 20,000 entries and 2,001 folders at most;
- a project on a host is found again by the host's own paths, as the host said of itself (POSIX,
  the case folded only when it says it is a Mac), not by `compareKey`, which is orca's for this
  machine's paths and knows nothing of the host (`remoteKey`);
- a call that may wait on a connection is `unordered` on the wire (`pipe/types.ts`), so a host
  that does not answer holds up nothing else on the same connection; a call that waited re-reads
  its host before it writes (another client may have changed or forgotten it), and a failure to
  reach a host is kept for five seconds for the calls that only pass by it — a test of the
  connection asks every time;
- a line of `ssh -G`'s output with a NUL in it is not read;
- `projects.files` of a project on a host is read there, by the remote program over the kept
  connection, which walks the directory as the host walks its own (`apps/remote/src/project-files.ts`);
  nothing is asked of a host whose program is not joined, and the same path here is never read
  for it. A task or a conversation there is not refused (the
  third phase's fourth step): whoever is to work in a project is to run on the machine it is on,
  and the host refuses it as `agent_other_machine` otherwise, naming the agent's machine; and
  nothing is asked of a host that is not linked (`machine_offline`) before anything is written;
- a command for a host goes over the master when the connection is up, and waits while one is
  being made; when nothing is kept (`disconnected`, or an asking that ended for good) it is one
  `ssh` of its own, as in the second phase, and asks for a word the same way; over the master it
  asks nothing (`BatchMode=yes`, `ControlMaster=no`, so it never becomes a master itself);
- a word is asked once (`NumberOfPasswordPrompts=1`): a wrong one is the sign-in's refusal, not a
  question again; the time a command has is not spent while a word is waited for; an empty word
  is a declined one;
- where the socket directory cannot be the user's own (open to the group or the world, a link, or
  Windows), no connection is kept (`connect` is refused `unsupported`), and nothing is asked:
  `ssh` runs in batch mode there, as it did when nothing could be asked;
- what is kept for the Details of a host is the last 300 lines and 64 KiB of what came of its
  dealings, the oldest first, and no word of the user's is in it; for a key that changed it holds
  the `ssh-keygen -R` command for each file OpenSSH named, which a page does not show in a
  sentence.

**Agents, conversations and tasks on an SSH machine** (the third phase's fourth step, no line
of orca's or eta's: their machines are daemons of theirs that dial home, where here the machine is
reached over `ssh` and Yuki's program answers there):

- a connection the user asked for (`connect`) and did not take down is kept up across the host's
  own stops (`ssh_connection.kept`): the names are read before the rows go, and a host that
  starts again brings each up itself before the board looks at what it left going
  (`SshHosts.resume`);
- an agent can be made on an SSH machine (`agents.ts`): the machine has to be linked, the
  runtime one it has (what the machine's program says it has, by whatever name), and the built-in
  one is never on one (`runtime_not_on_machine`); its directory is made there by the program
  (`~/.yuki-remote/agents/<id>`), and its machine does not change afterwards
  (`machine_fixed`);
- a runtime of an SSH machine is a thin client on the host (`ssh/runtimes.ts`): what it declares
  and has installed is asked of the machine (`runtime.inventory` there: each CLI's own
  `--version` runs on that computer, never on this one), its session is the daemon's
  (`session.start`), and every record the daemon sends is replayed into a kernel of the host's
  own (`createSessionKernel`), so oar's folds, views and cursor read it as they read a local
  one; a control goes over the wire (`session.control`) and pairs with the request record the
  daemon wrote; what oar threw there is rebuilt here by its class;
- the host's tools do not cross: a session is opened with a bridge name in place of each http
  server (`McpBridge`), which the daemon turns into a stdio server for the CLI, and each line
  the CLI writes is served from the host as a local runtime's would be; a runtime that takes
  stdio servers and no credentials is given them all the same there;
- a session the host finds on the machine again is taken up (`session.attach`, from the
  record the transcript stood at, `session.remote_seq`), the turn under way there read to its
  end, its bridges served again from the host's new self; as the host stops such a session is let
  go of and not ended (`Live.detach`). The transcript stands at the record before the message
  being written, while one is: what went into that message is in no row until it closes, so the
  host that starts after hears it from there and folds the message whole — no piece of it lost
  as folded before, and none folded twice;
- a task runs where its project is (`tasks/runner.ts`): the worktree is made there by the
  program (`worktree.create`), the session is the machine's, and a queued run waits for its
  machine (`machine_offline`); a run on an SSH machine is left going as the host stops (its
  `reported` and `nudged` are rows, so the host that starts after knows what it had done),
  taken up as the machine is linked (`#takeUp`), or ended as interrupted where the machine is
  down; a `disconnect` interrupts nothing — `sshHosts.sessions` lists what goes on there by
  the host's records, and `sshHosts.stopSession` ends one, stopping the run in it as the user
  stopped it.

### The remote program (`apps/remote`), after orca's server

**The framing** (`src/protocol.ts`) is orca's first-generation relay's
(`src/main/ssh/protocol/remote-frame-protocol.ts`, MIT): a 13-byte header — `type`, the sender's
count of frames, its count of session records acknowledged, the length — then one JSON-RPC 2.0
message. orca's relay is no longer built and its desktop side is Electron-bound; the format is a
few lines, written out here, with `ack` made the backpressure of the protocol.

**Ported, function for function** (`src/login-env.ts`): orca's capture of the login shell's
environment, the only way a CLI put on PATH by a version manager is found — a shell is logged in
once, with a marker in its environment, and what it set beyond the marker is kept, PATH read
clean; a shell that does not answer in time is left with what it had, and its whole process group
is ended. (`apps/host/src/ssh/deploy.ts` asks a login shell for Node the same way.) Where orca's
orcad keeps of it the names of its own list — it asks for git and its daemon — every variable is
kept here: a coding CLI is signed in, and pointed at its model, by what the user's files export.

**Rules, rewritten:**

- one daemon for one Unix user and one major version of the protocol, everything under the
  user's own home (`~/.yuki-remote`: the builds by content hash, the Node brought, the socket
  and pid file, the worktrees, the logs), as orca keeps its own — nothing is installed for the
  machine as a whole; the socket is `0600`, its directory `0700`;
- a daemon already listening is left to it; a pid file naming a living process is refused; on the
  way out only its own socket and pid file are taken away, after comparing what the file says;
- it exits when no session is alive and no host is connected for a quarter of an hour (orca's
  rule); a session running with nobody connected is not idle — a dropped connection is not a stop;
- a session is owned by the daemon, not by the connection it was opened on: each connection is
  one relay over stdio (`src/relay.ts`), owning nothing, and a host that comes back attaches to
  the session from the last record it took (`session.attach`), with what the daemon kept in a
  ring of 32 MiB by bytes replayed first, and told which bridges the session was opened with (a
  host that started again serves them from its new self); when the ring has let go of what is
  asked for, the attach is refused as a gap and the session is not touched;
- a relay ends when its ssh session ends, when its stdin does, when the daemon's pid file names
  no living process, or after a minute of silence (`src/relay.ts`, the guard): one whose
  connection died under it is not left behind on the machine;
- the daemon sends a host no more records than it has acknowledged, and reads every frame's
  `ack` before it acts on the frame; the reply to a control is written after the records the
  control produced; a control asked twice under one operation id is answered once;
- a task's worktree is made by `@yuki/reposcan`'s rules (`worktree.ts` there), the same
  code the host applies at home (`tasks/workspace.ts`, after orca): branch `yuki/task-<N>`,
  or the next of the task's names
  with the project's mark when another task of the repository has that one (`known` is the task's
  own branch, made again on), under the program's root, found again by its path on a rerun, removed
  only when clean; no `base` is the checkout's HEAD, as it is at home; git's words of a refusal
  go to the host, for the SSH host's Details. What is the program's own is how git is asked
  there (`daemon/services.ts`: `runProgram`, a process group); `worktree.remove` answers
  `unclean` on the wire for a worktree the rule keeps;
- the places of the machine are answered by `@eta/places` and the repositories by
  `@yuki/reposcan`, the same code the host answers with here; git runs in a child process
  there — the worktree's too — with no variable of the machine's environment that names another
  repository and nothing
  that could prompt; a project's files are one walk for both ends (`src/project-files.ts`): the
  host walks its own with it, and the daemon answers the one op of `places.serve` that is the
  host's own and not `@eta/places`'s (`files`) with it, so the composer's path menu reads the
  same wherever the project is;
- the CLI's MCP server for the host's tools (`src/mcp-shim.ts`) is a pipe with a name in it: it
  knows no tool and holds no secret, and outlives the host's connection on purpose, a call left
  hanging answered with an error at once;
- how agents may act there is one constant (`src/daemon/permissions.ts`), oar's default as on
  this machine.

## multica — multica-ai/multica, design only

Not vendored, and no line of its code is here: multica is under the Multica License, which is not
Apache-2.0, so code taken from it could not be published under this repository's licence. What the
Projects page takes from it is the look of a projects page:

- **the list**: one 40px row to a project, one meaning to a column (name, path, kind, tasks, last
  activity), its count drawn as a count of what is done; a group band over rows that share a
  value; a scope that is the page's own title, opened as a menu with the count of each scope;
  filter and display menus, and the sort, as icons at the right of the one header row;
- **the board**: a column to a value, a card to a project — the name, a thin bar of its tasks,
  and what it is — on a muted column with a bordered card;
- **a project's page**: the rail beside the tasks, its sections folded one at a time (progress,
  description, properties, resources), and the project's own name as its menu;
- **the visual layer**: the page as the brightest ground on a quieter frame, a tinted neutral in
  place of pure grey, one more step of small type (11/13 in place of 10/12), a corner on what
  floats (cards, board columns and cards, menus, bands, the box of an input, pills) and a square
  corner on what does not (rows, column heads, buttons). Its numbers — the radius ladder
  4/6/8/12, the small-type steps, the card shadow — are the values of its
  `packages/ui/styles/tokens.css`, taken as design values and drawn again in this repository's
  own tokens.

Where the page differs from multica is Yuki's own choice, not its design: multica searches
titles only, here names and paths too; multica's scopes are four (all, active, closed, archived),
here three (all, active, archived — a project here is only put away or not); multica has a status,
a priority and a lead to sort and column by, a project here has none (it is a directory on a
machine), so the board's columns are the machine, how far its tasks are, or its kind, and a list's
bands the same three; multica draws progress as a ring, here a thin bar; multica sets a due date
and a start date, here a project has neither. The page is Yuki's own code, over eta's
components and the host's own ops.

## magpie — yetone/magpie, design only

Not vendored, and no line of its code is here. The task asked for the behaviour of one part of
its library, the skills (it is under the MIT licence, which would allow more), and that part was
written again here; on 2026-12-15 the user asked for the MCP servers and the skills to be done
over against it (“参考magpie进行优化”), and the same was taken again. What the skill library takes
from it (`docs/subsystems/library.md`, the rows “Skills”, “Skill updates” and “Projects”):

- a skill is a folder with a `SKILL.md`, called by the `name` of its front matter, made fit for a
  file name; a name that would lose a letter or a digit that way goes by its folder's name instead;
- one copy in the library, linked into each agent's skills folder, or a marked copy where a link
  cannot be made; only what the host itself wrote is ever taken away, and a folder of the user's
  with a skill's name is never touched;
- an address a user typed is data: one that starts with `-`, or is one of git's own transports, is
  refused before git runs; the user name of an http(s) address is left out before anything is
  fetched or kept; git is asked without a prompt, the address after `--`, with `ext::` never
  allowed and a link checked out as the text it holds;
- an update never silently replaces a skill changed here: it is refused until the user says to
  replace it, and what was replaced goes to the backups;
- a project is given skills of its own, in the folders inside it that the runtimes read.

And from 2026-12-15 (`library.md` the rows “MCP”, “Discover” and “In your agents”;
`mcp-router.md`):

- each row of the library shows, on the row, which agents a skill or a server is given to, as
  chips ticked in place, and what asks to be looked at beside the name;
- a server's row says how asking it for its tools went, and opens the list of them with a switch
  for each; a tool switched off is neither listed nor run;
- “In your agents”: what the agents already keep in their own configuration and skills folders
  is listed, and brought in;
- “Discover”: the official MCP Registry and skills.sh, with the most installed shown first;
- one box finds skills in a folder or a repository and lists them to be chosen from; a server
  is written as JSON or in a form, and a `.mcp.json` pasted in is read.

Where this host differs is Yuki's own choice: nothing is synced between computers; a folder on
this machine is copied into the library, not linked (Magpie links it, so that editing the folder
edits the skill); a skill brought in from an agent's folder is copied as it is, and the original
kept, where Magpie's router owns the folder; updates are checked by hand or all at once from the
list, not every twelve hours; an edit made in an agent's copy is not taken back into the library;
bringing in an MCP server does not write the agents' configuration files; the most installed
skills are read out of skills.sh's front page, as it has no API for them; and the per-agent
matrix, the skill router, security scans, code mode and the usage ledger are not here.
