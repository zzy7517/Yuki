import { Button, Screen, type Layout } from "../../src/ui";
import { expectPresent } from "../../../../test/expect-present";
import {
  sanitizeGitRemote,
  type AgentView,
  type DiscoveredCheckoutView,
  type MachineView,
  type ProjectView,
  type SshHostView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { mount, signal, Text, View, windowSize } from "nsh";

import { NotificationHost } from "../../src/components/notifications";
import { AddProjectMenu } from "../../src/pages/projects/add/add-project-menu";
import { ProjectDetail } from "../../src/pages/projects/project-detail";
import { NewTask } from "../../src/pages/tasks/new-task";
import { createHost, Host } from "../../src/services/host";

const now = Date.now();

const machines: MachineView[] = [
  {
    id: "m-mac",
    kind: "primary",
    name: "Mac",
    status: "online",
    fingerprint: null,
    home: "/Users/ada",
    os: "darwin",
    createdAt: now,
    lastSeenAt: now,
    version: null,
    platform: null,
    install: null,
    protocol: null,
    updateError: null,
    tailnetNode: null,
    build: null,
  },
  {
    id: "m-dev",
    kind: "ssh",
    name: "dev",
    status: "online",
    fingerprint: "fp-dev",
    home: "/home/ubuntu",
    os: "linux",
    createdAt: now,
    lastSeenAt: now,
    version: "1.0.0",
    platform: "linux-x64",
    install: null,
    protocol: 1,
    updateError: null,
    tailnetNode: null,
    build: "current",
  },
  {
    id: "m-dj",
    kind: "ssh",
    name: "dj",
    status: "online",
    fingerprint: "fp-dj",
    home: "/home/dengjun",
    os: "linux",
    createdAt: now,
    lastSeenAt: now,
    version: "1.0.0",
    platform: "linux-x64",
    install: null,
    protocol: 1,
    updateError: null,
    tailnetNode: null,
    build: "current",
  },
];

const sshHosts: SshHostView[] = [
  {
    id: "s-dev",
    machineId: "m-dev",
    name: "dev",
    host: "dev.example",
    port: 22,
    username: "ubuntu",
    identityFile: "",
    proxyCommand: "",
    jumpHost: "",
    configHost: null,
    source: "manual",
    home: "/home/ubuntu",
    os: "linux",
    lastTest: { at: now, ok: true, failure: null },
    connection: {
      status: "connected",
      stage: null,
      at: now,
      attempts: 0,
      failure: null,
      remote: {
        version: "1.0.0",
        nodeVersion: "24.22.3",
        platform: "linux",
        arch: "x64",
        libc: "glibc",
      },
    },
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "s-dj",
    machineId: "m-dj",
    name: "dj",
    host: "dj.example",
    port: 22,
    username: "dengjun",
    identityFile: "",
    proxyCommand: "",
    jumpHost: "",
    configHost: null,
    source: "manual",
    home: "/home/dengjun",
    os: "linux",
    lastTest: { at: now, ok: true, failure: null },
    connection: {
      status: "connected",
      stage: null,
      at: now,
      attempts: 0,
      failure: null,
      remote: {
        version: "1.0.0",
        nodeVersion: "24.22.3",
        platform: "linux",
        arch: "x64",
        libc: "glibc",
      },
    },
    createdAt: now,
    updatedAt: now,
  },
];

const agents: AgentView[] = [
  {
    id: "a-mac",
    name: "Claude Mac",
    instructions: "",
    persona: "",
    runtime: "claude",
    model: null,
    thinkingLevel: null,
    machineId: "m-mac",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/Users/ada/.yuki/a-mac",
    homeProjectId: "p-home-mac",
    status: "idle",
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "a-dev",
    name: "Codex Dev",
    instructions: "",
    persona: "",
    runtime: "codex",
    model: null,
    thinkingLevel: null,
    machineId: "m-dev",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/ubuntu/.yuki/a-dev",
    homeProjectId: "p-home-dev",
    status: "idle",
    createdAt: now,
    updatedAt: now,
  },
  {
    id: "a-dj",
    name: "Gemini DJ",
    instructions: "",
    persona: "",
    runtime: "claude",
    model: null,
    thinkingLevel: null,
    machineId: "m-dj",
    plugins: [],
    skippedPlugins: [],
    systemRole: null,
    avatarSeed: null,
    avatarSeeds: [],
    home: "/home/dengjun/.yuki/a-dj",
    homeProjectId: "p-home-dj",
    status: "idle",
    createdAt: now,
    updatedAt: now,
  },
];

function Fixture() {
  const calls = signal<string[]>([]);
  const log = (name: string, args: unknown) => {
    calls.update((prev) => [...prev, `${name} ${JSON.stringify(args)}`]);
  };

  let currentProjects: ProjectView[] = [];
  const openProjectId = signal("");
  const newTaskOpen = signal(false);
  const branchMockMode = signal<"ok" | "fail-offline" | "fail-once" | "empty">(
    "ok",
  );
  let branchCallCount = 0;

  const host = createHost();
  const pushProjects = (entries: ProjectView[]) => {
    currentProjects = entries;
    host.state.update((state) => ({
      ...state,
      targets: {
        ...state.targets,
        projects: { version: 1, revisions: {}, sections: { list: entries } },
      },
    }));
  };
  host.state.update((state) => ({
    ...state,
    status: "open",
    ops: [
      "projects.create",
      "projects.add",
      "projects.createFresh",
      "projects.createEmpty",
      "projects.update",
      "projects.createGit",
      "projects.addRepo",
      "projects.updateRepo",
      "projects.removeRepo",
      "projects.listRemoteBranches",
      "projects.discoverCheckouts",
      "projects.bindCheckout",
      "projects.unbindCheckout",
      "projects.setMachineConfig",
      "projects.convertToGit",
      "places.capabilities",
      "places.list",
      "places.resolve",
      "places.clone",
      "places.cancelClone",
      "sshHosts.add",
      "sshHosts.connect",
      "tasks.create",
    ],
    targets: {
      ...state.targets,
      machines: { version: 1, revisions: {}, sections: { list: machines } },
      sshHosts: { version: 1, revisions: {}, sections: { list: sshHosts } },
      agents: { version: 1, revisions: {}, sections: { list: agents } },
      projects: {
        version: 1,
        revisions: {},
        sections: { list: currentProjects },
      },
      tasks: {
        version: 1,
        revisions: {},
        sections: { list: [], settings: { branchPrefix: "feature" } },
      },
      conversations: { version: 1, revisions: {}, sections: { list: [] } },
      places: {
        version: 1,
        revisions: {},
        sections: { clones: [], recent: [] },
      },
    },
  }));
  host.call = async (target, action, args) => {
    log(`${target}.${action}`, args);
    if (target === "projects" && action === "createGit") {
      const input = args as {
        name?: string;
        repos: { remoteUrl: string; defaultBranch?: string | null }[];
      };
      const first = sanitizeGitRemote(expectPresent(input.repos[0]).remoteUrl);
      if (!first.ok) {
        throw new WireError("server", first.reason, { code: first.code });
      }
      const project: ProjectView = {
        mode: "git",
        id: "p-git-1",
        machineId: null,
        path: "",
        display: first.canonicalKey,
        name: (input.name ?? "") || first.repoName,
        kind: "project",
        ownerAgentId: null,
        archived: false,
        git: true,
        description: "",
        tasks: { total: 0, done: 0 },
        directories: [],
        primaryDirectoryId: null,
        repos: [
          {
            id: "r-1",
            position: 0,
            name: first.repoName,
            remoteUrl: first.remoteUrl,
            canonicalKey: first.canonicalKey,
            defaultBranch: expectPresent(input.repos[0]).defaultBranch ?? null,
            createdAt: now,
            updatedAt: now,
          },
        ],
        checkouts: [],
        machineConfigs: [],
        createdAt: now,
        updatedAt: now,
      };
      pushProjects([...currentProjects, project]);
      return { project } as never;
    }
    if (target === "projects" && action === "updateRepo") {
      const input = args as {
        projectId: string;
        repoId: string;
        defaultBranch?: string | null;
      };
      pushProjects(
        currentProjects.map((p) =>
          p.id === input.projectId
            ? {
                ...p,
                repos: (p.repos ?? []).map((r) =>
                  r.id === input.repoId
                    ? {
                        ...r,
                        defaultBranch:
                          input.defaultBranch === undefined
                            ? r.defaultBranch
                            : input.defaultBranch,
                        updatedAt: Date.now(),
                      }
                    : r,
                ),
              }
            : p,
        ),
      );
      const updated = expectPresent(
        currentProjects.find((p) => p.id === input.projectId),
      );
      const repo = expectPresent(
        expectPresent(updated.repos).find((r) => r.id === input.repoId),
      );
      return { project: updated, repo } as never;
    }
    if (target === "projects" && action === "listRemoteBranches") {
      const input = args as { projectId: string; repoId: string };
      branchCallCount += 1;
      const mode = branchMockMode();
      if (mode === "fail-offline") {
        throw new WireError(
          "server",
          "Bound machine (dev) is offline and remote branches could not be fetched.",
          {
            code: "remote_branch_bound_offline",
            params: {
              machines: "dev",
              detail: "Permission denied (publickey).",
            },
          },
        );
      }
      if (mode === "fail-once" && branchCallCount === 1) {
        throw new WireError(
          "server",
          "Timed out while fetching remote branches.",
          {
            code: "remote_branch_timeout",
            params: { detail: "list remote branches (no answer in 15000 ms)" },
          },
        );
      }
      if (mode === "empty") {
        return {
          repoId: input.repoId,
          branches: [],
          defaultBranch: null,
          machineId: "m-dev",
        } as never;
      }
      return {
        repoId: input.repoId,
        branches: ["main", "develop", "feat/branch-picker", "release/2.0"],
        defaultBranch: "main",
        machineId: "m-dev",
      } as never;
    }
    if (target === "projects" && action === "discoverCheckouts") {
      const input = args as { projectId: string; machineId?: string };
      const machineId = input.machineId ?? "m-mac";
      const candidates: DiscoveredCheckoutView[] =
        machineId === "m-dev"
          ? [
              {
                repoId: "r-1",
                machineId: "m-dev",
                path: "/home/ubuntu/src/yuki",
                display: "~/src/yuki",
                remoteName: "origin",
                remoteUrl: "https://github.com/org/yuki.git",
                canonicalKey: "github.com/org/yuki",
                branch: "main",
                clean: true,
                knownDirectoryId: null,
              },
            ]
          : [];
      return { machineId, candidates } as never;
    }
    if (target === "projects" && action === "bindCheckout") {
      const input = args as {
        projectId: string;
        repoId: string;
        machineId?: string;
        path: string;
      };
      const machineId = input.machineId ?? "m-mac";
      const checkout = {
        repoId: input.repoId,
        machineId,
        directory: {
          id: `dir-${machineId}`,
          machineId,
          path: input.path,
          display: input.path.replace(/^\/home\/[^/]+/u, "~"),
          name: "yuki",
          git: true,
          position: 0,
          createdAt: now,
          updatedAt: now,
        },
        remoteName: "origin",
        preferredRemoteUrl: null,
        createdAt: now,
        updatedAt: now,
      };
      pushProjects(
        currentProjects.map((p) =>
          p.id === input.projectId
            ? {
                ...p,
                checkouts: [...(p.checkouts ?? []), checkout],
              }
            : p,
        ),
      );
      const updated = expectPresent(
        currentProjects.find((p) => p.id === input.projectId),
      );
      return { project: updated, checkout } as never;
    }
    if (target === "places" && action === "capabilities") {
      return {
        flavor: "posix",
        home: "/home/dengjun",
        git: true,
        gh: "missing",
        mkdir: true,
        cloneParent: {
          path: "/home/dengjun/projects",
          display: "~/projects",
        },
      } as never;
    }
    if (target === "tasks" && action === "create") {
      return { tasks: [{ id: "t-1" }] } as never;
    }
    return {} as never;
  };

  const width = windowSize().width;
  const layout = (): Layout =>
    width < 600 ? "phone" : width < 1200 ? "tablet" : "desktop";
  const opened = () =>
    host.projects().find((one) => one.id === openProjectId());

  return (
    <Host.Provider value={host}>
      <Screen.Provider value={layout}>
        <View style={{ flex: 1, padding: 16, gap: 12 }}>
          <View style={{ flexDirection: "row", gap: 8 }}>
            <AddProjectMenu
              layout={layout()}
              iconOnly={false}
              tone="primary"
              trigger={{}}
              onAdded={(id) => {
                openProjectId.set(id);
              }}
            />
            <If when={opened()}>
              <Button
                label="Open new task"
                onPress={() => {
                  newTaskOpen.set(true);
                }}
              />
            </If>
          </View>
          <If when={opened()}>
            {(project) => (
              <View style={{ flex: 1 }}>
                <ProjectDetail
                  layout={layout()}
                  project={project()}
                  taskId=""
                  onBack={() => {
                    openProjectId.set("");
                  }}
                  onOpenTask={() => {}}
                  onRelatedTask={() => {}}
                  onCloseTask={() => {}}
                  onLeaveTasks={() => {}}
                  onCreateTask={() => {
                    newTaskOpen.set(true);
                  }}
                  onOpenConversation={() => {}}
                  onNewTopic={() => {}}
                />
              </View>
            )}
          </If>
          <If when={newTaskOpen() ? opened() : undefined}>
            {(project) => (
              <NewTask
                phone={layout() === "phone"}
                projectId={project().id}
                onOpen={() => {}}
                onClose={() => {
                  newTaskOpen.set(false);
                }}
              />
            )}
          </If>
          <If when={opened()}>
            <View style={{ flexDirection: "row", gap: 8 }}>
              <Button
                label="Mock branches offline"
                onPress={() => {
                  branchCallCount = 0;
                  branchMockMode.set("fail-offline");
                }}
              />
              <Button
                label="Mock branches timeout once"
                onPress={() => {
                  branchCallCount = 0;
                  branchMockMode.set("fail-once");
                }}
              />
              <Button
                label="Mock branches empty"
                onPress={() => {
                  branchCallCount = 0;
                  branchMockMode.set("empty");
                }}
              />
              <Button
                label="Mock branches ok"
                onPress={() => {
                  branchCallCount = 0;
                  branchMockMode.set("ok");
                }}
              />
            </View>
          </If>
          <Text>{calls().join("\n")}</Text>
          <NotificationHost />
        </View>
      </Screen.Provider>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
