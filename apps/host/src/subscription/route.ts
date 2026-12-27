import { isSubscriptionSource } from "@yuki/client-contracts";
import { accountUsageOf, magpieCards, type Offering } from "@yuki/runtimes";
import type { RuntimeProfiles } from "../runtime-profiles";
import type { Settings } from "../settings";
import type { SshHosts } from "../ssh/hosts";
import { SourceFailure, type SubscriptionRoute } from "./index";

/** Account data must come from the machine and profile that own the sign-in. */
export function subscriptionRoute({
  primaryId,
  settings,
  runtimeProfiles,
  runtimes,
  ssh,
}: {
  primaryId: string;
  settings: Pick<Settings, "get" | "set">;
  runtimeProfiles: Pick<
    RuntimeProfiles,
    "list" | "requireFor" | "prepareLocal"
  >;
  runtimes: Pick<Offering, "seats">;
  ssh: Pick<SshHosts, "machineViews" | "requireRuntimes">;
}): SubscriptionRoute {
  return {
    machines: () => [primaryId, ...ssh.machineViews().map((one) => one.id)],
    profiles: (machineId) =>
      runtimeProfiles.list({ machineId }).flatMap((profile) =>
        isSubscriptionSource(profile.runtime)
          ? [
              {
                id: profile.id,
                source: profile.runtime,
                label: profile.label,
              },
            ]
          : [],
      ),
    magpie: {
      enabled: (id) => settings.get(`subscription.magpie.${id}`) === true,
      set: (id, on) => {
        settings.set(`subscription.magpie.${id}`, on);
      },
      read: async (id, enabled) =>
        id === primaryId
          ? magpieCards(enabled)
          : ssh
              .requireRuntimes(id)
              .rpc("runtime.magpieCards", { enabled }, 3000),
    },
    read: async (machineId, source, timeoutMs, profileId) => {
      const profile =
        profileId === undefined
          ? undefined
          : runtimeProfiles.requireFor(profileId, machineId, source);
      if (machineId !== primaryId) {
        try {
          const remote = ssh.requireRuntimes(machineId);
          if (!remote.get(source)) {
            return { kind: "no_reader" };
          }
          if (
            profile !== undefined &&
            !remote.hasCapability("runtime.profilePrepare")
          ) {
            return {
              kind: "snapshot",
              snapshot: {
                kind: "unsupported",
                reason: "capability_unavailable",
              },
            };
          }
          return await remote.rpc(
            "runtime.accountUsage",
            {
              runtimeId: source,
              timeoutMs,
              ...(profile === undefined
                ? {}
                : {
                    profile: {
                      id: profile.id,
                      sharedHostAssets: profile.sharedHostAssets,
                    },
                  }),
            },
            timeoutMs + 5000,
          );
        } catch {
          // Never fall back to local credentials for a remote account.
          throw new SourceFailure("machine_offline");
        }
      }
      const runtime = runtimes.seats.get(source)?.runtime;
      if (runtime === undefined) {
        return { kind: "no_reader" };
      }
      if (profile !== undefined) {
        const prepared = await runtimeProfiles.prepareLocal(profile, {
          syncSharedAssets: false,
          scrubProcessInjection: true,
        });
        return accountUsageOf(runtime, {
          timeoutMs,
          env: prepared.env,
          isolatedProfile: true,
        });
      }
      return accountUsageOf(runtime, { timeoutMs });
    },
  };
}
