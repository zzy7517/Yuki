import type { HostPlugin } from "./types";

export const trainPlugin: HostPlugin = {
  manifest: {
    id: "yuki.train",
    name: "Train",
    version: "1.0.0",
    description:
      "Adds a train view to the task overview. Today's deliveries change the scenery.",
    capabilities: [],
    toggleable: true,
  },
  activate() {
    // Like pixels, the view uses only the existing client-side task data.
  },
};
