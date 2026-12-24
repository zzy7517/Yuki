import { run } from "process";
import { platform, signal, View } from "nsh";
import { ActionMenu, ActionItem, Button, row } from "../components";
import { control } from "../components/tokens";
import { showToast } from "../components/toast";
import { uiText } from "../i18n";
import { isFlatpak } from "../services/flatpak";

import { createStoredSignal } from "../services/stored";
import { netEaseMenu } from "./train-netease";

const target = createStoredSignal<"system" | "netease">({
  key: "yuki.train.player",
  initial: "system",
  parse: (raw) => (raw === "netease" ? raw : "system"),
});

export function hasTrainMedia() {
  return platform.os === "macos" || (platform.os === "linux" && !isFlatpak);
}

const keys = {
  previous: { code: 18, icon: "previousTrack", label: "trainPrevious" },
  "play-pause": { code: 16, icon: "playPause", label: "trainPlayPause" },
  next: { code: 17, icon: "nextTrack", label: "trainNext" },
} as const;

type Action = keyof typeof keys;

// AppKit system-defined event, subtype NX_SUBTYPE_AUX_CONTROL_BUTTONS.
// The only argument comes from ev_keymap.h's three transport keys.
const mediaKey = `ObjC.import("AppKit");
ObjC.import("CoreGraphics");
function run(argv) {
  if (!$.CGPreflightPostEventAccess()) return "permission";
  const key = Number(argv[0]);
  for (const flags of [0xa00, 0xb00]) {
    const event = $.NSEvent.otherEventWithTypeLocationModifierFlagsTimestampWindowNumberContextSubtypeData1Data2(
      14, $.NSZeroPoint, flags, 0, 0, null, 8, (key << 16) | flags, -1
    );
    $.CGEventPost(0, event.CGEvent);
  }
}`;

// Fixed local commands. No host RPC, shell, media library or player polling.
export async function sendMediaKey(
  os: string,
  action: Action,
  execute = run,
  player: "system" | "netease" = "system",
) {
  const direct = player === "netease";
  if (direct && os !== "macos") return "trainNetEaseMenu";
  const args =
    os === "macos"
      ? [
          "/usr/bin/osascript",
          "-l",
          "JavaScript",
          "-e",
          direct ? netEaseMenu : mediaKey,
          direct ? action : String(keys[action].code),
        ]
      : os === "linux" && !isFlatpak
        ? ["/usr/bin/playerctl", action]
        : undefined;
  if (!args) return "trainMediaFailed";
  try {
    const result = await execute("env", args, { timeoutMs: 3000 });
    if (direct && result.code !== 0) return "trainNetEaseMenu";
    if (result.code !== 0)
      return os === "linux" ? "trainPlayerctlFailed" : "trainMediaFailed";
    if (result.stdout.trim() === "permission") return "trainMediaPermission";
    if (direct && result.stdout.trim() !== "ok") {
      return result.stdout.trim() === "closed"
        ? "trainNetEaseClosed"
        : "trainNetEaseMenu";
    }
    return undefined;
  } catch {
    return "trainMediaFailed";
  }
}

export function TrainMedia() {
  const busy = signal(false);
  const mac = platform.os === "macos";
  async function send(action: Action) {
    if (busy()) return;
    busy.set(true);
    const error = await sendMediaKey(
      platform.os,
      action,
      run,
      mac ? target.get() : "system",
    );
    busy.set(false);
    if (error) showToast({ title: uiText(error), tone: "warning" });
  }
  return (
    <View style={{ ...row, justifyContent: "flex-end" }}>
      <If when={mac}>
        <ActionMenu
          label={uiText("trainTarget")}
          value={uiText(
            target.get() === "netease" ? "trainNetEase" : "trainSystem",
          )}
          disabled={busy()}
          align="start"
        >
          <Each of={["system", "netease"] as const}>
            {(player) => (
              <ActionItem
                label={uiText(
                  player() === "netease" ? "trainNetEase" : "trainSystem",
                )}
                checked={target.get() === player()}
                onSelect={() => target.set(player())}
              />
            )}
          </Each>
        </ActionMenu>
      </If>
      <Each of={["previous", "play-pause", "next"] as const}>
        {(action) => (
          <Button
            iconOnly
            tone="ghost"
            icon={keys[action()].icon}
            label={uiText(keys[action()].label)}
            disabled={busy() || (mac && !target.loaded())}
            size={control.touch}
            onPress={() => void send(action())}
          />
        )}
      </Each>
    </View>
  );
}
