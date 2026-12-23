import type { ProvidersView } from "@yuki/client-contracts";
import { useHost } from "./host";

export interface HostModelOption {
  id: string;
  name: string;
  provider: string | undefined;
}

/** Models available from the host's configured services. */
export function useModels(): () => HostModelOption[] {
  const host = useHost();
  return () => {
    const configured =
      host.section<ProvidersView>("providers", "config")?.providers ?? [];
    return configured.flatMap((provider) =>
      provider.models.map((model) => ({
        id: `${provider.id}:${model.id}`,
        name: model.name ?? model.id,
        provider: provider.name,
      })),
    );
  };
}
