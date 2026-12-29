import { effect, keymap, platform, Scroll, signal, View, type JSX } from "nsh";

import { FocusAreas } from "../../app/focus-areas";
import { AgentFace } from "../../components/agent-face";
import { canHover, touchSlop } from "../../ui/pointer";

import { LinearStatusIcon } from "../../components/status-dot";

import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  ConfirmDialog,
  hint,
  Button,
  colors,
  focusRing,
  Icon,
  Label,
  row,
  chosenFade,
  hoverFade,
  dotSize,
  StatusDot,
  avatar,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import { createRovingFocus, shortcuts } from "../../ui/behaviors";
import { overlayShowing } from "../../ui/behaviors/dismissable";
import { activeReply } from "./member-status";
import { effectiveNativeChildStatus } from "../../services/native-child-status";

import {
  artifactTabLabel,
  browserTabLabel,
  changesTabLabel,
  fileTabLabel,
  joinDisplayPath,
  MAIN_TAB_ID,
  subagentTabLabel,
  type CenterArtifactTab,
  type CenterFileTab,
  type CenterSubagentTab,
  type CenterSwarmWorkerTab,
  type CenterTab,
  type CenterTabsController,
} from "./center-tabs-state";
import {
  stateTargets,
  type ArtifactDetail,
  type ViewCore,
  type NativeChildView,
  type BrowserTabState,
  type SwarmSummaryMemberView,
} from "@yuki/client-contracts";
import { SwarmMemberDot, swarmStateLabel } from "../../components/swarm-dot";
import { findSwarmForTask, formatRuntimeModel } from "../../services/swarms";

/** Cap each tab pill's width so several tabs stay legible on one horizontal row. */
// design-value: tab strip pill max width matches desktop tab bar density
const tabMaxWidth = 200;
export function CenterTabBar(props: {
  controller: CenterTabsController;
  mainLabel: string;
  mainAgentId?: string | null | undefined;
  task?: boolean;
  phone: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const banner = props.controller.banner;
  const closingFile = signal<CenterFileTab | undefined>();
  const closingArtifact = signal<CenterArtifactTab | undefined>();
  const allTabIds = (): string[] => [
    MAIN_TAB_ID,
    ...props.controller.tabs().map((one) => one.id),
  ];

  // Only an explicit press hands off to the newly visible composer.
  // Arrow keys keep roving on the tab strip.
  const areas = FocusAreas();
  function pressTab(tab?: CenterTab): void {
    const id = tab?.id ?? MAIN_TAB_ID;
    props.controller.select(id);
    if (
      !props.phone &&
      (!tab || tab.kind === "session" || tab.kind === "swarmWorker")
    ) {
      queueMicrotask(() => {
        if (props.controller.activeId() === id) areas?.focusComposer();
      });
    }
  }
  const roving = createRovingFocus<string>({
    orientation: "horizontal",
    activeId: () => props.controller.activeId(),
    items: () => allTabIds().map((id) => ({ id })),
    onFocusChange: (id) => {
      props.controller.select(id);
    },
  });

  function requestClose(tab: CenterTab): void {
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
    if (tab.kind === "artifact") {
      const hasDraft =
        props.controller.hooks.hasArtifactDraft.get(tab.id)?.() ?? false;
      if (hasDraft) {
        closingArtifact.set(tab);
        return;
      }
      props.controller.remove(tab.id);
      return;
    }
    if (tab.kind === "terminal") {
      void props.controller.closeTerminal(tab);
      return;
    }
    if (tab.kind === "browser") {
      void props.controller.closeBrowser(tab);
      return;
    }
    // Closing a temporary session, Swarm worker, or read-only subagent tab closes only the view.
    props.controller.remove(tab.id);
  }

  // AppKit checks nsh bindings before the window's Close menu item. Leave
  // the command unbound on the main chat, temporary sessions, and Swarm worker chats.
  effect(() => {
    if (platform.os !== "macos" && platform.os !== "web") {
      return;
    }
    const { activeId, tabs } = props.controller;
    const tab = tabs().find((item) => item.id === activeId());
    if (!tab || tab.kind === "session" || tab.kind === "swarmWorker") {
      return;
    }
    return keymap.bind(
      shortcuts.closeTab,
      () => {
        if (activeId() !== tab.id || overlayShowing()) {
          return;
        }
        requestClose(tab);
      },
      { when: "always", overFocused: true },
    );
  });

  const sessionRunning = (conversationId: string): boolean => {
    const members =
      host.section(`conversations.${conversationId}`, "members") ?? [];
    return members.some((member) => activeReply(member.status));
  };

  const sessionDisplayName = (
    tab: Extract<CenterTab, { kind: "session" }>,
  ): string => {
    const info = host.section(`conversations.${tab.conversationId}`, "info");
    const summary = host.conversation(tab.conversationId);
    const name = (info?.name ?? summary?.name ?? tab.name ?? "").trim();
    return name || uiText("centerFreeChatName", { index: tab.number });
  };

  const sessionAgentId = (
    tab: Extract<CenterTab, { kind: "session" }>,
  ): string | undefined => {
    const info = host.section(`conversations.${tab.conversationId}`, "info");
    return info?.stewardId ?? info?.leaderId ?? undefined;
  };

  const subagentView = (
    tab: CenterSubagentTab,
  ): NativeChildView | undefined => {
    const list =
      host.section(`sessions.${tab.sessionId}`, "nativeChildren") ?? [];
    return list.find((item) => item.id === tab.childKey);
  };

  const subagentDisplayName = (tab: CenterSubagentTab): string =>
    subagentView(tab)?.name ?? tab.name;

  const artifactDisplayName = (tab: CenterArtifactTab): string => {
    const meta = host.section<ArtifactDetail | null>(
      stateTargets.artifact(tab.artifactId),
      "meta",
    );
    return artifactTabLabel(tab, meta?.title);
  };

  const swarmWorkerMember = (
    tab: CenterSwarmWorkerTab,
  ): SwarmSummaryMemberView | undefined => {
    if (!host.can("swarms.get")) {
      return undefined;
    }
    const swarm = findSwarmForTask(host.list("swarms"), tab.taskId);
    return swarm?.members.find(
      (member) => member.conversationId === tab.conversationId,
    );
  };

  const tabLabel = (tab: CenterTab): string => {
    if (tab.kind === "file") {
      return fileTabLabel(tab, props.controller.tabs());
    }
    if (tab.kind === "changes") {
      return changesTabLabel(tab, props.controller.tabs());
    }
    if (tab.kind === "terminal") {
      return uiText("centerTerminalName", { index: tab.number });
    }
    if (tab.kind === "browser") {
      return browserTabLabel(tab, props.controller.browserState(tab.id));
    }
    if (tab.kind === "subagent") {
      return subagentTabLabel(
        tab,
        props.controller.tabs(),
        subagentDisplayName,
      );
    }
    if (tab.kind === "artifact") {
      return artifactDisplayName(tab);
    }
    if (tab.kind === "swarmWorker") {
      const live = swarmWorkerMember(tab);
      return (live?.name ?? tab.memberName).trim() || tab.memberName;
    }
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
            {((): JSX.Element => {
              const active = (): boolean =>
                props.controller.activeId() === MAIN_TAB_ID;
              return (
                <View
                  ref={(node) => {
                    roving.register(MAIN_TAB_ID, node);
                  }}
                  testID="center-tab-main"
                  role="tab"
                  focusable={roving.isTabStop(MAIN_TAB_ID)}
                  accessibilityLabel={
                    props.mainLabel || uiText("centerMainSession")
                  }
                  hitSlop={touchSlop(control.md)}
                  tooltip={hint(props.mainLabel, c)}
                  accessibilityState={{ selected: active() }}
                  onPress={() => {
                    pressTab();
                  }}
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
                    paddingHorizontal:
                      props.task === true ? space[8] : space[12],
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
                  <If when={props.task !== true}>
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
                  const active = (): boolean =>
                    props.controller.activeId() === tab().id;
                  const label = (): string => tabLabel(tab());
                  const detail = (): string | undefined => {
                    const item = tab();
                    if (item.kind === "file") {
                      return joinDisplayPath(item.rootPath, item.path);
                    }
                    if (item.kind === "changes") {
                      if (item.pullRequests) {
                        return label();
                      }
                      return [label(), item.baseline, item.rootPath]
                        .filter(Boolean)
                        .join(" · ");
                    }
                    if (item.kind === "browser") {
                      const live = props.controller.browserState(item.id);
                      const url = live?.url ?? item.initialState.url;
                      return [
                        label(),
                        url && url !== "about:blank" ? url : undefined,
                        item.nodeLabel,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                    }
                    if (item.kind === "swarmWorker") {
                      const live = swarmWorkerMember(item);
                      return [
                        label(),
                        live
                          ? swarmStateLabel(live.state, live.done)
                          : undefined,
                        live
                          ? formatRuntimeModel(live.runtime, live.model)
                          : undefined,
                      ]
                        .filter(Boolean)
                        .join(" · ");
                    }
                    return item.kind === "terminal" ? item.rootPath : label();
                  };
                  const dirty = (): boolean =>
                    (tab().kind === "file" &&
                      (props.controller.hooks.isFileDirty.get(tab().id)?.() ??
                        false)) ||
                    (tab().kind === "artifact" &&
                      (props.controller.hooks.hasArtifactDraft.get(
                        tab().id,
                      )?.() ??
                        false));
                  const busy = (): boolean => {
                    const current = tab();
                    return (
                      current.kind === "session" &&
                      sessionRunning(current.conversationId)
                    );
                  };
                  const subagentStatus = ():
                    | "pending"
                    | "running"
                    | "completed"
                    | "failed"
                    | "paused"
                    | "stopped"
                    | undefined => {
                    const current = tab();
                    if (current.kind !== "subagent") {
                      return undefined;
                    }
                    const view = subagentView(current);
                    if (!view) {
                      return undefined;
                    }
                    const core = host.section<ViewCore>(
                      `sessions.${current.sessionId}`,
                      "core",
                    );
                    return effectiveNativeChildStatus(view, core?.running);
                  };
                  const browserLive = (): BrowserTabState | undefined => {
                    const current = tab();
                    if (current.kind !== "browser") {
                      return undefined;
                    }
                    return (
                      props.controller.browserState(current.id) ??
                      current.initialState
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
                        ref={(node) => {
                          roving.register(tab().id, node);
                        }}
                        testID={`center-tab-${tab().id}`}
                        role="tab"
                        focusable={roving.isTabStop(tab().id)}
                        accessibilityLabel={label()}
                        tooltip={hint(detail(), c)}
                        accessibilityState={{ selected: active() }}
                        onPress={() => {
                          pressTab(tab());
                        }}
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
                        <If when={tab().kind === "changes"}>
                          <Icon
                            name="gitDiff"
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
                        <If when={tab().kind === "browser"}>
                          <Icon
                            name="globe"
                            size={icon.sm}
                            tone={active() ? "ink" : "muted"}
                          />
                        </If>
                        <If when={tab().kind === "subagent"}>
                          <Icon
                            name="gitBranch"
                            size={icon.sm}
                            tone={active() ? "ink" : "muted"}
                          />
                        </If>
                        <If when={tab().kind === "artifact"}>
                          <Icon
                            name="artifact"
                            size={icon.sm}
                            tone={active() ? "ink" : "muted"}
                          />
                        </If>
                        <If when={tab().kind === "swarmWorker"}>
                          {() => {
                            const current = tab();
                            if (current.kind !== "swarmWorker") {
                              return null;
                            }
                            const live = ():
                              | SwarmSummaryMemberView
                              | undefined => swarmWorkerMember(current);
                            return (
                              <SwarmMemberDot
                                state={live()?.state ?? "waiting"}
                                done={live()?.done}
                              />
                            );
                          }}
                        </If>
                        <If when={tab().kind === "session"}>
                          {() => {
                            const current = tab() as Extract<
                              CenterTab,
                              { kind: "session" }
                            >;
                            const agentId = (): string | undefined =>
                              sessionAgentId(current);
                            return (
                              <If
                                when={agentId()}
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
                        <If
                          when={
                            subagentStatus() === "running" ||
                            subagentStatus() === "failed"
                          }
                        >
                          <LinearStatusIcon
                            kind={
                              subagentStatus() === "failed"
                                ? "failed"
                                : "running"
                            }
                            color={
                              subagentStatus() === "failed" ? c().red : c().blue
                            }
                            size={icon.sm}
                          />
                        </If>
                        <If
                          when={
                            browserLive()?.control === "agent" ||
                            browserLive()?.loading === true
                          }
                        >
                          <StatusDot running color={c().blue} />
                        </If>
                        <If
                          when={
                            browserLive()?.secretTaint === true &&
                            browserLive()?.loading !== true
                          }
                        >
                          <StatusDot color={c().warning} />
                        </If>
                      </View>
                      <View
                        testID={`center-tab-close-${tab().id}`}
                        role="button"
                        accessibilityLabel={uiText("centerCloseTab", {
                          name: label(),
                        })}
                        hitSlop={touchSlop(space[16])}
                        onPress={() => {
                          requestClose(tab());
                        }}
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
            onPress={() => {
              banner.set("");
            }}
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
            onClose={() => {
              closingFile.set(undefined);
            }}
            onConfirm={() => {
              const current = tab();
              props.controller.hooks.discardFileDraft.get(current.id)?.();
              closingFile.set(undefined);
              props.controller.remove(current.id);
            }}
          />
        )}
      </If>

      <If when={closingArtifact()}>
        {(tab) => (
          <ConfirmDialog
            phone={props.phone}
            title={uiText("artifactCloseUnsavedTitle")}
            description={uiText("artifactCloseUnsavedBody", {
              title: artifactDisplayName(tab()),
            })}
            confirmLabel={uiText("artifactDiscardAndClose")}
            tone="danger"
            onClose={() => {
              closingArtifact.set(undefined);
            }}
            onConfirm={() => {
              const current = tab();
              props.controller.hooks.discardArtifactDraft.get(current.id)?.();
              closingArtifact.set(undefined);
              props.controller.remove(current.id);
            }}
          />
        )}
      </If>
    </View>
  );
}
