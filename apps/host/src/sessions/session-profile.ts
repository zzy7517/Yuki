import type { ProfileEnvOverlay } from "@yuki/runtimes";
import type { RemoteProfileRef } from "@yuki/remote-protocol";
import type { SessionState } from "./session-state";
import type { Runtime, RefusedSessionOptions } from "./runtime-contracts";
import type { SessionRecord } from "./store";
import { ThinRuntime } from "../ssh/thin-runtime";
import { Unavailable } from "./live";
import { messageOf } from "@yuki/host-core/store";

interface SessionProfile {
  localProfileEnv?: ProfileEnvOverlay | undefined;
  remoteProfileRef?: RemoteProfileRef | undefined;
}
export async function sessionProfile(
  state: SessionState,
  runtime: Runtime,
  first: SessionRecord,
  profileId: string,
  machineId: string | null,
  refused: RefusedSessionOptions,
): Promise<SessionProfile> {
  const isSshTarget =
    runtime instanceof ThinRuntime &&
    runtime.runtimes.machineId !== state.options.primary.id;
  const profiles = state.options.runtimeProfiles;
  if (profiles === undefined) {
    throw new Unavailable(
      "Isolated account profiles are unavailable on this host.",
    );
  }
  const targetMachineId = machineId ?? state.options.primary.id;
  try {
    const profile = profiles.requireFor(
      profileId,
      targetMachineId,
      first.runtime,
    );
    if (isSshTarget) {
      return {
        remoteProfileRef: {
          id: profile.id,
          sharedHostAssets: profile.sharedHostAssets,
        },
      };
    }
    if (refused.env !== undefined) {
      throw new Unavailable(
        `Runtime ${first.runtime} cannot isolate account profile environment (${refused.env}).`,
      );
    }
    const prepared = await profiles.prepareLocal(profile);
    return { localProfileEnv: prepared.env };
  } catch (error) {
    if (error instanceof Unavailable) {
      throw error;
    }
    throw new Unavailable(messageOf(error));
  }
}
