import type { TaskDetailState } from "./task-detail-state";
import {
  ConfirmDialog,
  type Layout,
  Button,
  colors,
  Icon,
  Label,
  Modal,
  row,
  CloseButton,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { type BoardTaskView, TASK_STATUSES } from "@yuki/client-contracts";
import { View, type JSX } from "nsh";

import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { statusHint, statusName, TaskGlyph } from "./status";

const checkColumnWidth = 16;
const footerHeight = 56;

export function TaskDetailDialogs(props: {
  id: string;
  layout: Layout;
  onClose: () => void;
  state: TaskDetailState;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const {
    activeArchiveTargets,
    archiveChildren,
    cancellation,
    dismissCancel,
    confirmCancel,
    archive,
    enableSwarmConfirm,
    enablingSwarm,
    enableSwarmError,
    enableSwarmNow,
    change,
    mutate,
    phone,
    status,
    statusError,
    submitting,
    task,
  } = props.state;
  const archiveTitle = (): string =>
    activeArchiveTargets().length === 1
      ? uiText("isRunningArchivingStopsItsRun", {
          number: activeArchiveTargets()[0]!.number,
        })
      : activeArchiveTargets().length > 1
        ? uiText("archivingStopsOngoingTaskRunsArchive")
        : uiText("archiveTask");
  const scope = (children: BoardTaskView[]): string =>
    [
      ...new Set(
        children.map(
          (child) =>
            host.projectDisplay(child.projectId)?.name ??
            uiText("chatUnknownFolder"),
        ),
      ),
    ].join(" · ");
  const archiveNote = (): string =>
    activeArchiveTargets().length === 1
      ? uiText("theRunStopsTheTaskStays", {
          status: statusName(activeArchiveTargets()[0]!.status),
        })
      : activeArchiveTargets().length
        ? uiText("theRunsStopAndTheTasks")
        : uiText("thisWillPutTheTaskAnd");
  const archiveBody = (): string => {
    const children = archiveChildren();
    return children.length
      ? [
          archiveNote(),
          uiText("taskArchiveScope", {
            count: children.length,
            projects: scope(children),
          }),
        ].join("\n")
      : archiveNote();
  };
  const archiveLabel = (): string =>
    activeArchiveTargets().length
      ? uiText("stopAndArchive")
      : uiText("archive");
  function archiveTask(): void {
    const stopRuns = activeArchiveTargets().length > 0;
    // Stopping runs cannot be taken back quietly: that archive waits for the host.
    if (stopRuns) {
      void mutate(async () => {
        await host.call("tasks", "archive", { taskId: props.id, stopRuns });
        props.onClose();
      });
      return;
    }
    void archiveAhead(host, props.id);
    archive.set(false);
    props.onClose();
  }
  return (
    <>
      <If when={phone() && status()}>
        <Modal
          title={uiText("changeStatus")}
          phone
          sheet
          overPhoneNavigation
          onClose={() => {
            status.set(false);
          }}
        >
          <View style={{ paddingTop: space[4], paddingBottom: space[20] }}>
            <Each of={TASK_STATUSES}>
              {(entry) => (
                <>
                  <If when={entry() === "blocked"}>
                    <View
                      style={{
                        height: 1,
                        marginVertical: space[4],
                        backgroundColor: c().border,
                      }}
                    />
                  </If>
                  <View
                    role="button"
                    accessibilityLabel={statusName(entry())}
                    accessibilityState={{
                      selected: entry() === task()?.status,
                      disabled: submitting(),
                    }}
                    onPress={() => {
                      if (!submitting()) {
                        change(entry());
                      }
                    }}
                    activeStyle={{ backgroundColor: c().selected }}
                    style={{
                      ...row,
                      alignItems: "flex-start",
                      paddingVertical: space[8],
                      paddingHorizontal: space[12],
                      gap: space[4],
                      backgroundColor:
                        entry() === task()?.status ? c().selected : undefined,
                    }}
                  >
                    <View
                      style={{ ...row, width: space[12], height: space[16] }}
                    >
                      <TaskGlyph status={entry()} size={icon.sm} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Label variant="small">{statusName(entry())}</Label>
                      <Label variant="caption" tone="muted">
                        {statusHint(entry(), task()?.dependents?.length ?? 0)}
                      </Label>
                    </View>
                    <View
                      style={{
                        ...row,
                        justifyContent: "center",
                        width: checkColumnWidth,
                        height: space[16],
                      }}
                    >
                      <If when={entry() === task()?.status}>
                        <Icon name="check" size={icon.sm} />
                      </If>
                    </View>
                  </View>
                </>
              )}
            </Each>
            <If when={statusError()}>
              {(message) => (
                <Label
                  variant="small"
                  tone="red"
                  style={{ paddingTop: space[8], paddingHorizontal: space[16] }}
                >
                  {message()}
                </Label>
              )}
            </If>
          </View>
        </Modal>
      </If>
      <If when={cancellation()?.id === props.id ? cancellation() : undefined}>
        {(pending) => (
          <ConfirmDialog
            title={uiText("taskCancelTitle", { number: task()?.number ?? 0 })}
            phone={phone()}
            tone="danger"
            confirmLabel={uiText("taskCancelConfirm")}
            cancelLabel={uiText("keepIt")}
            description={uiText(
              pending().children.length === 1
                ? "taskCancelOne"
                : "taskCancelMany",
              {
                count: pending().children.length,
                projects: scope(pending().children),
              },
            )}
            onConfirm={confirmCancel}
            onClose={dismissCancel}
          />
        )}
      </If>
      <If when={enableSwarmConfirm()}>
        <ConfirmDialog
          title={uiText("taskEnableSwarmConfirmTitle")}
          description={uiText("taskEnableSwarmConfirmBody")}
          confirmLabel={uiText("taskEnableSwarmConfirm")}
          tone="primary"
          phone={phone()}
          busy={enablingSwarm()}
          error={enableSwarmError()}
          onConfirm={() => {
            void enableSwarmNow();
          }}
          onClose={() => {
            enableSwarmConfirm.set(false);
            enableSwarmError.set("");
          }}
        />
      </If>
      <If when={archive()}>
        <Modal
          title={archiveTitle()}
          phone={phone()}
          sheet={phone()}
          hideHeader={phone()}
          compact={!phone()}
          titleWeight={weight.regular}
          panelStyle={
            props.layout === "desktop"
              ? { position: "absolute", top: 340 }
              : undefined
          }
          overPhoneNavigation
          onClose={() => {
            archive.set(false);
          }}
        >
          <If
            when={phone()}
            else={
              <View style={{ paddingTop: space[8] }}>
                <Label variant="small" tone="muted">
                  {archiveBody()}
                </Label>
                <View
                  style={{
                    ...row,
                    justifyContent: "flex-end",
                    gap: space[8],
                    paddingTop: space[20],
                  }}
                >
                  <Button
                    label={uiText("keepIt")}
                    size={control.md}
                    onPress={() => {
                      archive.set(false);
                    }}
                  />
                  <Button
                    label={archiveLabel()}
                    size={control.md}
                    tone="primary"
                    busy={submitting()}
                    onPress={archiveTask}
                  />
                </View>
              </View>
            }
          >
            <View
              style={{
                ...row,
                alignItems: "flex-start",
                gap: space[8],
                paddingVertical: space[8],
                paddingLeft: space[16],
                paddingRight: space[8],
                borderBottomWidth: 1,
                borderColor: c().border,
              }}
            >
              <Label
                weight={weight.strong}
                style={{ flex: 1, minWidth: 0, paddingTop: space[8] }}
              >
                {archiveTitle()}
              </Label>
              <CloseButton
                size={control.lg}
                iconSize={icon.md}
                onPress={() => {
                  archive.set(false);
                }}
              />
            </View>
            <View style={{ padding: space[16] }}>
              <Label>{archiveBody()}</Label>
            </View>
            <View
              style={{
                ...row,
                justifyContent: "flex-end",
                height: footerHeight,
                gap: space[8],
                paddingHorizontal: space[16],
                borderTopWidth: 1,
                borderColor: c().border,
              }}
            >
              <Button
                label={uiText("keepIt")}
                tone="ghost"
                size={control.lg}
                labelVariant="small"
                style={{ paddingHorizontal: space[12] }}
                onPress={() => {
                  archive.set(false);
                }}
              />
              <Button
                label={archiveLabel()}
                tone="primary"
                size={control.lg}
                labelVariant="small"
                style={{ paddingHorizontal: space[16] }}
                busy={submitting()}
                onPress={archiveTask}
              />
            </View>
          </If>
        </Modal>
      </If>
    </>
  );
}

/**
 * Archives a task ahead of the host (#380): it leaves every list at once and a toast offers to
 * take it back. A refused archive brings it back and says why in a toast, the dialog that asked
 * being gone by then.
 */
async function archiveAhead(
  host: ReturnType<typeof useHost>,
  taskId: string,
): Promise<void> {
  const archived = host.optimistic(taskId, { archivedAt: Date.now() }, () =>
    host.call("tasks", "archive", { taskId, stopRuns: false }),
  );
  async function undo(): Promise<void> {
    try {
      await archived;
      await host.optimistic(taskId, { archivedAt: null }, async () => {
        await host.call("tasks", "unarchive", { taskId });
      });
    } catch {
      // On refusal the optimistic change is rolled back by the host service.
    }
  }
  showToast({
    title: uiText("taskArchivedToast"),
    action: {
      label: uiText("undo"),
      onPress: () => {
        void undo();
      },
    },
  });
  try {
    await archived;
  } catch (error) {
    showToast({
      title: uiText("taskArchiveFailed"),
      body: error instanceof Error ? error.message : String(error),
      tone: "red",
      action: {
        label: uiText("retry"),
        onPress: () => {
          void archiveAhead(host, taskId);
        },
      },
    });
  }
}
