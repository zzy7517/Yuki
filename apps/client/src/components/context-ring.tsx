import type { ContextReading } from "@eta/client-contracts";
import { displayContext } from "@eta/client-contracts";
import { computed } from "nsh";
import { formatLocale } from "../i18n";
import { followSession, useHost } from "../services/host";

/** Follow the main session selected by this member row. */
export function useContextUsage(session: () => string | undefined) {
  const host = useHost();
  followSession(session);
  return computed(() => {
    const id = session();
    if (!id) {
      return undefined;
    }
    const reading = host.section<ContextReading>(`sessions.${id}`, "context");
    return displayContext(reading, id, formatLocale());
  });
}

/**
 * What a reading changing from `from` to `to` draws: the shorter of the two arcs at full, under
 * the longer one, which fades over `motion.ring` — in as the reading grew (0→1), out as it shrank
 * (1→0). The two are the same block of blue where they overlap, so the part the reading gained
 * comes in where it is and the part it lost goes out where it was: neither of them travels, and
 * what shows at rest is the new reading.
 *
 * The ring is one image drawn from the reading (an arc is not a style the engine transitions), so
 * the length itself cannot be eased: two arcs are, the shorter one drawn under the longer one,
 * and a change is the longer one arriving or leaving.
 */
export function crossfade(
  from: number,
  to: number,
): { under: number; over: number; fade: [number, number] } {
  const grew = to > from;
  return {
    under: Math.min(from, to),
    over: Math.max(from, to),
    fade: [grew ? 0 : 1, grew ? 1 : 0] as [number, number],
  };
}
