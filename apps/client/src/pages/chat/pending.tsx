import {
  type Layout,
  ActionItem,
  ActionMenu,
  Button,
  Caption,
  colors,
  Field,
  grow,
  Header,
  Icon,
  Label,
  Modal,
  row,
  SmoothScroll,
  createFieldValidation,
  FormField,
  CloseButton,
  RowChevron,
  StatusDot,
  avatar,
  control,
  icon,
  shadow,
  space,
  weight,
  hoverFade,
  reflowSteps,
} from "../../ui";
import {
  isTaskPinnable,
  TASK_STATUSES,
  type BoardTaskStatus,
  type BoardTaskView,
  type CaptainOperationView,
  type InboxItemView,
  type InteractionView,
  type RoutineSummary,
} from "@yuki/client-contracts";

import { type JSX, type Point, signal, View } from "nsh";

import { AgentFace } from "../../components/agent-face";
import { EmptyState } from "../../components/empty-state";
import { ListSkeleton } from "../../components/loading-skeleton";
import { MenuFrame } from "../../ui/menu-frame";

import { RollingNumber } from "../../ui/rolling-number";
import { showToast, undoMs } from "../../components/toast";

import { justCompleted } from "../../services/completed";
import { uiText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { inboxSecondLine } from "../../services/inbox/detail";
import { selectOpenRows } from "../../services/inbox/order";
import {
  openInboxRow,
  inboxTaskId,
  inboxOpenUnread,
  parseSnoozeTime,
  snoozeUntil,
} from "../../services/inbox-trail";
import { inboxSectionFolded } from "../../services/inbox/view";
import { useLoadState } from "../../services/load-status";
import { TaskGlyph } from "../tasks/status";
import { TaskTriageBadges } from "../tasks/priority-badge";
import { PluginActionSlot } from "../../plugins";
import { Proposal, Question } from "./approvals";
import { questionStripMaxHeight } from "./question-card";

/** What an inbox call that moves rows answers: the rows it changed, so the client can undo it. */
type InboxCall = { ids: string[] };

/** The question dialog, and Captain's proposal as a phone sheet. */
const questionDialogHeight = 476;
const proposalSheetHeight = 620;

/** A row, tall enough for a finger. */
const rowHeight = 56;
const phoneSectionHeight = 32;
const menuWidth = 220;

const SNOOZE = [
  ["1h", "inboxSnooze1h"],
  ["3h", "inboxSnooze3h"],
  ["1d", "inboxSnooze1d"],
  ["3d", "inboxSnooze3d"],
  ["1w", "inboxSnooze1w"],
] as const;

export function QuestionDialog(props: {
  item: InteractionView;
  phone: boolean;
  onClose: () => void;
  onConversation?: () => void;
  onSource?: () => void;
}): JSX.Element {
  const host = useHost();
  const name = (): string =>
    host.agentDisplay(props.item.agentId)?.name ?? uiText("agent");
  return (
    <Modal
      title={uiText("questionFromWithCount", { value1: name() })}
      height={questionDialogHeight}
      phone={props.phone}
      sheet={props.phone}
      hideHeader
      overPhoneNavigation
      onClose={props.onClose}
    >
      <View
        style={{
          ...row,
          height: control.touch,
          paddingLeft: space[16],
          paddingRight: space[8],
          gap: space[8],
          flexShrink: 0,
        }}
      >
        <AgentFace id={props.item.agentId} size={avatar.md} />
        <Label weight={weight.strong} style={{ flex: 1 }}>
          {uiText("questionFromWithCount", { value1: name() })}
        </Label>
        <CloseButton
          size={control.lg}
          iconSize={icon.md}
          onPress={props.onClose}
        />
      </View>
      <Question
        item={props.item}
        sheet
        onDone={props.onClose}
        onConversation={props.onConversation}
        onSource={props.onSource}
      />
    </Modal>
  );
}

const now = (): number => Date.now();

function undo(title: string, run: () => void): void {
  showToast({
    title,
    duration: undoMs,
    action: { label: uiText("undo"), onPress: run },
  });
}

function titleOf(item: InboxItemView): string {
  return item.number === null ? item.title : `#${item.number} ${item.title}`;
}

/** The inbox: folded task rows and individual reports, newest first, plus Captain's proposals and routine reports. */
export function Pending(props: {
  layout: Layout;
  onTask?: (id: string) => void;
  onRoutines?: (id?: string) => void;
  onConversation?: (id: string) => void;
  /** The desktop sidebar is expanded, so its section may list the rows and the page only asks
   * which one to open (see `rowsInSidebar`). */
  listInSidebar?: boolean;
  /** The task open beside this list, so its row stays marked. */
  taskId?: string;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const phone = (): boolean => props.layout === "phone";
  /**
   * The rows are in the expanded desktop sidebar's section, so the page only asks which one to
   * open. Not while the section is folded: then the list is the page's.
   */
  const rowsInSidebar = (): boolean =>
    Boolean(props.listInSidebar) && !inboxSectionFolded();
  const chosenId = signal("");
  const proposalId = signal("");
  const menu = signal<{ id: string; at: Point } | undefined>();
  const hovered = signal("");
  const customFor = signal("");
  follow(() => "routines");
  const load = useLoadState({ targets: () => ["inbox", "tasks"] });
  const stored = (): InboxItemView[] =>
    host.list<InboxItemView>("inbox", "items");
  /** The rows of the inbox's one list: what is neither archived nor still snoozed, newest first. */
  const rows = (): InboxItemView[] => selectOpenRows(stored(), now());
  const operations = (): CaptainOperationView[] =>
    host.list<CaptainOperationView>("captain", "operations");
  const proposals = (): CaptainOperationView[] =>
    operations().filter((op) => op.requiresApproval && op.status === "pending");
  const proposal = (): CaptainOperationView | undefined =>
    operations().find((op) => op.id === proposalId());
  const routines = (): RoutineSummary[] =>
    host.list<RoutineSummary>("routines");
  const reports = (): RoutineSummary[] =>
    routines().filter((item) => item.unseenReports || item.unseenFailures);
  const chosen = (): InteractionView | undefined =>
    host.pending().find((entry) => entry.id === chosenId());
  const waiting = (): number => inboxOpenUnread(stored());
  async function call(
    action: string,
    args: Record<string, unknown>,
  ): Promise<string[]> {
    const result = await host.action(() =>
      host.call<InboxCall>("inbox", action, args),
    );
    return result?.ids ?? [];
  }
  /**
   * Takes back a change of a few rows: they come back one after another, each a
   * `motion.reflowStagger` after the one before, so an undo of five rows does not land as one
   * block (§12, the reference's own undo does this).
   */
  function back(action: string, ids: string[]): void {
    void reflowSteps(ids.length, (index) => {
      void call(action, { ids: [ids[index]] });
    });
  }
  async function mark(ids: string[], unread: boolean): Promise<void> {
    const changed = await call("markRead", { ids, unread });
    if (changed.length === 0) {
      return;
    }
    undo(uiText(unread ? "inboxUnreadToast" : "inboxReadToast"), () => {
      void call("markRead", { ids: changed, unread: !unread });
    });
  }
  async function archive(ids: string[]): Promise<void> {
    const changed = await call("archive", { ids });
    if (changed.length === 0) {
      return;
    }
    undo(uiText("inboxArchivedToast"), () => {
      back("unarchive", changed);
    });
  }
  async function snooze(ids: string[], until: number): Promise<void> {
    const changed = await call("snooze", { ids, until });
    if (changed.length === 0) {
      return;
    }
    undo(uiText("inboxSnoozeToast"), () => {
      back("wake", changed);
    });
  }
  function openRow(item: InboxItemView): void {
    if (item.unread) {
      void mark([item.id], false);
    }
    if (openInboxRow(item, rows(), props.onTask, props.onConversation)) {
      return;
    }
    // A question without a task still answers in place.
    if (
      item.kind === "question" &&
      item.messageId !== null &&
      item.messageId !== ""
    ) {
      chosenId.set(item.messageId);
    }
  }
  function detailOf(item: InboxItemView): string {
    return inboxSecondLine(
      item,
      host.agentDisplay(item.actorAgentId)?.name ?? "",
      host.conversation(item.conversationId)?.name ?? "",
    ).text;
  }
  function Nothing(): JSX.Element {
    return (
      <EmptyState
        size="page"
        width="wide"
        status={load.shown()}
        loading={<ListSkeleton label={uiText("loadingPending")} />}
        error={{
          title: uiText("pendingDidNotLoad"),
          description: load.why(),
          retry: load.retry,
          retrying: load.retrying(),
        }}
        empty={{
          title: uiText("inboxPageEmpty"),
          description: uiText("nothingIsWaitingForYouDescription"),
        }}
      />
    );
  }
  const canPinInboxItem = (item: InboxItemView): boolean => {
    const taskId = inboxTaskId(item);
    if (taskId === null || taskId === "" || !host.can("tasks.update")) {
      return false;
    }
    const active = host.tasks().find((entry) => entry.id === taskId);
    if (active) {
      return isTaskPinnable(active);
    }
    const archived = host
      .section<BoardTaskView[]>("tasks", "archived")
      ?.find((entry) => entry.id === taskId);
    if (archived) {
      return isTaskPinnable(archived);
    }
    return (
      item.status !== null &&
      (TASK_STATUSES as readonly string[]).includes(item.status) &&
      isTaskPinnable({
        status: item.status as BoardTaskStatus,
        archivedAt: null,
      })
    );
  };
  const held = (): InboxItemView | undefined =>
    stored().find((item) => item.id === menu()?.id);
  /** Everything the page's list would hold: the rows, then the list's tail. */
  const listed = (): number =>
    rows().length + proposals().length + reports().length;
  /** The list's tail, which is not an inbox row: it ends the page's list, and is all of the list
   * the page keeps while the rows are the sidebar section's. */
  const proposalsAndReports = (
    <>
      <If when={proposals().length}>
        <PhoneSection
          label={uiText("proposalFromCaptain")}
          count={proposals().length}
        />
      </If>
      <Each of={proposals()} key={(op) => op.id}>
        {(op) => (
          <PlainRow
            title={String(op().payload.title ?? op().payload.name ?? op().kind)}
            detail={uiText("proposalFromCaptain")}
            when={op().createdAt}
            onPress={() => {
              proposalId.set(op().id);
            }}
          />
        )}
      </Each>
      <Each of={reports()} key={(routine) => routine.id}>
        {(routine) => (
          <PlainRow
            title={routine().name}
            detail={
              routine().unseenFailures
                ? uiText("failedWithCount", {
                    unseenFailures: routine().unseenFailures,
                  })
                : uiText("newReport", {
                    unseenReports: routine().unseenReports,
                  })
            }
            routines
            attention={routine().unseenFailures > 0}
            onPress={() => props.onRoutines?.(routine().id)}
          />
        )}
      </Each>
    </>
  );
  /** The page beside the sidebar's section: the list's tail, and where the rows are. */
  const beside = (
    <If when={listed() > 0} else={<Nothing />}>
      <View style={{ ...grow, alignItems: "stretch" }}>
        {proposalsAndReports}
        <View
          style={{
            ...grow,
            alignItems: "center",
            justifyContent: "center",
            padding: space[24],
          }}
        >
          <If when={rows().length > 0}>
            <Label variant="body" tone="muted">
              {uiText("inboxPickOne")}
            </Label>
          </If>
        </View>
      </View>
    </If>
  );
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header title={uiText("pending")} layout={props.layout}>
        {/* The count rolls where it stands (`RollingNumber`), the rest of the sentence after it:
            a marker says where the count goes in either language (`3 waiting for you`,
            `3 项待你处理`), and the line is read as the sentence says it. */}
        <View
          accessibilityLabel={uiText("waitingForYou", { value1: waiting() })}
          style={row}
        >
          <RollingNumber value={waiting()} variant="caption" tone="muted" />
          <Label variant="caption" tone="muted">
            {uiText("waitingForYou", { value1: "\u0000" }).split("\u0000")[1] ??
              ""}
          </Label>
        </View>
        <PluginActionSlot
          slot="inbox.toolbar"
          compact={phone()}
          tone="ghost"
          context={() => ({})}
        />
      </Header>
      <If
        when={!rowsInSidebar() && listed() > 0}
        else={rowsInSidebar() ? beside : <Nothing />}
      >
        <SmoothScroll style={grow}>
          <Each of={rows()} key={(item) => item.id}>
            {(item, index) => {
              const current = (): boolean =>
                (props.taskId ?? "") !== "" &&
                inboxTaskId(item()) === props.taskId;
              const background = (): string | undefined => {
                if (current()) {
                  return c().selected;
                }
                if (
                  (inboxTaskId(item()) ?? "") !== "" &&
                  justCompleted(item().taskId ?? "")
                ) {
                  return c().greenFill; // design-value: momentary completion flash before inbox row leaves
                }
                return undefined;
              };
              return (
                <View
                  role="button"
                  accessibilityLabel={titleOf(item())}
                  accessibilityState={{ selected: current() }}
                  onPress={() => {
                    openRow(item());
                  }}
                  onContextMenu={(event) => {
                    menu.set({ id: item().id, at: event.position });
                  }}
                  onLongPress={(event) => {
                    menu.set({ id: item().id, at: event.position });
                  }}
                  onMouseEnter={() => {
                    hovered.set(item().id);
                  }}
                  onMouseLeave={() => {
                    hovered.set("");
                  }}
                  hoverStyle={{ backgroundColor: c().selected }}
                  style={{
                    ...row,
                    minHeight: rowHeight,
                    paddingLeft: space[16],
                    paddingRight: space[12],
                    gap: space[12],
                    borderTopWidth: index() === 0 ? 1 : 0,
                    borderBottomWidth: 1,
                    borderColor: c().border,
                    backgroundColor: background(),
                    cursor: "pointer",
                    ...hoverFade(),
                  }}
                >
                  <View
                    style={{
                      width: control.md,
                      alignItems: "center",
                      flexShrink: 0,
                    }}
                  >
                    <If when={item().kind === "schedule"}>
                      <Icon
                        name="routines"
                        size={icon.md}
                        tone={item().status === "failed" ? "red" : "muted"}
                      />
                    </If>
                    <If when={item().kind !== "schedule" && item().status}>
                      <TaskGlyph
                        status={item().status as BoardTaskStatus}
                        size={icon.md}
                      />
                    </If>
                    <If
                      when={
                        item().kind !== "schedule" &&
                        (item().status ?? "") === "" &&
                        item().actorAgentId
                      }
                    >
                      <AgentFace id={item().actorAgentId} size={avatar.md} />
                    </If>
                    <If
                      when={
                        item().kind !== "schedule" &&
                        (item().status ?? "") === "" &&
                        (item().actorAgentId ?? "") === ""
                      }
                    >
                      <Icon name="tasks" size={icon.lg} />
                    </If>
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                    <View
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[8],
                        minWidth: 0,
                      }}
                    >
                      <Label
                        weight={item().unread ? weight.strong : weight.regular}
                        lines={1}
                        style={{ flex: 1, minWidth: 0 }}
                      >
                        {titleOf(item())}
                      </Label>
                      <TaskTriageBadges
                        pinned={item().pinned}
                        downstreamBlockCount={item().downstreamBlockCount}
                        nextAction={item().nextAction}
                      />
                    </View>
                    <Label variant="caption" tone="muted" lines={1}>
                      {detailOf(item())}
                    </Label>
                  </View>
                  <If when={!phone() && hovered() === item().id}>
                    <Button
                      label={uiText("inboxOpen")}
                      icon="arrowRight"
                      iconOnly
                      tone="ghost"
                      size={control.touch}
                      onPress={() => {
                        openRow(item());
                      }}
                    />
                    <Button
                      label={uiText(
                        item().unread ? "inboxMarkRead" : "inboxMarkUnread",
                      )}
                      icon="check"
                      iconOnly
                      tone="ghost"
                      size={control.touch}
                      onPress={() => void mark([item().id], !item().unread)}
                    />
                    <Button
                      label={uiText("inboxArchive")}
                      icon="archive"
                      iconOnly
                      tone="ghost"
                      size={control.touch}
                      onPress={() => void archive([item().id])}
                    />
                    <ActionMenu
                      label={uiText("inboxSnooze")}
                      icon="bell"
                      iconSize={icon.sm}
                      popupWidth={menuWidth}
                      triggerStyle={{
                        height: control.touch,
                        minWidth: control.touch,
                      }}
                    >
                      <Each of={SNOOZE}>
                        {(choice) => (
                          <ActionItem
                            label={uiText(choice()[1])}
                            onSelect={() =>
                              void snooze([item().id], snoozeUntil(choice()[0]))
                            }
                          />
                        )}
                      </Each>
                      <ActionItem
                        label={uiText("inboxSnoozeCustom")}
                        onSelect={() => {
                          customFor.set(item().id);
                        }}
                      />
                    </ActionMenu>
                  </If>
                  <If when={phone() || hovered() !== item().id}>
                    <If when={item().unread}>
                      <StatusDot color={c().blue} />
                    </If>
                    <Label
                      variant="caption"
                      tone="muted"
                      lines={1}
                      style={{ textAlign: "right", flexShrink: 0 }}
                    >
                      {relativeTime(item().at)}
                    </Label>
                  </If>
                  <RowChevron />
                </View>
              );
            }}
          </Each>
          {proposalsAndReports}
        </SmoothScroll>
      </If>
      <If when={held()}>
        {(item) => (
          <InboxMenu
            item={item()}
            at={menu()!.at}
            onClose={() => {
              menu.set(undefined);
            }}
            onOpen={() => {
              openRow(item());
            }}
            onRead={() => void mark([item().id], !item().unread)}
            onArchive={() => void archive([item().id])}
            onSnooze={(choice) => void snooze([item().id], snoozeUntil(choice))}
            onCustom={() => {
              customFor.set(item().id);
            }}
            onTogglePin={
              canPinInboxItem(item())
                ? () =>
                    void host.action(() =>
                      host.call("tasks", "update", {
                        taskId: inboxTaskId(item())!,
                        pinned: item().pinned !== true,
                      }),
                    )
                : undefined
            }
          />
        )}
      </If>
      <If when={customFor()}>
        <Modal
          title={uiText("inboxSnoozeCustom")}
          phone={phone()}
          sheet={phone()}
          onClose={() => {
            customFor.set("");
          }}
        >
          <CustomSnooze
            onSubmit={(at) => {
              const id = customFor();
              if (id === "") {
                return;
              }
              void snooze([id], at);
              customFor.set("");
            }}
          />
        </Modal>
      </If>
      <If when={chosen()}>
        {(entry) => (
          <If
            when={!phone()}
            else={
              <QuestionDialog
                item={entry()}
                phone
                onClose={() => {
                  chosenId.set("");
                }}
                onConversation={
                  (entry().conversationId ?? "") !== "" && props.onConversation
                    ? (): void => {
                        const { conversationId } = entry();
                        if (
                          typeof conversationId === "string" &&
                          conversationId !== ""
                        ) {
                          props.onConversation?.(conversationId);
                        }
                      }
                    : undefined
                }
                onSource={
                  (rows().find((item) => item.messageId === entry().id)
                    ?.taskId ?? "") !== ""
                    ? (): void => {
                        const taskId = rows().find(
                          (item) => item.messageId === entry().id,
                        )?.taskId;
                        if (
                          taskId !== undefined &&
                          taskId !== null &&
                          taskId !== ""
                        ) {
                          props.onTask?.(taskId);
                        }
                        chosenId.set("");
                      }
                    : undefined
                }
              />
            }
          >
            <View
              style={{
                padding: space[12],
                gap: space[8],
                flexShrink: 1,
                minHeight: 0,
                maxHeight: questionStripMaxHeight,
              }}
            >
              <Question item={entry()} docked />
              <If
                when={
                  rows().find((item) => item.messageId === entry().id)?.taskId
                }
              >
                <Button
                  label={uiText("jumpToSource")}
                  tone="ghost"
                  size={control.touch}
                  style={{ flexShrink: 0 }}
                  onPress={() => {
                    const taskId = rows().find(
                      (item) => item.messageId === entry().id,
                    )?.taskId;
                    if (
                      taskId !== undefined &&
                      taskId !== null &&
                      taskId !== ""
                    ) {
                      props.onTask?.(taskId);
                    }
                  }}
                />
              </If>
            </View>
          </If>
        )}
      </If>
      <If when={proposal()}>
        {(entry) => (
          <Modal
            title={uiText("proposalFromCaptain")}
            height={phone() ? proposalSheetHeight : undefined}
            phone={phone()}
            sheet={phone()}
            hideHeader
            overPhoneNavigation
            onClose={() => {
              proposalId.set("");
            }}
          >
            <View
              style={{
                ...row,
                height: control.touch,
                paddingLeft: space[16],
                paddingRight: space[8],
                gap: space[8],
                flexShrink: 0,
              }}
            >
              <Label weight={weight.strong} style={{ flex: 1 }}>
                {uiText("proposalFromCaptain")}
              </Label>
              <CloseButton
                size={control.lg}
                iconSize={icon.md}
                onPress={() => {
                  proposalId.set("");
                }}
              />
            </View>
            <Proposal operation={entry()} sheet />
          </Modal>
        )}
      </If>
    </View>
  );
}

function CustomSnooze(props: { onSubmit: (at: number) => void }): JSX.Element {
  const value = signal("");
  const field = createFieldValidation(() =>
    parseSnoozeTime(value()) === undefined
      ? uiText("inboxCustomInvalid")
      : undefined,
  );
  function submit(): void {
    const at = parseSnoozeTime(value());
    if (at === undefined) {
      field.reveal();
      return;
    }
    props.onSubmit(at);
  }
  return (
    <View style={{ padding: space[16], gap: space[12] }}>
      <FormField label={uiText("inboxCustomTime")} error={field.error()}>
        <Field
          label={uiText("inboxCustomTime")}
          value={value()}
          placeholder={uiText("inboxCustomHint")}
          invalid={field.error() !== undefined}
          onChange={(next) => {
            value.set(next);
          }}
          onBlur={field.reveal}
          onSubmit={submit}
        />
      </FormField>
      <Button
        label={uiText("inboxSnooze")}
        tone="primary"
        size={control.touch}
        onPress={submit}
      />
    </View>
  );
}

function PhoneSection(props: { label: string; count: number }): JSX.Element {
  return (
    <View
      style={{
        ...row,
        height: phoneSectionHeight,
        gap: space[4],
        paddingHorizontal: space[16],
        flexShrink: 0,
      }}
    >
      <Caption text={props.label} />
      <Label variant="caption" tone="muted">
        {props.count}
      </Label>
    </View>
  );
}

function PlainRow(props: {
  title: string;
  detail: string;
  when?: number;
  routines?: boolean;
  attention?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.title}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      style={{
        ...row,
        minHeight: rowHeight,
        paddingLeft: space[16],
        paddingRight: space[12],
        gap: space[12],
        borderBottomWidth: 1,
        borderColor: c().border,
        cursor: "pointer",
        ...hoverFade(),
      }}
    >
      <Icon
        name={props.routines === true ? "routines" : "captain"}
        size={icon.lg}
      />
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label lines={1}>{props.title}</Label>
        <Label variant="caption" tone="muted" lines={1}>
          {props.detail}
        </Label>
      </View>
      <If when={props.attention}>
        <StatusDot color={c().red} />
      </If>
      <If when={props.when}>
        <Label
          variant="caption"
          tone="muted"
          lines={1}
          style={{ flexShrink: 0 }}
        >
          {relativeTime(props.when!)}
        </Label>
      </If>
      <RowChevron />
    </View>
  );
}

function InboxMenu(props: {
  item: InboxItemView;
  at: Point;
  onClose: () => void;
  onOpen: () => void;
  onRead: () => void;
  onArchive: () => void;
  onSnooze: (choice: "1h" | "3h" | "1d" | "3d" | "1w") => void;
  onCustom: () => void;
  onTogglePin?: (() => void) | undefined;
}): JSX.Element {
  const c = colors();
  const choose = (run: () => void) => (): void => {
    props.onClose();
    run();
  };
  return (
    <View
      style={{
        position: "absolute",
        left: props.at.x,
        top: props.at.y,
        width: 1,
        height: 1,
      }}
    >
      <MenuFrame
        open
        offset={0}
        onOpenChange={(open) => {
          if (!open) {
            props.onClose();
          }
        }}
        popupStyle={{
          width: menuWidth,
          paddingVertical: space[4],
        }}
        trigger={<View style={{ width: 1, height: 1 }} />}
      >
        <ActionItem
          label={uiText("inboxOpen")}
          onSelect={choose(props.onOpen)}
        />
        <If when={props.onTogglePin !== undefined}>
          <ActionItem
            label={uiText(
              props.item.pinned === true
                ? "taskPriorityUnpin"
                : "taskPriorityPin",
            )}
            onSelect={choose(() => props.onTogglePin?.())}
          />
        </If>
        <ActionItem
          label={uiText(
            props.item.unread ? "inboxMarkRead" : "inboxMarkUnread",
          )}
          onSelect={choose(props.onRead)}
        />
        <ActionItem
          label={uiText("inboxArchive")}
          onSelect={choose(props.onArchive)}
        />
        <Each of={SNOOZE}>
          {(choice) => (
            <ActionItem
              label={`${uiText("inboxSnooze")} ${uiText(choice()[1])}`}
              onSelect={choose(() => {
                props.onSnooze(choice()[0]);
              })}
            />
          )}
        </Each>
        <ActionItem
          label={uiText("inboxSnoozeCustom")}
          onSelect={choose(props.onCustom)}
        />
      </MenuFrame>
    </View>
  );
}
