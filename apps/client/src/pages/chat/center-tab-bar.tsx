import type { ConversationInfo, MemberView } from "@yuki/client-contracts";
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
import { FocusAreas } from "../../app/focus-areas";
import { AgentFace } from "../../components/agent-face";
import { canHover, touchSlop } from "../../components/menu";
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
import { ConfirmDialog, hint } from "../../ui";
import { createRovingFocus } from "../../ui/behaviors";
import { activeReply } from "./member-status";

import {
  fileTabLabel,
  joinDisplayPath,
  MAIN_TAB_ID,
  type CenterFileTab,
  type CenterTab,
  type CenterTabsController,
  type CenterTerminalTab,
} from "./center-tabs-state";

/** Cap each tab pill's width so several tabs stay legible on one horizontal row. */
// design-value: tab strip pill max width matches desktop tab bar density
const tabMaxWidth = 200;
export function CenterTabBar(props: {
  controller: CenterTabsController;
  mainLabel: string;
  mainAgentId?: string | null | undefined;
  task?: boolean;
  phone: boolean;
}) {
  const host = useHost();
  const c = colors();
  const banner = props.controller.banner;
  const closingFile = signal<CenterFileTab | undefined>(undefined);
  const closingTerminal = signal<CenterTerminalTab | undefined>(undefined);
  const endingTerminal = signal(false);
  const closeTerminalError = signal("");

  const allTabIds = () => [
    MAIN_TAB_ID,
    ...props.controller.tabs().map((one) => one.id),
  ];

  // Only an explicit press hands off to the newly visible composer.
  // Arrow keys keep roving on the tab strip.
  const areas = FocusAreas();
  function pressTab(tab?: CenterTab) {
    const id = tab?.id ?? MAIN_TAB_ID;
    props.controller.select(id);
    if (!props.phone && (!tab || tab.kind === "session"))
      queueMicrotask(() => {
        if (props.controller.activeId() === id) areas?.focusComposer();
      });
  }
  const roving = createRovingFocus<string>({
    orientation: "horizontal",
    activeId: () => props.controller.activeId(),
    items: () => allTabIds().map((id) => ({ id })),
    onFocusChange: (id) => props.controller.select(id),
  });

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
      return uiText("centerTerminalName", { index: tab.number });
    return sessionDisplayName(tab);
  };

  return (
    <View style={{ flexShrink: 0 }}>
      <If when={props.controller.tabs().length > 0}>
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
          <View
            role="tablist"
            accessibilityLabel={uiText("centerTabsLabel")}
            captureKeys={roving.captureKeys}
            onKeyDown={roving.onKeyDown}
            style={{
              ...row,
              flex: 1,
              minWidth: 0,
              alignItems: "center",
              gap: space[4],
            }}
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
                  hitSlop={touchSlop(control.md)}
                  tooltip={hint(props.mainLabel, c)}
                  accessibilityState={{ selected: active() }}
                  onPress={() => pressTab()}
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
                    paddingHorizontal: props.task ? space[8] : space[12],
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
                  <If when={!props.task}>
                    <Label
                      variant="small"
                      weight={active() ? weight.strong : weight.regular}
                      tone={active() ? "ink" : "mutedInk"}
                      lines={1}
                      style={{ flexShrink: 1, minWidth: 0 }}
                    >
                      {props.mainLabel || uiText("centerMainSession")}
                    </Label>
                  </If>
                </View>
              );
            })()}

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
              <Each of={props.controller.tabs()} key={(tab) => tab.id}>
                {(tab) => {
                  const active = () => props.controller.activeId() === tab().id;
                  const label = () => tabLabel(tab());
                  const detail = () => {
                    const item = tab();
                    if (item.kind === "file")
                      return joinDisplayPath(item.rootPath, item.path);
                    return item.kind === "terminal" ? item.rootPath : label();
                  };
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
                        backgroundColor: active()
                          ? c().selected
                          : "transparent",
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
                        tooltip={hint(detail(), c)}
                        accessibilityState={{ selected: active() }}
                        onPress={() => pressTab(tab())}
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
                                {(id) => (
                                  <AgentFace id={id()} size={avatar.sm} />
                                )}
                              </If>
                            );
                          }}
                        </If>
                        <Label
                          variant="small"
                          weight={active() ? weight.strong : weight.regular}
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
                          canHover
                            ? { backgroundColor: c().selected }
                            : undefined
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
            </Scroll>
          </View>
        </View>
      </If>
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
