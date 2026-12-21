/**
 * Central horizontal tab strip sitting above the main conversation, file, terminal, and
 * temporary-session views.
 *
 * Keeps the main session tab permanently first (non-closable), renders open file / terminal /
 * temporary-session tabs with icons and close buttons, offers a `+` menu for launching a new
 * terminal, launching a new temporary session (in a task), or reconnecting existing background
 * terminals / closed temporary sessions, and guards unsaved files and running terminals on close.
 */
import type {
  ConversationInfo,
  MemberView,
  WorkspaceSessionInfo,
  WorkspaceTarget,
  WorkspaceTerminalInfo,
} from "@eta/client-contracts";
import { Scroll, signal, View } from "nsh";
import {
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  Modal,
  row,
} from "../../components";
import { AgentFace } from "../../components/agent-face";
import {
  canHover,
  inSheet,
  MenuFrame,
  MenuRow,
  MenuRule,
  touchRow,
  touchScreen,
  touchSlop,
} from "../../components/menu";
import { chosenFade, hoverFade } from "../../components/motion";
import { dotSize, StatusDot } from "../../components/status-dot";
import {
  avatar,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { logProblem, problemText } from "../../services/problem-text";
import { ConfirmDialog } from "../../ui";
import { createRovingFocus } from "../../ui/behaviors";
import { activeReply } from "./member-status";
import { workspaceProblem } from "./workspace-policy";
import {
  fileTabLabel,
  MAIN_TAB_ID,
  numberForSession,
  numberForTerminal,
  terminalTabLabel,
  type CenterFileTab,
  type CenterTab,
  type CenterTabsController,
  type CenterTerminalTab,
} from "./center-tabs-state";

/** Cap each tab pill's width so several tabs stay legible on one horizontal row. */
// design-value: tab strip pill max width matches desktop tab bar density
const tabMaxWidth = 200;
/** Anchored popup width for the `+` menu. */
// design-value: action menu popup width for terminal and temporary session labels
const addMenuWidth = 220;
const sheetRowHeight = 52;
const desktopRowHeight = 32;

export function CenterTabBar(props: {
  controller: CenterTabsController;
  mainLabel: string;
  mainAgentId?: string | null | undefined;
  target: () => WorkspaceTarget | undefined;
  rootPath: () => string | undefined;
  taskId?: string | undefined;
  phone: boolean;
}) {
  const host = useHost();
  const c = colors();
  const addOpen = signal(false);
  const creating = signal(false);
  const banner = signal("");
  const backgroundTerminals = signal<WorkspaceTerminalInfo[]>([]);
  const backgroundSessions = signal<WorkspaceSessionInfo[]>([]);

  const closingFile = signal<CenterFileTab | undefined>(undefined);
  const closingTerminal = signal<CenterTerminalTab | undefined>(undefined);
  const endingTerminal = signal(false);
  const closeTerminalError = signal("");

  const canTerminal = () =>
    Boolean(props.target()) && host.can("taskWorkspace.terminalOpen");
  const canTempSession = () =>
    Boolean(props.taskId) && host.can("taskWorkspace.sessionCreate");
  const showAddMenu = () => canTerminal() || canTempSession();

  const allTabIds = () => [
    MAIN_TAB_ID,
    ...props.controller.tabs().map((one) => one.id),
  ];

  const roving = createRovingFocus<string>({
    orientation: "horizontal",
    activeId: () => props.controller.activeId(),
    items: () => allTabIds().map((id) => ({ id })),
    onFocusChange: (id) => props.controller.select(id),
  });

  async function refreshAddMenu() {
    const target = props.target();
    if (target && host.can("taskWorkspace.terminalList")) {
      try {
        const listed = await host.call("taskWorkspace", "terminalList", target);
        backgroundTerminals.set(listed.terminals.filter((one) => one.open));
      } catch {
        backgroundTerminals.set([]);
      }
    } else {
      backgroundTerminals.set([]);
    }
    if (props.taskId && host.can("taskWorkspace.sessionList")) {
      try {
        const listed = await host.call("taskWorkspace", "sessionList", {
          taskId: props.taskId,
          ...(target?.directoryId ? { directoryId: target.directoryId } : {}),
        });
        backgroundSessions.set(listed.sessions);
      } catch {
        backgroundSessions.set([]);
      }
    } else {
      backgroundSessions.set([]);
    }
  }

  async function openNewTerminal() {
    const target = props.target();
    if (!target || creating()) return;
    creating.set(true);
    banner.set("");
    try {
      const opened = await host.call("taskWorkspace", "terminalOpen", target);
      props.controller.openTerminal({
        target,
        terminalId: opened.terminalId,
        rootPath: props.rootPath(),
      });
    } catch (error) {
      logProblem(error);
      banner.set(workspaceProblem(error));
    } finally {
      creating.set(false);
    }
  }

  async function openNewTempSession() {
    if (!props.taskId || creating()) return;
    const target = props.target();
    creating.set(true);
    banner.set("");
    try {
      const created = await host.call("taskWorkspace", "sessionCreate", {
        taskId: props.taskId,
        ...(target?.directoryId ? { directoryId: target.directoryId } : {}),
      });
      props.controller.openSession(created.session);
    } catch (error) {
      logProblem(error);
      banner.set(workspaceProblem(error));
    } finally {
      creating.set(false);
    }
  }

  function requestClose(tab: CenterTab) {
    if (tab.kind === "file") {
      const isDirty =
        props.controller.hooks.isFileDirty.get(tab.id)?.() ?? false;
      if (isDirty) {
        closingFile.set(tab);
        return;
      }
      props.controller.remove(tab.id);
      return;
    }
    if (tab.kind === "terminal") {
      const running =
        props.controller.hooks.isTerminalRunning.get(tab.id)?.() ?? false;
      if (running) {
        closeTerminalError.set("");
        closingTerminal.set(tab);
        return;
      }
      props.controller.remove(tab.id);
      return;
    }
    // Closing a temporary session tab closes only the view: never deletes messages or stops a run.
    props.controller.remove(tab.id);
  }

  async function endAndCloseTerminal(tab: CenterTerminalTab) {
    if (endingTerminal()) return;
    endingTerminal.set(true);
    closeTerminalError.set("");
    try {
      await host.call("taskWorkspace", "terminalClose", {
        ...tab.target,
        terminalId: tab.terminalId,
      });
      closingTerminal.set(undefined);
      props.controller.remove(tab.id);
    } catch (error) {
      logProblem(error);
      closeTerminalError.set(
        problemText(error, host.names) || uiText("centerTerminalCloseFailed"),
      );
    } finally {
      endingTerminal.set(false);
    }
  }

  const sessionRunning = (conversationId: string) => {
    const members =
      host.section<MemberView[]>(
        `conversations.${conversationId}`,
        "members",
      ) ?? [];
    return members.some((member) => activeReply(member.status));
  };

  const sessionDisplayName = (tab: Extract<CenterTab, { kind: "session" }>) => {
    const info = host.section<ConversationInfo>(
      `conversations.${tab.conversationId}`,
      "info",
    );
    const liveName = info?.name?.trim();
    const project = info?.projectId
      ? host.projects().find((one) => one.id === info.projectId)
      : undefined;
    // Use the numbered temporary-session label until the conversation has a distinct title.
    if (liveName && liveName !== project?.name) return liveName;
    if (tab.name && tab.name !== project?.name) return tab.name;
    return uiText("centerTempSessionName", { index: tab.number });
  };

  const sessionAgentId = (tab: Extract<CenterTab, { kind: "session" }>) => {
    const info = host.section<ConversationInfo>(
      `conversations.${tab.conversationId}`,
      "info",
    );
    return info?.stewardId ?? info?.leaderId ?? undefined;
  };

  const tabLabel = (tab: CenterTab) => {
    if (tab.kind === "file") return fileTabLabel(tab, props.controller.tabs());
    if (tab.kind === "terminal")
      return terminalTabLabel(
        tab,
        props.controller.tabs(),
        uiText("centerTerminalName", { index: tab.number }),
      );
    return sessionDisplayName(tab);
  };

  const detachedTerminals = () => {
    const openIds = new Set(
      props.controller
        .tabs()
        .filter((one): one is CenterTerminalTab => one.kind === "terminal")
        .map((one) => one.terminalId),
    );
    return backgroundTerminals().filter((one) => !openIds.has(one.terminalId));
  };

  const detachedSessions = () => {
    const openIds = new Set(
      props.controller
        .tabs()
        .filter((one) => one.kind === "session")
        .map((one) => one.conversationId),
    );
    return backgroundSessions().filter(
      (one) => !openIds.has(one.conversationId),
    );
  };

  const menuRowStyle = () => ({
    ...row,
    gap: space[8],
    paddingHorizontal: inSheet() ? space[16] : space[12],
    minHeight: inSheet()
      ? sheetRowHeight
      : touchScreen
        ? touchRow
        : desktopRowHeight,
  });

  return (
    <View style={{ flexShrink: 0 }}>
      <View
        testID="center-tab-bar"
        style={{
          ...row,
          alignItems: "center",
          height: space[40],
          paddingHorizontal: space[8],
          gap: space[4],
          borderBottomWidth: 1,
          borderColor: c().border,
          backgroundColor: c().canvas,
        }}
      >
        <Scroll
          horizontal
          scrollbar={false}
          style={{ flex: 1, minWidth: 0, height: space[40] }}
          contentStyle={{
            ...row,
            alignItems: "center",
            gap: space[4],
            height: space[40],
          }}
        >
          <View
            role="tablist"
            accessibilityLabel={uiText("centerTabsLabel")}
            captureKeys={roving.captureKeys}
            onKeyDown={roving.onKeyDown}
            style={{ ...row, alignItems: "center", gap: space[4] }}
          >
            {/* Permanent main session tab (never closable). */}
            {(() => {
              const active = () => props.controller.activeId() === MAIN_TAB_ID;
              return (
                <View
                  ref={(node) => roving.register(MAIN_TAB_ID, node)}
                  testID="center-tab-main"
                  role="tab"
                  focusable={roving.isTabStop(MAIN_TAB_ID)}
                  accessibilityLabel={
                    props.mainLabel || uiText("centerMainSession")
                  }
                  accessibilityState={{ selected: active() }}
                  onPress={() => props.controller.select(MAIN_TAB_ID)}
                  hoverStyle={
                    canHover && !active()
                      ? { backgroundColor: c().selectedSoft }
                      : undefined
                  }
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[4],
                    height: control.md,
                    maxWidth: tabMaxWidth,
                    paddingHorizontal: space[12],
                    borderRadius: radius.lg,
                    backgroundColor: active() ? c().selected : "transparent",
                    cursor: "pointer",
                    flexShrink: 0,
                    ...hoverFade(),
                    ...chosenFade(active()),
                  }}
                >
                  <If
                    when={props.mainAgentId}
                    else={
                      <Icon
                        name="chat"
                        size={icon.sm}
                        tone={active() ? "ink" : "muted"}
                      />
                    }
                  >
                    {(id) => <AgentFace id={id()} size={avatar.sm} />}
                  </If>
                  <Label
                    variant="small"
                    weight={active() ? weight.medium : weight.regular}
                    tone={active() ? "ink" : "mutedInk"}
                    lines={1}
                    style={{ flexShrink: 1, minWidth: 0 }}
                  >
                    {props.mainLabel || uiText("centerMainSession")}
                  </Label>
                </View>
              );
            })()}

            <Each of={props.controller.tabs()} key={(tab) => tab.id}>
              {(tab) => {
                const active = () => props.controller.activeId() === tab().id;
                const label = () => tabLabel(tab());
                const dirty = () =>
                  tab().kind === "file" &&
                  (props.controller.hooks.isFileDirty.get(tab().id)?.() ??
                    false);
                const busy = () => {
                  const current = tab();
                  return (
                    current.kind === "session" &&
                    sessionRunning(current.conversationId)
                  );
                };
                return (
                  <View
                    style={{
                      ...row,
                      alignItems: "center",
                      height: control.md,
                      maxWidth: tabMaxWidth,
                      paddingLeft: space[12],
                      paddingRight: space[4],
                      gap: space[4],
                      borderRadius: radius.lg,
                      backgroundColor: active() ? c().selected : "transparent",
                      flexShrink: 0,
                      ...hoverFade(),
                      ...chosenFade(active()),
                    }}
                  >
                    <View
                      ref={(node) => roving.register(tab().id, node)}
                      testID={`center-tab-${tab().id}`}
                      role="tab"
                      focusable={roving.isTabStop(tab().id)}
                      accessibilityLabel={label()}
                      accessibilityState={{ selected: active() }}
                      onPress={() => props.controller.select(tab().id)}
                      hoverStyle={
                        canHover && !active()
                          ? { backgroundColor: c().selectedSoft }
                          : undefined
                      }
                      focusVisibleStyle={focusRing(c(), "inset")}
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[4],
                        minWidth: 0,
                        flexShrink: 1,
                        height: control.md,
                        cursor: "pointer",
                      }}
                    >
                      <If when={tab().kind === "file"}>
                        <Icon
                          name="file"
                          size={icon.sm}
                          tone={active() ? "ink" : "muted"}
                        />
                      </If>
                      <If when={tab().kind === "terminal"}>
                        <Icon
                          name="terminal"
                          size={icon.sm}
                          tone={active() ? "ink" : "muted"}
                        />
                      </If>
                      <If when={tab().kind === "session"}>
                        {() => {
                          const current = tab() as Extract<
                            CenterTab,
                            { kind: "session" }
                          >;
                          const agentId = sessionAgentId(current);
                          return (
                            <If
                              when={agentId}
                              else={
                                <Icon
                                  name="chat"
                                  size={icon.sm}
                                  tone={active() ? "ink" : "muted"}
                                />
                              }
                            >
                              {(id) => <AgentFace id={id()} size={avatar.sm} />}
                            </If>
                          );
                        }}
                      </If>
                      <Label
                        variant="small"
                        mono={tab().kind === "terminal"}
                        weight={active() ? weight.medium : weight.regular}
                        tone={active() ? "ink" : "mutedInk"}
                        lines={1}
                        style={{ flexShrink: 1, minWidth: 0 }}
                      >
                        {label()}
                      </Label>
                      <If when={dirty()}>
                        <StatusDot color={c().warning} />
                      </If>
                      <If when={busy()}>
                        <View
                          style={{
                            width: dotSize,
                            height: dotSize,
                            borderRadius: radius.pill,
                            backgroundColor: c().blue,
                            flexShrink: 0,
                          }}
                        />
                      </If>
                    </View>
                    <View
                      testID={`center-tab-close-${tab().id}`}
                      role="button"
                      accessibilityLabel={uiText("centerCloseTab", {
                        name: label(),
                      })}
                      hitSlop={touchSlop(space[16])}
                      onPress={() => requestClose(tab())}
                      hoverStyle={
                        canHover ? { backgroundColor: c().selected } : undefined
                      }
                      focusVisibleStyle={focusRing(c(), "inset")}
                      style={{
                        width: space[20],
                        height: space[20],
                        borderRadius: radius.sm,
                        alignItems: "center",
                        justifyContent: "center",
                        cursor: "pointer",
                        flexShrink: 0,
                      }}
                    >
                      <Icon name="close" size={icon.sm} tone="muted" />
                    </View>
                  </View>
                );
              }}
            </Each>
          </View>

          <If when={showAddMenu()}>
            <MenuFrame
              align="start"
              disabled={creating()}
              onOpenChange={(open) => {
                addOpen.set(open);
                if (open) void refreshAddMenu();
              }}
              popupStyle={{
                width: addMenuWidth,
                paddingVertical: space[4],
                borderWidth: 1,
                borderColor: c().strong,
                backgroundColor: c().canvas,
              }}
              trigger={
                <View
                  testID="center-tab-add"
                  role="button"
                  accessibilityLabel={uiText("centerTabAdd")}
                  accessibilityState={{
                    expanded: addOpen(),
                    disabled: creating(),
                  }}
                  hitSlop={touchSlop(control.md)}
                  hoverStyle={
                    canHover ? { backgroundColor: c().selectedSoft } : undefined
                  }
                  focusVisibleStyle={focusRing(c())}
                  style={{
                    width: control.md,
                    height: control.md,
                    borderRadius: radius.md,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: addOpen() ? c().selected : "transparent",
                    cursor: creating() ? "default" : "pointer",
                    flexShrink: 0,
                  }}
                >
                  <Icon name="plus" size={icon.md} tone="mutedInk" />
                </View>
              }
            >
              <If when={canTerminal()}>
                <MenuRow
                  label={uiText("centerAddTerminal")}
                  style={menuRowStyle()}
                  onSelect={() => void openNewTerminal()}
                >
                  <Icon name="terminal" size={icon.md} tone="muted" />
                  <Label variant="small" style={{ flex: 1 }}>
                    {uiText("centerAddTerminal")}
                  </Label>
                </MenuRow>
              </If>
              <If when={canTempSession()}>
                <MenuRow
                  label={uiText("centerAddTempSession")}
                  style={menuRowStyle()}
                  onSelect={() => void openNewTempSession()}
                >
                  <Icon name="chat" size={icon.md} tone="muted" />
                  <Label variant="small" style={{ flex: 1 }}>
                    {uiText("centerAddTempSession")}
                  </Label>
                </MenuRow>
              </If>
              <If when={detachedTerminals().length > 0}>
                <MenuRule style={{ height: 1, backgroundColor: c().border }} />
                <Each of={detachedTerminals()} key={(item) => item.terminalId}>
                  {(item) => {
                    const num = numberForTerminal(
                      props.controller.record,
                      item().terminalId,
                    );
                    const text = uiText("centerExistingTerminal", {
                      index: num,
                    });
                    return (
                      <MenuRow
                        label={text}
                        style={menuRowStyle()}
                        onSelect={() => {
                          const target = props.target();
                          if (!target) return;
                          props.controller.openTerminal({
                            target,
                            terminalId: item().terminalId,
                            rootPath: props.rootPath(),
                          });
                        }}
                      >
                        <Icon name="terminal" size={icon.sm} tone="muted" />
                        <Label variant="small" lines={1} style={{ flex: 1 }}>
                          {text}
                        </Label>
                      </MenuRow>
                    );
                  }}
                </Each>
              </If>
              <If when={detachedSessions().length > 0}>
                <MenuRule style={{ height: 1, backgroundColor: c().border }} />
                <Each
                  of={detachedSessions()}
                  key={(item) => item.conversationId}
                >
                  {(item) => {
                    const num = numberForSession(
                      props.controller.record,
                      item().conversationId,
                    );
                    const displayName = uiText("centerTempSessionName", {
                      index: num,
                    });
                    const text = uiText("centerReopenTempSession", {
                      name: displayName,
                    });
                    return (
                      <MenuRow
                        label={text}
                        style={menuRowStyle()}
                        onSelect={() => props.controller.openSession(item())}
                      >
                        <Icon name="chat" size={icon.sm} tone="muted" />
                        <Label variant="small" lines={1} style={{ flex: 1 }}>
                          {text}
                        </Label>
                      </MenuRow>
                    );
                  }}
                </Each>
              </If>
            </MenuFrame>
          </If>
        </Scroll>
      </View>

      <If when={banner() !== ""}>
        <View
          role="alert"
          testID="center-tab-error"
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[4],
            borderBottomWidth: 1,
            borderColor: c().border,
            backgroundColor: c().surface,
          }}
        >
          <Label variant="caption" tone="red" style={{ flex: 1 }}>
            {banner()}
          </Label>
          <Button
            label={uiText("dismiss")}
            icon="close"
            iconOnly
            tone="ghost"
            size={control.sm}
            iconSize={icon.sm}
            onPress={() => banner.set("")}
          />
        </View>
      </If>

      <If when={closingFile()}>
        {(tab) => (
          <ConfirmDialog
            phone={props.phone}
            title={uiText("centerCloseUnsavedTitle")}
            description={uiText("centerCloseUnsavedBody", {
              path: tab().path,
            })}
            confirmLabel={uiText("centerDiscardAndClose")}
            tone="danger"
            onClose={() => closingFile.set(undefined)}
            onConfirm={() => {
              const current = tab();
              props.controller.hooks.discardFileDraft.get(current.id)?.();
              closingFile.set(undefined);
              props.controller.remove(current.id);
            }}
          />
        )}
      </If>

      <If when={closingTerminal()}>
        {(tab) => (
          <Modal
            title={uiText("centerCloseTerminalTitle")}
            phone={props.phone}
            sheet={props.phone}
            plainSheetHeader={props.phone}
            overPhoneNavigation
            hideHeader={props.phone}
            compact={!props.phone}
            titleWeight={weight.regular}
            dismissible={!endingTerminal()}
            onClose={() => closingTerminal.set(undefined)}
          >
            <View
              style={{
                paddingTop: space[8],
                paddingHorizontal: props.phone ? space[16] : 0,
                gap: space[8],
              }}
            >
              <If when={props.phone}>
                <Label weight={weight.strong}>
                  {uiText("centerCloseTerminalTitle")}
                </Label>
              </If>
              <Label variant="small" tone="muted">
                {uiText("centerCloseTerminalBody")}
              </Label>
              <If when={closeTerminalError() !== ""}>
                <Label variant="small" tone="red">
                  {closeTerminalError()}
                </Label>
              </If>
              <View
                style={
                  props.phone
                    ? {
                        paddingVertical: space[12],
                        gap: space[8],
                        flexDirection: "column-reverse",
                      }
                    : {
                        ...row,
                        gap: space[8],
                        justifyContent: "flex-end",
                        paddingTop: space[12],
                      }
                }
              >
                <Button
                  label={uiText("cancel")}
                  size={props.phone ? control.touch : control.md}
                  exit
                  disabled={endingTerminal()}
                  onPress={() => closingTerminal.set(undefined)}
                />
                <Button
                  label={uiText("centerCloseTabOnly")}
                  tone="plain"
                  size={props.phone ? control.touch : control.md}
                  disabled={endingTerminal()}
                  onPress={() => {
                    const current = tab();
                    closingTerminal.set(undefined);
                    props.controller.remove(current.id);
                  }}
                />
                <Button
                  label={uiText("centerEndTerminal")}
                  tone="danger"
                  size={props.phone ? control.touch : control.md}
                  busy={endingTerminal()}
                  onPress={() => void endAndCloseTerminal(tab())}
                />
              </View>
            </View>
          </Modal>
        )}
      </If>
    </View>
  );
}
