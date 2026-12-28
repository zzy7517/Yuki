import { leaderNameLimit, type LeaderProfile } from "@yuki/client-contracts";
import type { Wire } from "@yuki/host-core/pipe/wire-service";
import { immutableSection, op, Refusal } from "@yuki/host-core/wire";
import { validMediaHeader } from "../media-header";
import type { Settings } from "../settings";

const key = "leader.profile";
// The picker downsizes to 160px. Bound the complete data URL in the eager snapshot.
const maxAvatarLength = 512 * 1024;

function validAvatar(seed: string): boolean {
  if (seed === "") {
    return true;
  }
  if (seed.length > maxAvatarLength) {
    return false;
  }
  const prefix =
    /^image:data:(image\/(?:jpeg|png|webp|gif|avif));base64,/u.exec(seed);
  if (prefix?.[1] === undefined) {
    return false;
  }
  const encoded = seed.slice(prefix[0].length);
  const bytes = Buffer.from(encoded, "base64");
  return (
    bytes.toString("base64") === encoded && validMediaHeader(bytes, prefix[1])
  );
}

function validName(name: string): boolean {
  return name.length <= leaderNameLimit && !/[\r\n]/u.test(name);
}

function loadProfile(settings: Settings): LeaderProfile | null {
  const saved = settings.get(key);
  if (saved === undefined && !settings.has(key)) {
    return immutableSection({ name: "", avatarSeed: "" });
  }
  if (
    saved === null ||
    typeof saved !== "object" ||
    !("name" in saved) ||
    typeof saved.name !== "string" ||
    !validName(saved.name) ||
    !("avatarSeed" in saved) ||
    typeof saved.avatarSeed !== "string" ||
    !validAvatar(saved.avatarSeed)
  ) {
    return null;
  }
  return immutableSection({
    name: saved.name.trim(),
    avatarSeed: saved.avatarSeed,
  });
}

export function registerLeaderProfile(
  settings: Settings,
  wire: Wire,
  offs: (() => void)[],
): () => LeaderProfile | null {
  let profile = loadProfile(settings);
  offs.push(
    op(wire, "conversations", "setLeaderProfile", (args) => {
      if (profile === null) {
        throw new Refusal(
          "leader_profile_unreadable",
          "Could not read the Leader profile.",
        );
      }
      const name = args.optionalString("name")?.trim() ?? profile.name;
      const avatarSeed =
        args.optionalString("avatarSeed") ?? profile.avatarSeed;
      if (
        !validName(name) ||
        (avatarSeed !== profile.avatarSeed && !validAvatar(avatarSeed))
      ) {
        throw new Refusal("bad_request", "Invalid Leader name or picture.");
      }
      if (name === profile.name && avatarSeed === profile.avatarSeed) {
        return profile;
      }
      const next = immutableSection({ name, avatarSeed });
      settings.set(key, next);
      profile = next;
      wire.pushNow("conversations");
      return next;
    }),
  );
  return () => profile;
}
