import type { HostPluginView } from "@yuki/client-contracts";
import { computed } from "nsh";
import { useHost } from "../services/host";
import { createStoredSignal } from "../services/stored";

// A host supplies availability, never executable code.
export const taskViews = [
  {
    id: "yuki.pixel-office",
    name: "overviewPixelOffice",
    description: "pluginsPixelOfficeDescription",
    icon: "robot",
    testID: "overview-pixel-toggle",
  },
  {
    id: "yuki.train",
    name: "overviewTrain",
    description: "pluginsTrainDescription",
    icon: "train",
    testID: "overview-train-toggle",
  },
] as const;

export function taskView(id: string) {
  return taskViews.find((view) => view.id === id);
}

type ViewId = (typeof taskViews)[number]["id"];
const selected = createStoredSignal<ViewId | "standard">({
  // Preserve the previous boolean preference for pixels.
  key: "yuki.tasks.pixelOffice",
  initial: "standard",
  parse: (value) =>
    value === "true" ? "yuki.pixel-office" : taskView(value)?.id,
});

export function useTaskViews() {
  const host = useHost();
  const available = computed(() => {
    if (!host.can("plugins.setEnabled")) return [];
    const plugins = host.list<HostPluginView>("plugins");
    return taskViews.filter((view) =>
      plugins.some((plugin) => plugin.id === view.id && plugin.enabled),
    );
  });
  const active = computed(
    () => available().find((view) => view.id === selected.get())?.id,
  );
  return {
    available,
    active,
    toggle(id: ViewId) {
      if (available().some((view) => view.id === id))
        selected.set(active() === id ? "standard" : id);
    },
  };
}
