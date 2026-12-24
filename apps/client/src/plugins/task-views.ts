import type { HostPluginView } from "@yuki/client-contracts";
import { computed } from "nsh";
import { useHost } from "../services/host";
import { createStoredSignal } from "../services/stored";

// Only views shipped with the client can render. A host supplies availability,
// never executable code. The switch in Settings and the view picker share this identity.
export const pixelOfficeView = {
  id: "yuki.pixel-office",
  name: "overviewPixelOffice",
  description: "pluginsPixelOfficeDescription",
  icon: "robot",
} as const;

const selected = createStoredSignal<boolean>({
  key: "yuki.tasks.pixelOffice",
  initial: false,
  parse: (value) => value === "true",
});

export function usePixelOffice() {
  const host = useHost();
  const available = computed(
    () =>
      host.can("plugins.setEnabled") &&
      host
        .list<HostPluginView>("plugins")
        .some((plugin) => plugin.id === pixelOfficeView.id && plugin.enabled),
  );
  return {
    available,
    active: () => available() && selected.get(),
    toggle: () => {
      if (available()) selected.set(!selected.get());
    },
  };
}
