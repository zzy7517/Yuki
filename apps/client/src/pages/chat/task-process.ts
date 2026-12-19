import type { HistoryResult, MessageView } from "@eta/client-contracts";
import { signal } from "nsh";
import { useHost } from "../../services/host";

/** All folded segments of a reply share one request. Keep the result local
 * to this row so neither pagination nor the disk preview grows on expansion. */
export function createTaskProcess(item: () => MessageView): {
  reply: () => MessageView;
  deferred: () => boolean;
  load: () => Promise<void>;
  loading: () => boolean;
} {
  const host = useHost();
  const state = signal<{
    source: MessageView;
    loading: boolean;
    full?: MessageView;
  }>();
  const current = ():
    | { source: MessageView; loading: boolean; full?: MessageView }
    | undefined => (state()?.source === item() ? state() : undefined);
  const reply = (): MessageView => current()?.full ?? item();
  const deferred = (): boolean => reply().data.processDeferred === true;

  async function load(): Promise<void> {
    if (!deferred() || current()?.loading) {
      return;
    }
    const source = item();
    state.set({ source, loading: true });
    try {
      const page = await host.call<HistoryResult>("conversations", "history", {
        conversationId: source.conversationId,
        aroundMessageId: source.id,
        limit: 1,
        includeProcess: true,
      });
      const full = page.messages[0];
      if (state()?.source !== source) {
        return;
      }
      if (
        full &&
        full.id === source.id &&
        full.conversationId === source.conversationId &&
        full.revision === source.revision &&
        full.data.taskRunId === source.data.taskRunId &&
        !full.data.processDeferred
      ) {
        state.set({ source, loading: false, full });
        return;
      }
    } catch {
      // A disconnected or stale page can be retried from the same fold.
    }
    if (state()?.source === source) {
      state.set({ source, loading: false });
    }
  }

  return {
    reply,
    deferred,
    load,
    loading: (): boolean => current()?.loading === true,
  };
}
