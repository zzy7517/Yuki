import { expectPresent } from "../../../../test/expect-present";
import type { ProjectView, RustHostStatusView } from "@yuki/client-contracts";
import { mount, signal, Text, View } from "nsh";
import { RustAccelerationPanel } from "../../src/pages/settings/rust-acceleration-panel";
import { ProjectDetail } from "../../src/pages/projects/project-detail";
import { createHost, Host } from "../../src/services/host";

const localNotInstalled: RustHostStatusView = {
  machineId: "m-local",
  machineName: "Local Box",
  online: true,
  enabled: false,
  effectiveStatus: "not_installed",
  error: null,
  probe: {
    supported: true,
    unsupportedReason: null,
    platform: "linux",
    arch: "x64",
    libc: "glibc",
    targetTriple: "x86_64-unknown-linux-gnu",
    toolRoot: "/home/u/.yuki/tools/cargo-fork",
    installed: false,
    activeVersion: null,
    activeBinaryPath: null,
    activeBinDir: null,
    activeCargoVersion: null,
    previousVersion: null,
    installedVersions: [],
    latestVersion: "0.103.0-3",
    updateAvailable: false,
    checkedAt: 1,
    official: {
      cargoPath: "/home/u/.cargo/bin/cargo",
      cargoVersion: "cargo 1.100.1 (official)",
      rustcPath: "/home/u/.cargo/bin/rustc",
      rustcVersion: "rustc 1.100.1",
      rustupPath: "/home/u/.cargo/bin/rustup",
      rustupVersion: "rustup 1.29.4",
    },
    cache: {
      path: "/home/u/.cargo/targets",
      exists: true,
      totalBytes: 120 * 1024 * 1024,
      sharedDepsBytes: 80 * 1024 * 1024,
      projectsBytes: 40 * 1024 * 1024,
      projectCount: 2,
    },
    pathShadowed: false,
    loginShellCargoPath: null,
  },
};

const localInstalledShadowed: RustHostStatusView = {
  ...localNotInstalled,
  enabled: true,
  effectiveStatus: "active",
  probe: {
    ...expectPresent(localNotInstalled.probe),
    installed: true,
    activeVersion: "0.103.0-3",
    activeBinaryPath: "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3/cargo",
    activeBinDir: "/home/u/.yuki/tools/cargo-fork/versions/0.103.0-3",
    activeCargoVersion: "cargo 1.102.0 (huacnlee/cargo 0.103.0-3)",
    previousVersion: "0.103.0-2",
    pathShadowed: true,
    loginShellCargoPath: "/home/u/.cargo/bin/cargo",
  },
};

const sshOffline: RustHostStatusView = {
  machineId: "m-ssh",
  machineName: "Build Server",
  online: false,
  enabled: false,
  effectiveStatus: "offline",
  probe: null,
  error: null,
};

const baseProject: ProjectView = {
  id: "proj-rust",
  machineId: "m-local",
  path: "/home/u/repo",
  display: "~/repo",
  name: "Rust Repo",
  kind: "project",
  ownerAgentId: null,
  archived: false,
  git: true,
  description: "",
  rustAcceleration: "enabled",
  directories: [
    {
      id: "dir-1",
      machineId: "m-local",
      path: "/home/u/repo",
      display: "~/repo",
      name: "repo",
      git: true,
      position: 0,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  primaryDirectoryId: "dir-1",
  createdAt: 1,
  updatedAt: 1,
};

function Fixture() {
  const host = createHost();
  const hostsMap = signal<Record<string, RustHostStatusView>>({
    "m-local": localNotInstalled,
    "m-ssh": sshOffline,
  });
  const project = signal<ProjectView>(baseProject);
  const calls = signal<string[]>([]);

  const sync = () => {
    host.state.update((state) => ({
      ...state,
      status: "open",
      ops: [
        "projects.update",
        "rustAcceleration.status",
        "rustAcceleration.setEnabled",
        "rustAcceleration.install",
        "rustAcceleration.update",
        "rustAcceleration.rollback",
        "rustAcceleration.uninstall",
      ],
      targets: {
        ...state.targets,
        projects: {
          version: 1,
          revisions: {},
          sections: { list: [project()] },
        },
        rustAcceleration: {
          version: 1,
          revisions: {},
          sections: { hosts: hostsMap() },
        },
      },
    }));
  };
  sync();

  host.call = async <T,>(target: string, action: string, args?: unknown) => {
    calls.update((all) => [
      ...all,
      `${target}.${action} ${JSON.stringify(args)}`,
    ]);
    const data = (args ?? {}) as Record<string, unknown>;
    if (target === "rustAcceleration") {
      const id = String(data.machineId ?? "m-local");
      if (action === "install") {
        hostsMap.update((m) => ({ ...m, [id]: localInstalledShadowed }));
        sync();
        return { host: localInstalledShadowed } as T;
      }
      if (action === "rollback") {
        const rolled: RustHostStatusView = {
          ...localInstalledShadowed,
          probe: {
            ...expectPresent(localInstalledShadowed.probe),
            activeVersion: "0.103.0-2",
            previousVersion: "0.103.0-3",
          },
        };
        hostsMap.update((m) => ({ ...m, [id]: rolled }));
        sync();
        return { host: rolled } as T;
      }
      if (action === "uninstall") {
        hostsMap.update((m) => ({ ...m, [id]: localNotInstalled }));
        sync();
        return { host: localNotInstalled } as T;
      }
      return { host: hostsMap()[id] ?? localNotInstalled } as T;
    }
    if (target === "projects" && action === "update") {
      const next = {
        ...project(),
        ...(typeof data.rustAcceleration === "string"
          ? {
              rustAcceleration:
                data.rustAcceleration as ProjectView["rustAcceleration"],
            }
          : {}),
      };
      project.set(next);
      sync();
      return { project: next } as T;
    }
    return undefined as T;
  };

  return (
    <Host.Provider value={host}>
      <View style={{ flex: 1 }}>
        <Text>{`Calls: ${calls().join(" | ")}`}</Text>
        <RustAccelerationPanel
          machineId="m-local"
          machineName="Local Box"
          online
        />
        <RustAccelerationPanel
          machineId="m-ssh"
          machineName="Build Server"
          online={false}
        />
        <ProjectDetail
          layout="desktop"
          project={project()}
          taskId=""
          onBack={() => {}}
          onOpenTask={() => {}}
          onRelatedTask={() => {}}
          onCloseTask={() => {}}
          onLeaveTasks={() => {}}
          onCreateTask={() => {}}
          onOpenConversation={() => {}}
          onNewTopic={() => {}}
        />
      </View>
    </Host.Provider>
  );
}

mount(() => <Fixture />);
