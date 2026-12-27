import type { UsageHourBucket } from "@yuki/client-contracts";
import { computed, type Accessor } from "nsh";
import { agentsOnMachine } from "../../services/agent-machine";
import { useHost } from "../../services/host";

/** Agents stay on one machine. Usage without a known agent belongs only in All hosts. */
export function useMachineUsage(
  machineId: () => string | undefined,
): Accessor<UsageHourBucket[] | undefined> {
  const host = useHost();
  return computed(() => {
    const rows = host.section<UsageHourBucket[]>("usage", "hourly");
    const id = machineId();
    if (id === undefined || id === "" || !rows) {
      return rows;
    }
    const ids = new Set(
      agentsOnMachine(host.agents(), id, host.primaryId()).map(
        (agent) => agent.id,
      ),
    );
    return rows.filter(
      (bucket) => bucket.agentId !== null && ids.has(bucket.agentId),
    );
  });
}
