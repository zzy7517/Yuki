import { executorOf, isExecutingRunStatus } from "@yuki/client-contracts";
import type {
  BoardTaskDetail,
  BoardTaskView,
  MachineView,
} from "@yuki/client-contracts";
import { signal, View } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Label,
  Modal,
  row,
  Selectable,
  SmoothScroll,
} from "../../../components";
import { EmptyState } from "../../../components/empty-state";
import { StatusDot } from "../../../components/status-dot";
import { control, icon, space, weight } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { follow, relativeTime, useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { TaskGlyph } from "../../tasks/status";
import { EntityRow, leadingBoxWidth, SectionHeader } from "../section";
import { Icon, ListRow } from "../../../ui";
import { LayerPanel } from "../layerfs-panel";
import { RelayPanel } from "./relay-panel";
import { RustAccelerationPanel } from "../rust-acceleration-panel";
import { RemoveMachine } from "./machine-dialogs";

/** A machine's detail dialog off phones. */
const detailHeight = 488;

export function MachineDetail(props: {
  item: MachineView;
  phone: boolean;
  onTask: (id: string, returnToPage?: boolean) => void;
  onConversation?: (id: string) => void;
  onClose: () => void;
}) {
  const host = useHost();
  const c = colors();
  const fingerprint = signal("");
  const removing = signal(false);
  const pending = () => props.item.status === "pending";
  const candidates = () =>
    host.tasks().filter((item) => item.status === "in_progress");
  const statusTone = () => machineStatusTone(props.item);
  const statusLabel = () => machineStatus(props.item);
  const active = () =>
    candidates().filter((item) =>
      host
        .section<BoardTaskDetail>(`tasks.${item.id}`, "task")
        ?.runs.some(
          (run) =>
            run.machineId === props.item.id && isExecutingRunStatus(run.status),
        ),
    );
  /** "#12 · Bo · 8m": the task, who runs it here, and for how long. */
  const runMeta = (task: BoardTaskView) => {
    const run = host
      .section<BoardTaskDetail>(`tasks.${task.id}`, "task")
      ?.runs.filter(
        (entry) =>
          entry.machineId === props.item.id &&
          isExecutingRunStatus(entry.status),
      )
      .at(-1);
    const agentId = run?.agentId ?? executorOf(task);
    return [
      `#${task.number}`,
      host.people().find((agent) => agent.id === agentId)?.name,
      run?.startedAt ? relativeTime(run.startedAt) : undefined,
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const rowStyle = () => ({
    ...row,
    minHeight: control.touch,
    paddingHorizontal: space[16],
    paddingVertical: props.phone ? space[8] : undefined,
    gap: props.phone ? space[16] : space[12],
    borderBottomWidth: 1,
    borderColor: c().border,
  });
  return (
    <Modal
      title={props.item.name}
      subtitle={statusLabel()}
      subtitleTone={statusTone()}
      phone={props.phone}
      phonePage={props.phone}
      height={props.phone ? "100%" : detailHeight}
      onClose={props.onClose}
    >
      <SmoothScroll style={grow} scrollbar={false}>
        <If
          when={pending()}
          else={
            <>
              <Each
                of={[
                  [
                    uiText("machineSystem"),
                    machineSystem(props.item.os) ?? props.item.platform,
                  ],
                  [uiText("machineFolder"), props.item.home],
                  [
                    uiText("machineBuild"),
                    [
                      props.item.version,
                      props.item.build === "outdated"
                        ? uiText("machineNeedsUpdate")
                        : props.item.build === "updating"
                          ? uiText("updating")
                          : null,
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  ],
                ]}
              >
                {(field) => (
                  <If when={field()[1]}>
                    <View style={rowStyle()}>
                      <Label style={{ flexShrink: 0 }}>{field()[0]}</Label>
                      <View
                        style={{
                          ...row,
                          flex: 1,
                          minWidth: 0,
                          gap: space[4],
                          justifyContent: "flex-end",
                        }}
                      >
                        <If
                          when={
                            props.phone &&
                            field()[0] === uiText("machineBuild") &&
                            props.item.build === "outdated"
                          }
                        >
                          <StatusDot color={c().warning} />
                        </If>
                        <Selectable style={{ flexShrink: 1 }}>
                          <Label
                            variant="small"
                            lines={2}
                            tone={
                              props.phone &&
                              field()[0] === uiText("machineBuild") &&
                              props.item.build === "outdated"
                                ? "mutedInk"
                                : "ink"
                            }
                            style={{ textAlign: "right" }}
                          >
                            {field()[1]}
                          </Label>
                        </Selectable>
                      </View>
                    </View>
                  </If>
                )}
              </Each>
              <If
                when={props.phone}
                else={
                  <View style={rowStyle()}>
                    <Label weight={weight.strong}>
                      {uiText("runningOnThisMachine")}
                    </Label>
                    <Label variant="small" tone="muted">
                      {active().length}
                    </Label>
                  </View>
                }
              >
                <SectionHeader
                  title={uiText("runningOnThisMachine")}
                  count={active().length}
                  phone
                />
              </If>
              <If when={!active().length}>
                <EmptyState
                  size="row"
                  status="empty"
                  loading={null}
                  error={null}
                  empty={{ title: uiText("nothingRunningOnThisMachine") }}
                  style={{ paddingHorizontal: space[16] }}
                />
              </If>
              <Each of={active()} key={(item) => item.id}>
                {(item) => (
                  <If
                    when={props.phone}
                    else={
                      <ListRow
                        leading={<Icon name="tasks" />}
                        title={item().title}
                        detail={uiText("workingWithCount", {
                          number: item().number,
                        })}
                        onPress={() => props.onTask(item().id)}
                      />
                    }
                  >
                    <EntityRow
                      title={item().title}
                      leading={
                        <TaskGlyph status={item().status} size={icon.md} />
                      }
                      leadingSize={leadingBoxWidth}
                      stacked
                      caret
                      status={{
                        label: uiText("machineRunWorking"),
                        color: c().blue,
                      }}
                      meta={runMeta(item())}
                      onPress={() => props.onTask(item().id)}
                    />
                  </If>
                )}
              </Each>
            </>
          }
        >
          <View
            style={{
              padding: space[16],
              gap: space[8],
              borderBottomWidth: 1,
              borderColor: c().border,
            }}
          >
            <Label>
              {uiText("wantsToConnectPasteTheFingerprint", {
                name: props.item.name,
              })}
            </Label>
            <Field
              label={uiText("machineFingerprint")}
              placeholder={uiText("pasteTheFingerprintFromTheTerminal")}
              value={fingerprint()}
              onChange={fingerprint.set}
            />
            <Label variant="small" tone="muted">
              {uiText("agentsRunOnThatMachineWith")}
            </Label>
          </View>
        </If>
        <Each of={pending() ? [] : candidates()} key={(item) => item.id}>
          {(item) => <MachineTaskSubscription id={item().id} />}
        </Each>
        <If when={props.item.kind !== "primary"}>
          <View style={rowStyle()}>
            <Label style={{ flex: 1 }}>{uiText("removeMachine")}</Label>
            <Button
              label={uiText("remove2")}
              size={props.phone ? control.md : undefined}
              style={props.phone ? { paddingHorizontal: space[12] } : undefined}
              onPress={() => removing.set(true)}
            />
          </View>
        </If>
        <If when={props.item.updateError}>
          <Selectable style={{ padding: space[16] }}>
            <Label tone="red" variant="small">
              {problemText(props.item.updateError ?? "")}
            </Label>
          </Selectable>
        </If>
        <If when={props.item.kind === "primary"}>
          <LayerPanel
            phone={props.phone}
            onTask={(id) => props.onTask(id, true)}
            onConversation={props.onConversation}
            machineName={props.item.name}
            machineId={props.item.id}
            online={props.item.status === "online"}
          />
          <RustAccelerationPanel
            machineId={props.item.id}
            machineName={props.item.name}
            online={props.item.status === "online"}
            phone={props.phone}
          />
          <RelayPanel phone={props.phone} />
        </If>
      </SmoothScroll>
      <If when={removing()}>
        <RemoveMachine
          item={props.item}
          phone={props.phone}
          onClose={() => removing.set(false)}
          onRemoved={props.onClose}
        />
      </If>
    </Modal>
  );
}

export function machineStatus(item: MachineView) {
  if (item.status === "pending") return uiText("machinePending");
  if (item.status === "offline") return uiText("machineOffline");
  if (item.build === "outdated") return uiText("machineNeedsUpdate");
  if (item.build === "updating") return uiText("updating");
  return uiText("machineOnline");
}

/** Semantic tone paired with `machineStatus`, shared by machine rows and detail views. */
export function machineStatusTone(
  item: MachineView,
): "green" | "warning" | "muted" {
  if (item.status === "offline") return "muted";
  if (
    item.status === "pending" ||
    item.build === "outdated" ||
    item.build === "updating"
  )
    return "warning";
  return "green";
}

export function machineSystem(os: string | null) {
  if (os === "darwin") return "macOS";
  if (os === "linux") return "Linux";
  if (os === "win32" || os === "windows") return "Windows";
  return os;
}

function MachineTaskSubscription(props: { id: string }) {
  follow(() => `tasks.${props.id}`);
  return null;
}
