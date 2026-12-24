import type { HostPluginView } from "@yuki/client-contracts";

export function pixelOfficePlugin(enabled: boolean): HostPluginView {
  return {
    id: "yuki.pixel-office",
    name: "Pixel office",
    description:
      "Adds a room to the task overview. Select a worker to open its task conversation.",
    version: "1.0.0",
    toggleable: true,
    capabilities: [],
    enabled,
  };
}
