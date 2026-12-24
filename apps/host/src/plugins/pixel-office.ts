import type { HostPlugin } from "./types";

/** The host owns availability. Rendering and view selection stay on each client. */
export const pixelOfficePlugin: HostPlugin = {
  manifest: {
    id: "yuki.pixel-office",
    name: "Pixel office",
    version: "1.0.0",
    description:
      "Adds a room to the task overview. Select a worker to open its task conversation.",
    capabilities: [],
    toggleable: true,
  },
  activate() {
    // The manager publishes enabled status. This view needs no tools, actions or storage.
  },
};
