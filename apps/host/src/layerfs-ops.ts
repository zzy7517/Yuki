import type { LayerGuide, LayerAction } from "@yuki/client-contracts";
import releasePackages from "./layerfs-packages.json" with { type: "json" };
import {
  createLayerInstallChat,
  type LayerInstallChatFullDeps,
  type LayerInstallChatController,
} from "./layerfs-chat";
import type { Wire } from "./pipe/wire-service";
import type { SshHosts } from "./ssh/hosts";
import type { Tasks } from "./tasks";
import { op, Refusal } from "./wire";
import { installTask, setLayerLimit } from "./tasks/layerfs";
import { sendLayerPackage } from "./ssh/deploy";
import {
  createLayerGuard,
  layerGuide,
  layerPackageDir,
  layerPackages,
  manageLayer,
  manageLayerDetailed,
  managedLayerBuildDir,
  managedLayerDir,
} from "@yuki/reposcan";

interface LayerOpsDeps
  extends Pick<
      LayerInstallChatFullDeps,
      | "settings"
      | "engine"
      | "createFreeChat"
      | "notifyChanged"
      | "globalLeaderAgent"
      | "warn"
    >,
    Omit<Parameters<typeof installTask>[0], "missing" | "primary"> {
  wire: Wire;
  primary: { id: string; name: string };
  ssh: SshHosts;
  worktreesDir: string;
  dataDir: string;
  updateSlots: Tasks["updateLayerSlots"];
}

export function registerLayerOps(deps: LayerOpsDeps): {
  onReply: LayerInstallChatController["onReply"];
  offs: (() => void)[];
} {
  const {
    wire,
    primary,
    ssh,
    store,
    projects,
    agents,
    sessions,
    settings,
    engine,
    defaultAgent,
    createFreeChat,
  } = deps;
  // The client selects a machine, never a binary, a download origin or a path.
  const installing = new Set<string>();
  const localLayerGuard = createLayerGuard();
  const layerDetailed = async (
    machineId: string,
    action: LayerAction | "guide",
  ): Promise<LayerGuide & { detail?: string }> => {
    if (installing.has(machineId)) {
      return { status: "installing" };
    }
    if (action === "install") {
      installing.add(machineId);
    }
    try {
      const local = machineId === primary.id;
      if (!local && !ssh.byMachine(machineId)) {
        throw new Refusal("unknown_machine", "Unknown machine");
      }
      if (!local && !ssh.online(machineId)) {
        return { status: "offline" };
      }
      const program = local ? undefined : ssh.requireProgram(machineId);
      if (program && !program.hello.capabilities.includes("worktree.layerfs")) {
        return { status: "upgrade" };
      }

      // Check the execution machine before consulting any distribution source.
      // An installed program (or admin policy) also works with a broken catalog.
      const inspect = async (): Promise<LayerGuide> => {
        if (!program) {
          return action === "guide"
            ? layerGuide(deps.worktreesDir, {}, localLayerGuard)
            : {
                status: await manageLayer(
                  deps.worktreesDir,
                  "status",
                  {},
                  undefined,
                  undefined,
                  localLayerGuard,
                ),
              };
        }
        if (
          action === "guide" &&
          program.hello.capabilities.includes("worktree.layerGuide")
        ) {
          return program.request(
            "worktree.layerGuide",
            { packages: {} },
            15_000,
          );
        }
        return {
          status: await program.request(
            "worktree.layerfs",
            { action: "status", packages: {} },
            15_000,
          ),
        };
      };
      const state = action === "disable" ? undefined : await inspect();
      const target = program
        ? `${program.hello.platform}-${program.hello.arch}`
        : `${process.platform}-${process.arch}`;
      const catalog =
        state?.status === "noPackage"
          ? await layerPackages(deps.dataDir, releasePackages)
          : undefined;
      const pin = catalog?.[target];
      if (state && pin) {
        state.status = "installable";
      }
      if (action === "status" || action === "guide") {
        return state ?? { status: "failed" };
      }
      if (
        state &&
        !["automatic", "available", "disabled", "installable"].includes(
          state.status,
        )
      ) {
        return state;
      }
      const packages = pin ? { [target]: pin } : {};
      if (!program) {
        return await manageLayerDetailed(
          deps.worktreesDir,
          action,
          packages,
          undefined,
          layerPackageDir(deps.dataDir),
          localLayerGuard,
        );
      }
      const connected = (): boolean => ssh.program(machineId) === program;
      if (!connected()) {
        return { status: "offline" };
      }
      if (pin?.url === "") {
        const link = ssh.linkOf(machineId);
        if (!link) {
          return { status: "offline" };
        }
        try {
          await sendLayerPackage(
            link,
            layerPackageDir(deps.dataDir),
            pin.sha256,
          );
        } catch {
          return { status: connected() ? "downloadFailed" : "offline" };
        }
        if (!connected()) {
          return { status: "offline" };
        }
      }
      return {
        status: await program.request(
          "worktree.layerfs",
          { action, packages },
          action === "install" ? 30 * 60_000 : 15_000,
        ),
      };
    } catch (error) {
      if (
        machineId !== primary.id &&
        ssh.byMachine(machineId) &&
        !ssh.online(machineId)
      ) {
        return { status: "offline" };
      }
      throw error;
    } finally {
      if (action === "install") {
        installing.delete(machineId);
      }
    }
  };
  const layer = async (
    machineId: string,
    action: LayerAction | "guide",
  ): Promise<LayerGuide> => {
    const { detail: _detail, ...guide } = await layerDetailed(
      machineId,
      action,
    );
    return guide;
  };
  const layerStatus = async (
    machineId: string,
    action: LayerAction,
  ): Promise<LayerGuide["status"]> => {
    const result = await layerDetailed(machineId, action);
    return result.status;
  };
  const layerMachineLabel = (machineId: string): string =>
    machineId === primary.id
      ? primary.name
      : (ssh.byMachine(machineId)?.label ?? machineId);
  const layerChat = createLayerInstallChat({
    primaryId: primary.id,
    agents,
    projects,
    settings,
    engine,
    defaultAgent,
    globalLeaderAgent: deps.globalLeaderAgent,
    machineLabel: layerMachineLabel,
    inspectTarget: async (machineId) => {
      const local = machineId === primary.id;
      if (!local && !ssh.byMachine(machineId)) {
        throw new Refusal("unknown_machine", "Unknown machine");
      }
      if (local) {
        if (
          store.value(
            "SELECT status FROM machine WHERE id=? AND kind='primary'",
            machineId,
          ) !== "online"
        ) {
          throw new Refusal("machine_offline", "The primary is offline.", {
            machineId,
          });
        }
      } else if (!ssh.online(machineId)) {
        throw new Refusal("machine_offline", "The machine is offline.", {
          machineId,
        });
      }
      const guide = await layer(machineId, "guide");
      const program = local ? undefined : ssh.program(machineId);
      const remoteHome = local
        ? undefined
        : store.value<string | null>(
            "SELECT home FROM machine WHERE id = ?",
            machineId,
          );
      const remoteBase =
        remoteHome !== undefined && remoteHome !== null && remoteHome !== ""
          ? `${remoteHome.replace(/\/+$/u, "")}/.yuki-remote/worktrees/.layerfs`
          : "~/.yuki-remote/worktrees/.layerfs";
      return {
        machineId,
        machineName: layerMachineLabel(machineId),
        platform: program ? program.hello.platform : process.platform,
        arch: program ? program.hello.arch : process.arch,
        installDir:
          guide.installDir ??
          (local
            ? managedLayerDir(deps.worktreesDir)
            : `${remoteBase}/tools/local`),
        buildDir:
          guide.buildDir ??
          (local
            ? managedLayerBuildDir(deps.worktreesDir)
            : `${remoteBase}/build`),
        guide,
      };
    },
    createFreeChat,
    publishConversation: (conversationId) => {
      engine.publishConversation(conversationId);
      wire.pushNow(`conversations.${conversationId}`);
    },
    checkStatus: (machineId) => layerStatus(machineId, "status"),
    verifyAndEnable: (machineId) => layerDetailed(machineId, "install"),
    notifyChanged: deps.notifyChanged,
    warn: deps.warn,
  });
  const offs = [
    op(wire, "layerfs", "installChat", layerChat.open, {
      unordered: true,
    }),
    op(
      wire,
      "layerfs",
      "installTask",
      (args) =>
        installTask(
          {
            primary,
            store,
            agents,
            projects,
            sessions,
            board: deps.board,
            defaultAgent,
            missing: async () =>
              (await layerStatus(primary.id, "status")) === "noPackage",
          },
          args,
        ),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "guide",
      (args) => layer(args.string("machineId"), "guide"),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "status",
      (args) => layerStatus(args.string("machineId"), "status"),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "install",
      (args) => layerStatus(args.string("machineId"), "install"),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "disable",
      (args) => layerStatus(args.string("machineId"), "disable"),
      { unordered: true },
    ),
    op(
      wire,
      "layerfs",
      "setLimit",
      async (args) => {
        const { machineId, result } = await setLayerLimit(
          { primary, worktreesDir: deps.worktreesDir, ssh },
          args,
        );
        if (result.slots !== undefined) {
          deps.updateSlots(machineId, result.slots);
        }
        return result;
      },
      { unordered: true },
    ),
  ];
  return { onReply: layerChat.onReply, offs };
}
