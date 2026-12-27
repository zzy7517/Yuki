import { type ContextReading, displayContext } from "@yuki/client-contracts";

import { computed, type Accessor } from "nsh";
import { formatLocale } from "../i18n";
import { followSession, useHost } from "../services/host";

/** Follow the main session selected by this member row. */
export function useContextUsage(
  session: () => string | undefined,
): Accessor<
  | { label: string; shortLabel: string; detail: string; fraction: number }
  | undefined
> {
  const host = useHost();
  followSession(session);
  return computed(() => {
    const id = session();
    if (id === undefined || id === "") {
      return undefined;
    }
    const reading = host.section<ContextReading>(`sessions.${id}`, "context");
    return displayContext(reading, id, formatLocale());
  });
}
