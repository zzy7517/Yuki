import { type JSX, cleanup, computed, effect, signal, View } from "nsh";
import {
  colors,
  Icon,
  Label,
  type Layout,
  row,
  Screen,
} from "../../components";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { showToast } from "../../components/toast";
import { border, icon, radius, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { rowFocus } from "../../services/inbox-trail";
import { Disclosure } from "../../ui";
import { createPressable } from "../../ui/behaviors";
import { NeedsYouDrawer } from "./needs-you-drawer";
import {
  NeedHeroCard,
  type NeedMessageKey,
  NeedReportRow,
} from "./needs-you-item";
import { needsYou, type Need, type Needs } from "./needs-you-model";
import {
  describeNeed,
  formatNeedTime,
  needKindIcon,
  needKindLabel,
  resolveNeedSelection,
} from "./needs-you-preview";

interface Navigation {
  items: Needs;
  layout?: Layout;
  onTask: (id: string) => void;
  onConversation?: ((id: string) => void) | undefined;
  onChannels?: (() => void) | undefined;
}

/** A single live projection feeds both the tab count and the panel, even while another tab is selected. */
export function useNeedsYou(enabled: () => boolean): () => Needs {
  const host = useHost();
  follow(() =>
    enabled() && host.can("channels.rejectPair") ? "channels" : undefined,
  );
  const tick = signal(0);
  const entries = computed(() => {
    tick();
    return enabled()
      ? needsYou(host, Date.now())
      : { actions: [], reports: [], expiresAt: Infinity };
  });
  // A sleeping device may miss the host's expiry frame. Never replay a response on reconnect.
  effect(() => {
    const { expiresAt } = entries();
    if (!Number.isFinite(expiresAt)) {
      return;
    }
    const timer = setTimeout(
      () => tick.update((n) => n + 1),
      Math.max(1, expiresAt - Date.now()),
    );
    return (): void => clearTimeout(timer);
  });
  return entries;
}

export function NeedsYou(props: Navigation): JSX.Element {
  const c = colors();
  const screen = Screen();
  const phone = (): boolean => (props.layout ?? screen()) === "phone";

  const now = signal(Date.now());
  const clockTick = setInterval(() => now.set(Date.now()), 30_000);
  cleanup(() => clearInterval(clockTick));

  const selectedActionId = signal<string | undefined>(undefined);
  const lastActionIndex = signal(0);

  const drawerScope = signal<"actions" | "reports" | undefined>(undefined);
  const drawerId = signal<string | undefined>(undefined);
  const drawerFallbackIndex = signal(0);

  const feedbackById = signal<Record<string, string>>({});
  const returningById = signal<Record<string, boolean>>({});
  const reportsOpen = signal(props.items.actions.length === 0);

  const activeAction = computed(() =>
    resolveNeedSelection(
      props.items.actions.map((entry) => entry.id),
      selectedActionId(),
      lastActionIndex(),
    ),
  );
  const heroItem = computed<Need | undefined>(() => {
    const idx = activeAction().index;
    return idx >= 0 ? props.items.actions[idx] : undefined;
  });

  const drawerList = computed<Need[]>(() =>
    drawerScope() === "reports" ? props.items.reports : props.items.actions,
  );
  const drawerSelection = computed(() =>
    resolveNeedSelection(
      drawerList().map((entry) => entry.id),
      drawerId(),
      drawerFallbackIndex(),
    ),
  );
  const drawerItem = computed<Need | undefined>(() => {
    if (!drawerScope()) return undefined;
    const idx = drawerSelection().index;
    return idx >= 0 ? drawerList()[idx] : undefined;
  });

  // Retain list slot index and keep explicit selection locked onto the clamped item across live updates.
  effect(() => {
    const current = activeAction();
    if (current.index < 0 || !current.id) {
      if (selectedActionId() !== undefined) selectedActionId.set(undefined);
      if (lastActionIndex() !== 0) lastActionIndex.set(0);
      return;
    }
    if (current.index !== lastActionIndex()) {
      lastActionIndex.set(current.index);
    }
    if (selectedActionId() !== undefined && current.id !== selectedActionId()) {
      selectedActionId.set(current.id);
    }
  });

  // Auto-expand FYI reports whenever no blocking actions remain.
  effect(() => {
    if (props.items.actions.length === 0 && props.items.reports.length > 0) {
      reportsOpen.set(true);
    }
  });

  // Keep drawer synced with live list updates; close automatically when the last item resolves.
  effect(() => {
    const scope = drawerScope();
    if (!scope) return;
    const current = drawerSelection();
    if (current.index < 0 || !current.id) {
      drawerScope.set(undefined);
      drawerId.set(undefined);
      return;
    }
    if (current.index !== drawerFallbackIndex()) {
      drawerFallbackIndex.set(current.index);
    }
    if (current.id !== drawerId()) {
      drawerId.set(current.id);
    }
    if (scope === "actions" && current.id !== selectedActionId()) {
      selectedActionId.set(current.id);
      lastActionIndex.set(current.index);
    }
  });

  function canOpenSource(item: Need): boolean {
    if (item.kind === "permission") return Boolean(props.onChannels);
    if (
      item.conversationId &&
      props.onConversation &&
      (!item.taskId || item.kind === "report")
    ) {
      return true;
    }
    return Boolean(item.taskId);
  }

  function openSource(item: Need): void {
    if (item.kind === "permission") {
      return props.onChannels?.();
    }
    if (item.conversationId && item.messageId) {
      rowFocus.set({
        conversationId: item.conversationId,
        messageId: item.messageId,
      });
    }
    if (
      item.conversationId &&
      props.onConversation &&
      (!item.taskId || item.kind === "report")
    ) {
      props.onConversation(item.conversationId);
    } else if (item.taskId) {
      props.onTask(item.taskId);
    }
  }

  function openDrawer(
    scope: "actions" | "reports",
    item: Need,
    index: number,
  ): void {
    if (scope === "actions") {
      selectedActionId.set(item.id);
      lastActionIndex.set(index);
    }
    drawerScope.set(scope);
    drawerId.set(item.id);
    drawerFallbackIndex.set(index);
  }

  function closeDrawer(): void {
    const id = drawerId();
    if (id && returningById()[id] && !(feedbackById()[id] ?? "").trim()) {
      returningById.update((prev) => {
        const next = { ...prev };
        delete next[id];
        return next;
      });
    }
    drawerScope.set(undefined);
    drawerId.set(undefined);
  }

  function stepDrawer(delta: -1 | 1): void {
    const list = drawerList();
    const nextIdx = drawerSelection().index + delta;
    const next = list[nextIdx];
    if (!next) return;
    drawerId.set(next.id);
    drawerFallbackIndex.set(nextIdx);
    if (drawerScope() === "actions") {
      selectedActionId.set(next.id);
      lastActionIndex.set(nextIdx);
    }
  }

  function handleResolved(item: Need, toastKey: NeedMessageKey): void {
    feedbackById.update((prev) => {
      if (!(item.id in prev)) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    returningById.update((prev) => {
      if (!(item.id in prev)) return prev;
      const next = { ...prev };
      delete next[item.id];
      return next;
    });
    if (drawerScope()) {
      showToast({ title: uiText(toastKey) });
    }
  }

  function queueTitleFor(item: Need): string {
    if (item.kind === "permission") {
      return `${uiText("needsPermission")} · ${item.origin}`;
    }
    return describeNeed(item).title;
  }

  return (
    <View testID="needs-you" style={{ padding: space[12], gap: space[12] }}>
      {/* Partition A: Spotlight Hero Card (single focused action item) */}
      <If when={heroItem()}>
        {(current) => (
          <Each of={[current()]} key={(entry) => entry.id}>
            {(entry) => (
              <NeedHeroCard
                item={entry()}
                index={activeAction().index}
                total={props.items.actions.length}
                now={now()}
                onOpenDrawer={() =>
                  openDrawer("actions", entry(), activeAction().index)
                }
                onResolved={handleResolved}
              />
            )}
          </Each>
        )}
      </If>

      {/* Partition B: 1-line compact queue (rendered only when more than 1 action waits) */}
      <If when={props.items.actions.length > 1}>
        <View testID="needs-queue" style={{ gap: space[4] }}>
          <View
            style={{
              ...row,
              justifyContent: "space-between",
              paddingHorizontal: space[4],
            }}
          >
            <Label variant="caption" tone="faint" weight={weight.medium}>
              {uiText("needsQueueTitle")}
            </Label>
            <Label
              variant="caption"
              tone="faint"
              style={{ fontVariant: ["tabular-nums"] }}
            >
              {props.items.actions.length}
            </Label>
          </View>
          <View
            testID="needs-queue-box"
            style={{
              backgroundColor: c().canvas,
              borderWidth: border.hair,
              borderColor: c().border,
              borderRadius: radius.md,
              overflow: "hidden",
            }}
          >
            <Each of={props.items.actions} key={(entry) => entry.id}>
              {(entry, index) => {
                const isSelected = () => activeAction().id === entry().id;
                const title = () => queueTitleFor(entry());
                const time = () => formatNeedTime(entry(), now());
                const a11yLabel = () =>
                  [uiText(needKindLabel[entry().kind]), title(), time().full]
                    .filter(Boolean)
                    .join(" · ");
                const press = createPressable({
                  label: a11yLabel,
                  selected: isSelected,
                  focusRingKind: "inset",
                  hoverBackground: () =>
                    isSelected() ? c().selected : c().selectedSoft,
                  onPress: () => {
                    if (isSelected()) {
                      openDrawer("actions", entry(), index());
                    } else {
                      selectedActionId.set(entry().id);
                      lastActionIndex.set(index());
                    }
                  },
                });
                return (
                  <View
                    testID={`needs-queue-row-${entry().id}`}
                    role="button"
                    accessibilityLabel={a11yLabel()}
                    accessibilityState={press.accessibilityState()}
                    onMouseEnter={press.onMouseEnter}
                    onMouseLeave={press.onMouseLeave}
                    onPress={press.press}
                    hoverStyle={canHover ? press.hoverStyle() : undefined}
                    focusVisibleStyle={press.focusVisibleStyle()}
                    style={{
                      ...row,
                      gap: space[8],
                      paddingHorizontal: space[8],
                      paddingVertical: space[8],
                      borderTopWidth: index() ? border.hair : 0,
                      borderColor: c().border,
                      backgroundColor: isSelected()
                        ? c().selected
                        : "transparent",
                      cursor: "pointer",
                      ...hoverFade(),
                    }}
                  >
                    <Icon
                      name={needKindIcon[entry().kind]}
                      size={icon.sm}
                      tone="warningInk"
                    />
                    <Label
                      variant="small"
                      weight={isSelected() ? weight.strong : weight.regular}
                      tone={isSelected() ? "ink" : "mutedInk"}
                      lines={1}
                      style={{ flex: 1, minWidth: 0 }}
                    >
                      {title()}
                    </Label>
                    <Label
                      variant="caption"
                      tone="faint"
                      lines={1}
                      style={{ flexShrink: 0, fontVariant: ["tabular-nums"] }}
                    >
                      {time().short}
                    </Label>
                  </View>
                );
              }}
            </Each>
          </View>
        </View>
      </If>

      {/* Partition C: Collapsible FYI reports (collapsed by default; auto-opens when actions === 0) */}
      <If when={props.items.reports.length > 0}>
        <View testID="needs-reports-fold" style={{ gap: space[4] }}>
          <Disclosure.Root open={reportsOpen} onOpenChange={reportsOpen.set}>
            <Disclosure.Trigger
              label={uiText("needsReports", {
                count: props.items.reports.length,
              })}
              style={{
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                borderRadius: radius.md,
                borderWidth: border.hair,
                borderColor: c().border,
                backgroundColor: c().surface,
              }}
            >
              <Label
                variant="caption"
                tone="faint"
                lines={1}
                style={{ flex: 1, minWidth: 0 }}
              >
                {uiText("needsReports", {
                  count: props.items.reports.length,
                })}
              </Label>
            </Disclosure.Trigger>
            <Disclosure.Content>
              <View
                testID="needs-reports-box"
                style={{
                  marginTop: space[4],
                  backgroundColor: c().canvas,
                  borderWidth: border.hair,
                  borderColor: c().border,
                  borderRadius: radius.md,
                  overflow: "hidden",
                }}
              >
                <Each of={props.items.reports} key={(entry) => entry.id}>
                  {(entry, index) => (
                    <NeedReportRow
                      item={entry()}
                      first={index() === 0}
                      now={now()}
                      phone={phone()}
                      onOpenDrawer={() =>
                        openDrawer("reports", entry(), index())
                      }
                      onResolved={handleResolved}
                    />
                  )}
                </Each>
              </View>
            </Disclosure.Content>
          </Disclosure.Root>
        </View>
      </If>

      {/* 640px slide-out reading & decision drawer (sheet on phone) */}
      <If when={drawerItem()}>
        {(current) => (
          <NeedsYouDrawer
            item={current}
            index={() => drawerSelection().index}
            total={() => drawerList().length}
            now={now}
            phone={phone}
            canOpenSource={canOpenSource}
            feedbackFor={(id) => feedbackById()[id] ?? ""}
            returningFor={(id) => Boolean(returningById()[id])}
            onFeedbackChange={(id, value) =>
              feedbackById.update((prev) => ({ ...prev, [id]: value }))
            }
            onReturningChange={(id, open) =>
              returningById.update((prev) => ({ ...prev, [id]: open }))
            }
            onPrev={() => stepDrawer(-1)}
            onNext={() => stepDrawer(1)}
            onOpenSource={openSource}
            onResolved={handleResolved}
            onClose={closeDrawer}
          />
        )}
      </If>
    </View>
  );
}
