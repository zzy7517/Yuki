import { ActionItem } from "../components";
import { reflowSteps } from "../components/motion";
import { showToast, undoMs } from "../components/toast";
import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { inboxView } from "../services/inbox/view";

/** What an inbox call that moves rows answers: the rows it changed, so the client can undo it. */
export type InboxCall = { ids: string[] };

/**
 * The inbox's archived view and its bulk moves, wherever its list is drawn: the page's own
 * header menu, and the "…" at the right of the sidebar section's title. The archived view keeps
 * its list on the page, so picking it moves there (`onViewChange`); coming back to the open view
 * does not. Snoozed rows stay out of the open list until they are due; there is no list of them.
 */
export function InboxOptionItems(props: { onViewChange?: () => void }) {
  const host = useHost();

  async function call(action: string, args: Record<string, unknown>) {
    const result = await host.action(() =>
      host.call<InboxCall>("inbox", action, args),
    );
    return result?.ids ?? [];
  }
  /**
   * Takes back a bulk move one row at a time, each a step after the one before, so an undo of many
   * rows does not land as one block (§12, the reference's own undo does this).
   */
  function back(action: string, ids: string[]) {
    void reflowSteps(ids.length, (index) => {
      void call(action, { ids: [ids[index]] });
    });
  }
  function undo(title: string, run: () => void) {
    showToast({
      title,
      duration: undoMs,
      action: { label: uiText("undo"), onPress: run },
    });
  }
  function pickArchived() {
    const to = inboxView() === "archived" ? "open" : "archived";
    inboxView.set(to);
    if (to !== "open") props.onViewChange?.();
  }
  return (
    <>
      <ActionItem
        label={uiText("inboxViewArchived")}
        checked={inboxView() === "archived"}
        onSelect={pickArchived}
      />
      <ActionItem
        label={uiText("inboxMarkAllRead")}
        onSelect={() => {
          void call("markAllRead", {}).then((ids) => {
            if (ids.length)
              undo(uiText("inboxReadToast"), () => {
                void call("markRead", { ids, unread: true });
              });
          });
        }}
      />
      <ActionItem
        label={uiText("inboxArchiveRead")}
        onSelect={() => {
          void call("archiveRead", {}).then((ids) => {
            if (ids.length)
              undo(uiText("inboxArchivedToast"), () => back("unarchive", ids));
          });
        }}
      />
      <ActionItem
        label={uiText("inboxArchiveCompleted")}
        onSelect={() => {
          void call("archiveCompleted", {}).then((ids) => {
            if (ids.length)
              undo(uiText("inboxArchivedToast"), () => back("unarchive", ids));
          });
        }}
      />
      <ActionItem
        label={uiText("inboxArchiveAll")}
        onSelect={() => {
          void call("archiveAll", {}).then((ids) => {
            if (ids.length)
              undo(uiText("inboxArchivedToast"), () => back("unarchive", ids));
          });
        }}
      />
    </>
  );
}
