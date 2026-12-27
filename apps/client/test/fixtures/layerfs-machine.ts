import type { LayerGuide, LayerStatus } from "@yuki/client-contracts";

export const layerOps = [
  "layerfs.status",
  "layerfs.guide",
  "layerfs.install",
  "layerfs.disable",
];

export function layerMachine(variant: string) {
  const states = new Map<string, LayerStatus>();
  return async (
    action: string,
    id: string,
  ): Promise<LayerGuide | LayerStatus> => {
    const blocked = variant.includes("layer-guide");
    const state = states.get(id) ?? (blocked ? "needsFuse" : "installable");
    if (action === "guide") {
      return {
        status: state,
        checks: {
          system: "Rocky Linux 9.7",
          manager: "dnf",
          helper: blocked ? "missing" : "ready",
          device: true,
          installed: state === "enabled" || state === "disabled",
        },
      };
    }
    if (action === "install") {
      await new Promise((resolve) => {
        setTimeout(resolve, 450);
      });
      states.set(id, "enabled");
    }
    if (action === "disable") {
      states.set(id, "disabled");
    }
    return states.get(id) ?? state;
  };
}
