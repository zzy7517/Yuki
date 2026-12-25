import { type JSX, computed, effect, signal, View } from "nsh";
import { Button, colors, Label, row } from "../../components";
import {
  border,
  control,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, useHost } from "../../services/host";
import { rowFocus } from "../../services/inbox-trail";
import { NeedActions } from "./needs-you-item";
import { needsYou, type Need } from "./needs-you-model";

interface Needs {
  actions: Need[];
  reports: Need[];
}

interface Navigation {
  items: Needs;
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
    return enabled() ? needsYou(host, Date.now()) : [];
  });
  // A sleeping device may miss the host's expiry frame. Never replay a response on reconnect.
  effect(() => {
    const deadlines = entries()
      .filter((e) => e.kind === "permission")
      .map((e) => e.at);
    if (deadlines.length === 0) {
      return;
    }
    const timer = setTimeout(
      () => tick.update((n) => n + 1),
      Math.max(1, Math.min(...deadlines) - Date.now()),
    );
    return (): void => clearTimeout(timer);
  });
  return computed(() => ({
    actions: entries().filter((e) => e.kind !== "report"),
    reports: entries().filter((e) => e.kind === "report"),
  }));
}

export function NeedsYou(props: Navigation): JSX.Element {
  const c = colors();
  function open(item: Need): void {
    if (item.kind === "permission") {
      return props.onChannels?.();
    }
    if (item.conversationId && item.messageId) {
      rowFocus.set({
        conversationId: item.conversationId,
        messageId: item.messageId,
      });
    }
    if (item.conversationId && (!item.taskId || item.kind === "report")) {
      props.onConversation?.(item.conversationId);
    } else if (item.taskId) {
      props.onTask(item.taskId);
    }
  }
  return (
    <View testID="needs-you" style={{ padding: space[12], gap: space[12] }}>
      <If when={props.items.actions.length}>
        <Group entries={props.items.actions} />
      </If>
      <If when={props.items.reports.length}>
        <Label variant="caption" tone="muted">
          {uiText("needsReports", { count: props.items.reports.length })}
        </Label>
        <Group entries={props.items.reports} />
      </If>
    </View>
  );

  function Group(group: { entries: Need[] }): JSX.Element {
    return (
      <View
        style={{
          borderRadius: radius.md,
          borderWidth: border.hair,
          borderColor: c().strong,
          backgroundColor: c().canvas,
          overflow: "hidden",
        }}
      >
        <Each of={group.entries} key={(entry) => entry.id}>
          {(entry, index) => (
            <View
              style={{
                paddingHorizontal: space[12],
                paddingVertical: space[8],
                gap: space[8],
                borderTopWidth: index() ? border.hair : 0,
                borderColor: c().border,
              }}
            >
              <View style={{ ...row, gap: space[8] }}>
                <Label
                  variant="caption"
                  weight={weight.medium}
                  tone={entry().kind === "report" ? "muted" : "warningInk"}
                >
                  {uiText(labels[entry().kind])}
                </Label>
                <Label
                  variant="caption"
                  lines={1}
                  tone="muted"
                  style={{ flex: 1, minWidth: 0 }}
                >
                  {entry().origin}
                </Label>
                <Button
                  tone="ghost"
                  labelTone="muted"
                  size={control.sm}
                  labelVariant="caption"
                  label={uiText("needsSource")}
                  accessibilityLabel={entry().origin}
                  onPress={() => open(entry())}
                />
              </View>
              <NeedActions item={entry()} />
            </View>
          )}
        </Each>
      </View>
    );
  }
}

const labels = {
  permission: "needsPermission",
  decision: "needsDecision",
  draft: "needsDraft",
  review: "needsReview",
  report: "needsReport",
} as const;
