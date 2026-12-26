import type { ContextReading } from "@yuki/client-contracts";
import { displayContext } from "@yuki/client-contracts";
import { computed } from "nsh";
import { formatLocale } from "../i18n";
import { followSession, useHost } from "../services/host";

/** Follow the main session selected by this member row. */
export function useContextUsage(session: () => string | undefined) {
  const host = useHost();
  followSession(session);
  return computed(() => {
    const id = session();
    if (!id) return undefined;
    const reading = host.section<ContextReading>(`sessions.${id}`, "context");
    return displayContext(reading, id, formatLocale());
  });
}
