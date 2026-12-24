import type { HostPluginView } from "@yuki/client-contracts";

export function pixelOfficePlugin(enabled: boolean): HostPluginView {
  return {
    id: "yuki.pixel-office",
    name: "pixels",
    description:
      "Adds a room to the task overview. Select a worker to open its task conversation.",
    version: "1.0.0",
    toggleable: true,
    capabilities: [],
    enabled,
  };
}

export function trainPlugin(enabled: boolean): HostPluginView {
  return {
    ...pixelOfficePlugin(enabled),
    id: "yuki.train",
    name: "Train",
    description:
      "Adds a train view to the task overview. Today's deliveries change the scenery.",
  };
}
