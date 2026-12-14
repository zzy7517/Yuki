import { ActionItem } from "../components";
import { reflowSteps } from "../components/motion";
import { showToast, undoMs } from "../components/toast";
import { uiText } from "../i18n";
import { useHost } from "../services/host";
import { inboxUnreadOnly, inboxView } from "../services/inbox/view";

type InboxCall = { ids: string[] };

/**
 * The inbox's switches and its bulk moves, wherever its list is drawn: the page's own header menu,
 * and the "…" beside the sidebar section's title. A view that is not the open one keeps its list on
 * the page, so picking one moves there (`onViewChange`); coming back to the open view does not.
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
  function pickView(next: "archived" | "snoozed") {
    const to = inboxView() === next ? "open" : next;
    inboxView.set(to);
    if (to !== "open") props.onViewChange?.();
  }
  return (
    <>
      <ActionItem
        label={uiText("inboxUnreadOnly")}
        checked={inboxUnreadOnly()}
        onSelect={() => inboxUnreadOnly.set(!inboxUnreadOnly())}
      />
      <ActionItem
        label={uiText("inboxViewArchived")}
        checked={inboxView() === "archived"}
        onSelect={() => pickView("archived")}
      />
      <ActionItem
        label={uiText("inboxViewSnoozed")}
        checked={inboxView() === "snoozed"}
        onSelect={() => pickView("snoozed")}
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
