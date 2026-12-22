import type { LlmModel, ProvidersView } from "@yuki/client-contracts";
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
    return [
      ...host
        .list<LlmModel>("llm", "models")
        .filter((model) => model.available)
        .map((model) => ({
          id: `llm:${model.id}`,
          name: model.name,
          provider: "Gateway",
        })),
      ...configured
        .filter((provider) => provider.id !== "llm")
        .flatMap((provider) =>
          provider.models.map((model) => ({
            id: `${provider.id}:${model.id}`,
            name: model.name ?? model.id,
            provider: provider.name,
          })),
        ),
    ];
  };
}
