import {
  type GlobalLeaderView,
  type MachineView,
  isSubscriptionSource,
} from "@yuki/client-contracts";
import { type HostSchedules } from "./schedules";
import { type Agents } from "./agents";
import { registerLeaderProfile } from "./conversations/leader-profile";
import { chatArchiveSettings } from "./conversations/archive";
import { replySuggestionsEnabled } from "./conversations/reply-suggestions";
import { type Engine } from "./conversations/engine";
import { type AgentCollaboration } from "./collab";
import { registerCollaborationWire } from "./collab/wire";
import { chatSettings, namingSettings } from "./conversations/title";
import { type Views } from "./conversations/views";
import { MachineResourceService } from "./machine-resources";
import { type MachineRecord } from "./machines";
import { type Projects } from "./projects";
import { type RuntimeProfiles } from "./runtime-profiles";
import { RuntimeAdmin, adminRequest, type Offering } from "@yuki/runtimes";
import { type Sessions } from "./sessions";
import { type RuntimeBindings } from "./runtime-bindings";
import { type Settings } from "./settings";
import { type LeaderMemory } from "./memory";
import { type LocalDaemon } from "./local-daemon";
import { type SshHosts } from "./ssh/hosts";
import { type Store } from "@yuki/host-core/store";
import { type Tasks } from "./tasks";
import { type UsageLedger } from "./usage";
import { type SubscriptionUsage } from "./subscription";
import { op, publish, Refusal } from "@yuki/host-core/wire";
import { type Wire } from "@yuki/host-core/pipe/wire-service";

interface ProductTargetsDeps {
  offs: (() => void)[];
  primary: MachineRecord;
  runtimeProfiles: RuntimeProfiles;
  sessions: Sessions;
  subscription: SubscriptionUsage;
  wire: Wire;
  ssh: SshHosts;
  runtimes: Offering;
  store: Store;
  deps: {
    localDaemon?: LocalDaemon | undefined;
    dataDir: string;
    timer?: boolean | undefined;
    now?: (() => number) | undefined;
    primaryView: MachineView;
  };
  usage: UsageLedger;
  agentViews: () => ReturnType<Agents["view"]>[];
  agents: Agents;
  schedules: HostSchedules;
  bindings: RuntimeBindings;
  globalLeader: () => GlobalLeaderView | null;
  defaultAgent: () => unknown;
  settings: Settings;
  memory: LeaderMemory;
  projects: Projects;
  engine: Engine;
  views: Views;
  leaderInstructions: () => string;
  collaboration: AgentCollaboration;
  tasks: Tasks;
}

export function registerProductTargets({
  offs,
  primary,
  runtimeProfiles,
  sessions,
  subscription,
  wire,
  ssh,
  runtimes,
  store,
  deps,
  usage,
  agentViews,
  agents,
  schedules,
  bindings,
  globalLeader,
  defaultAgent,
  settings,
  memory,
  projects,
  engine,
  views,
  leaderInstructions,
  collaboration,
  tasks,
}: ProductTargetsDeps) {
  const admin = new RuntimeAdmin();
  offs.push(() => {
    admin.dispose();
  });
  async function refreshSubscription(
    target: Parameters<SubscriptionUsage["refresh"]>[0],
  ): Promise<void> {
    try {
      await subscription.refresh(target);
      wire.pushNow("subscription");
    } catch {
      // The login result remains valid even if the usage source is temporarily unavailable.
    }
  }
  const manage = async (
    runtimeId: string,
    machineId: string | undefined,
    raw: unknown,
    profileId?: string,
  ) => {
    const request = adminRequest(raw);
    const targetMachineId = machineId ?? primary.id;
    const profile =
      profileId === undefined
        ? undefined
        : runtimeProfiles.requireFor(profileId, targetMachineId, runtimeId);
    const after = (
      result: import("@yuki/client-contracts").RuntimeAdminResult,
    ) => {
      if (
        result.kind === "done" &&
        (result.status === "logged_in" || result.status === "logged_out")
      ) {
        void sessions
          .releaseProfile(targetMachineId, runtimeId, profile?.id ?? null)
          .catch(() => undefined);
        if (isSubscriptionSource(runtimeId)) {
          subscription.invalidate(targetMachineId, runtimeId, profile?.id);
          wire.pushNow("subscription");
          if (result.status === "logged_in") {
            void refreshSubscription({
              machineId: targetMachineId,
              source: runtimeId,
              ...(profile === undefined ? {} : { profileId: profile.id }),
              force: true,
            });
          }
        }
      }
      return result;
    };
    if (machineId !== undefined && machineId !== primary.id) {
      const remote = ssh.requireRuntimes(machineId);
      if (!remote.get(runtimeId)) {
        throw new Refusal("unknown_runtime", "Unknown machine runtime");
      }
      if (
        profile !== undefined &&
        !remote.hasCapability("runtime.profilePrepare")
      ) {
        throw new Refusal(
          "remote_upgrade_required",
          "Reconnect this SSH machine to upgrade the remote daemon before using isolated account profiles.",
          { machineId },
        );
      }
      return after(
        await remote.rpc(
          "runtime.admin",
          {
            runtimeId,
            request,
            ...(profile === undefined
              ? {}
              : {
                  profile: {
                    id: profile.id,
                    sharedHostAssets: profile.sharedHostAssets,
                  },
                }),
          },
          660_000,
        ),
      );
    }
    const runtime = runtimes.seats.get(runtimeId)?.runtime;
    if (!runtime) {
      throw new Refusal("unknown_runtime", "Unknown machine runtime");
    }
    if (profile !== undefined) {
      if (
        request.action === "poll" ||
        request.action === "answer" ||
        request.action === "cancel"
      ) {
        return after(
          await admin.runValidated(runtime, request, {
            profileId: profile.id,
          }),
        );
      }
      const prepared = await runtimeProfiles.prepareLocal(profile, {
        scrubProcessInjection: true,
      });
      return after(
        await admin.runValidated(runtime, request, {
          profileId: profile.id,
          env: prepared.env,
        }),
      );
    }
    return after(await admin.runValidated(runtime, request));
  };
  const machineResources = new MachineResourceService({
    primaryId: primary.id,
    store,
    ssh,
    sessions,
    localDaemon: deps.localDaemon,
    diskPath: deps.dataDir,
    timer: deps.timer,
    now: deps.now,
    onPrimaryChanged: (): void => {
      wire.push("machines");
    },
  });
  offs.push(() => {
    machineResources.stop();
  });
  offs.push(usage.register(wire, { timer: deps.timer }));
  offs.push(subscription.register(wire));
  offs.push(
    publish(
      wire,
      "agents",
      { list: agentViews, deleted: () => agents.deleted() },
      { eager: true },
    ),
  );
  offs.push(
    publish(
      wire,
      "runtimeProfiles",
      { list: () => runtimeProfiles.list({ includeDeleting: true }) },
      { eager: true },
    ),
  );
  offs.push(
    op(
      wire,
      "runtimeProfiles",
      "create",
      async (args) => {
        const profile = await runtimeProfiles.create({
          machineId: args.nullableString("machineId") ?? primary.id,
          runtime: args.string("runtime"),
          label: args.string("label"),
          sharedHostAssets: args.optionalBoolean("sharedHostAssets") === true,
        });
        wire.pushNow("runtimeProfiles");
        if (isSubscriptionSource(profile.runtime)) {
          wire.pushNow("subscription");
        }
        return { profile };
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "runtimeProfiles",
      "update",
      async (args) => {
        const label = args.optionalString("label");
        const sharedHostAssets = args.optionalBoolean("sharedHostAssets");
        const profile = await runtimeProfiles.update({
          profileId: args.string("profileId"),
          ...(label === undefined ? {} : { label }),
          ...(sharedHostAssets === undefined ? {} : { sharedHostAssets }),
        });
        wire.pushNow("runtimeProfiles");
        if (isSubscriptionSource(profile.runtime)) {
          wire.pushNow("subscription");
        }
        if (
          sharedHostAssets !== undefined &&
          profile.machineId !== primary.id
        ) {
          void schedules.syncMachine(profile.machineId).catch(() => undefined);
        }
        return { profile };
      },
      { unordered: true },
    ),
  );
  offs.push(
    op(
      wire,
      "runtimeProfiles",
      "delete",
      async (args) => {
        const profileId = args.string("profileId");
        const force = args.optionalBoolean("force") === true;
        const { record, credentialsCleared, cleanupStatus } =
          await runtimeProfiles.delete(profileId, {
            force,
            isRuntimeOnlyAgent: (agentId) => bindings.has(agentId),
            checkDefaultReferences: (agentIds) => {
              const idSet = new Set(agentIds);
              const door = globalLeader();
              if (door && idSet.has(door.agentId)) {
                return "This account is used by the global Leader. Switch the global Leader configuration first.";
              }
              const defAgent = defaultAgent();
              const namingAgent = namingSettings(settings).agentId;
              const memoryAgent = memory.view().agentId;
              const usedIn = [
                typeof defAgent === "string" && idSet.has(defAgent)
                  ? "default agent"
                  : undefined,
                typeof namingAgent === "string" &&
                namingAgent !== "" &&
                idSet.has(namingAgent)
                  ? "chat naming"
                  : undefined,
                typeof memoryAgent === "string" &&
                memoryAgent !== "" &&
                idSet.has(memoryAgent)
                  ? "memory"
                  : undefined,
                projects
                  .list()
                  .some((p) =>
                    p.machineConfigs.some(
                      (c) => c.defaultAgentId && idSet.has(c.defaultAgentId),
                    ),
                  )
                  ? "project defaults"
                  : undefined,
              ].filter((one): one is string => one !== undefined);
              if (usedIn.length > 0) {
                return `This account is used by ${usedIn.join(", ")}. Switch those settings first.`;
              }
              return undefined;
            },
            releaseBoundAgents: async (agentIds) => {
              for (const id of agentIds) {
                sessions.retireAgent(id);
                await sessions.releaseAgent(id);
              }
            },
            beforeLocalRemove: async (target) => {
              await admin.cancelProfile(target.runtime, target.id);
            },
          });
        if (isSubscriptionSource(record.runtime)) {
          subscription.invalidate(record.machineId, record.runtime, record.id);
          wire.pushNow("subscription");
        }
        if (record.machineId !== primary.id) {
          void schedules.syncMachine(record.machineId).catch(() => undefined);
        }
        wire.pushNow("runtimeProfiles");
        return { profileId: record.id, credentialsCleared, cleanupStatus };
      },
      { unordered: true },
    ),
  );
  offs.push(
    // This machine, and the SSH hosts: each online while the remote program runs on it.
    publish(
      wire,
      "machines",
      {
        list: () => {
          const primaryResources = machineResources.latestPrimary();
          const primaryView =
            primaryResources === undefined
              ? deps.primaryView
              : { ...deps.primaryView, resources: primaryResources };
          return [primaryView, ...ssh.machineViews()];
        },
      },
      { eager: true },
    ),
  );
  offs.push(
    publish(
      wire,
      "projects",
      {
        singleLeader: () => true,
        // Each with its historical main chat, when it has one: the chat a click on the project used to open.
        list: () =>
          projects.views().map((view) => ({
            ...view,
            mainConversationId:
              view.kind === "project"
                ? (engine.conversations.mainOf(view.id)?.id ?? null)
                : null,
          })),
        deleted: () => projects.deleted(),
      },
      { eager: true },
    ),
  );
  const leaderProfile = registerLeaderProfile(settings, wire, offs);
  offs.push(
    publish(
      wire,
      "conversations",
      {
        list: () => views.summaries(),
        archiveCounts: () => engine.conversations.archiveCounts(),
        archiveSettings: () => chatArchiveSettings(settings),
        replySuggestions: () => replySuggestionsEnabled(settings),
        // All clients share the host's title and reply style preferences.
        settings: () => chatSettings(settings),
        leaderInstructions,
        leaderProfile,
        memory: () => memory.view(),
        globalLeader,
        // Older clients expect this list. Project chats no longer block each other (ADR-0004).
        occupied: () => [],
      },
      { eager: true },
    ),
  );
  offs.push(
    publish(wire, "archivedConversations", {
      list: () => views.summaries(true),
    }),
  );
  offs.push(
    ...registerCollaborationWire(
      wire,
      collaboration,
      (id) => tasks.board.find(id)?.title,
    ),
  );
  offs.push(
    op(
      wire,
      "machines",
      "resources",
      async (args) => {
        const sample = await machineResources.sampleMachine(
          args.string("machineId"),
        );
        return sample;
      },
      { unordered: true },
    ),
  );
  return { manage };
}
