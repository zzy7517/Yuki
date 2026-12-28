import { isRecord, parseJson } from "@yuki/json";
import type { MessageView } from "@yuki/client-contracts";

import { signal, View, type JSX } from "nsh";

import { uiText } from "../../i18n";
import {
  Disclosure,
  Selectable,
  type light,
  colors,
  Fonts,
  Label,
  monoFontFamily,
  row,
  StatusDot,
  space,
  weight,
} from "../../ui";
import { useHost } from "../../services/host";

interface CaptainReviewItem {
  id: string;
  kind: string;
  body: string;
  data: Record<string, unknown>;
  detail: string;
}

type Tone = "attention" | "danger" | "neutral";

interface ObservationKind {
  label: Parameters<typeof uiText>[0];
  tone: Tone;
}
const kinds: Partial<Record<string, ObservationKind>> = {
  assignment_settled: { label: "reviewSettled", tone: "neutral" },
  assignment_blocked: { label: "reviewBlocked", tone: "attention" },
  assignment_stalled: { label: "reviewStalled", tone: "attention" },
  assignment_inbox: { label: "reviewInbox", tone: "attention" },
  inbox_decision: { label: "reviewDecision", tone: "attention" },
  inbox_pending: { label: "reviewInboxPending", tone: "attention" },
  task_run_offline: { label: "reviewOffline", tone: "danger" },
  task_run_stuck: { label: "reviewStuck", tone: "danger" },
  task_stalled: { label: "reviewTaskStalled", tone: "attention" },
  task_blocked: { label: "reviewTaskBlocked", tone: "attention" },
  task_failure: { label: "reviewFailure", tone: "danger" },
  task_failure_non_retryable: { label: "reviewFailureFinal", tone: "danger" },
  review_failed: { label: "reviewFailed", tone: "danger" },
  inbox_relay_waiting: { label: "reviewWaiting", tone: "attention" },
};

const marks: Record<Tone, keyof typeof light> = {
  danger: "red",
  attention: "warning",
  neutral: "faint",
};

/** The observations of a Captain review row: structured, or parsed from older text. */
export function reviewItemsOf(message: MessageView): CaptainReviewItem[] {
  if (message.author !== "system") {
    return [];
  }
  const structured = message.data.captainReview;
  if (
    structured &&
    typeof structured === "object" &&
    "reviews" in structured &&
    Array.isArray(structured.reviews)
  ) {
    return structured.reviews.flatMap((value: unknown) => {
      if (!value || typeof value !== "object") return [];
      const source = value as Record<string, unknown>;
      if (typeof source.body !== "string") return [];
      const data =
        source.data && typeof source.data === "object"
          ? (source.data as Record<string, unknown>)
          : {};
      return [
        {
          id: typeof source.id === "string" ? source.id : source.body,
          kind: typeof source.kind === "string" ? source.kind : "",
          body: source.body,
          data,
          detail:
            typeof source.detail === "string"
              ? source.detail
              : JSON.stringify(data, null, 2),
        },
      ];
    });
  }
  const open = message.text.indexOf("<captain-review>");
  const close = message.text.lastIndexOf("</captain-review>");
  if (open === -1 || close <= open) {
    return [];
  }
  const source = message.text.slice(open + "<captain-review>".length, close);
  const headers = [...source.matchAll(/^(\d+)\. \[([^\]]+)\]\s?/gmu)];
  return headers.map((header, index) => {
    const start = (header.index ?? 0) + header[0].length;
    const end = headers[index + 1]?.index ?? source.length;
    const content = source.slice(start, end).trim();
    const detailAt = content.indexOf("\n{");
    const detail = detailAt < 0 ? "" : content.slice(detailAt + 1).trim();
    let data: Record<string, unknown> = {};
    try {
      const parsed = detail !== "" ? parseJson(detail) : {};
      if (isRecord(parsed)) {
        data = parsed;
      }
    } catch {
      // A truncated detail still leaves the readable body.
    }
    return {
      id: `${header[1]}:${header[2]}`,
      kind: header[2]!,
      body: detailAt < 0 ? content : content.slice(0, detailAt).trim(),
      data,
      detail,
    };
  });
}

export function CaptainReview(props: {
  items: CaptainReviewItem[];
  time: string;
  onPending?: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View style={{ borderWidth: 1, borderColor: c().border }}>
      <View
        style={{
          ...row,
          gap: space[8],
          paddingVertical: space[4],
          paddingHorizontal: space[12],
        }}
      >
        <Label
          variant="small"
          weight={weight.regular}
          style={{ flexShrink: 0 }}
        >
          {uiText("captainReviewTitle")}
        </Label>
        <Label variant="caption" tone="faint" lines={1} style={{ flex: 1 }}>
          {uiText("captainObservations", { count: props.items.length })}
        </Label>
        <Label variant="caption" tone="faint">
          {props.time}
        </Label>
      </View>
      <Each of={props.items} key={(item) => item.id}>
        {(item) => <Observation item={item()} onPending={props.onPending} />}
      </Each>
    </View>
  );
}

function Observation(props: {
  item: CaptainReviewItem;
  onPending?: () => void;
}): JSX.Element {
  const c = colors();
  const fonts = Fonts();
  const host = useHost();
  const raw = signal(false);
  const kind = (): ObservationKind | undefined => kinds[props.item.kind];
  const tone = (): Tone => kind()?.tone ?? "neutral";
  const ordinary = (): boolean => tone() === "neutral";
  const context = (): { label: string; open?: () => void }[] => {
    const data = props.item.data;
    const values: { label: string; open?: () => void }[] = [];
    if (typeof data.agentId === "string") {
      const name = host.agent(data.agentId)?.name;
      if (name !== undefined && name !== "") {
        values.push({ label: name });
      }
    }
    if (typeof data.taskNumber === "number") {
      values.push({
        label: uiText("reviewTaskNumber", { number: data.taskNumber }),
      });
    }
    if (typeof data.interactionId === "string" && props.onPending) {
      values.push({
        label: uiText("leaderTasksGroupAttention"),
        open: props.onPending,
      });
    }
    return values;
  };
  return (
    <View
      style={{
        gap: space[4],
        paddingVertical: space[8],
        paddingHorizontal: space[12],
        borderTopWidth: 1,
        borderColor: c().border,
      }}
    >
      <View style={{ ...row, gap: space[8] }}>
        <View style={{ ...row, flex: 1, gap: space[4] }}>
          <StatusDot color={c()[marks[tone()]]} />
          <Label variant="caption" tone={ordinary() ? "muted" : "ink"}>
            {uiText(kind()?.label ?? "reviewOther")}
          </Label>
        </View>
        <Label variant="caption" tone="faint">
          {props.item.kind}
        </Label>
      </View>
      <Selectable>
        <Label tone={ordinary() ? "muted" : "ink"}>{props.item.body}</Label>
      </Selectable>
      <If when={context().length}>
        <View style={{ ...row, gap: space[4], paddingTop: space[2] }}>
          <Each of={context()}>
            {(value) => (
              <View
                role={value().open ? "button" : undefined}
                accessibilityLabel={value().open ? value().label : undefined}
                onPress={value().open}
                style={{
                  cursor: value().open ? "pointer" : undefined,
                  paddingHorizontal: space[4],
                  borderWidth: 1,
                  borderColor: c().border,
                }}
              >
                <Label variant="caption" tone="muted">
                  {value().label}
                </Label>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={props.item.detail}>
        <Disclosure.Root open={raw} onOpenChange={raw.set}>
          <Disclosure.Trigger
            label={uiText("reviewRawDetails")}
            style={{ alignSelf: "flex-start", paddingTop: space[2] }}
          >
            <Label variant="caption" tone="faint">
              {uiText("reviewRawDetails")}
            </Label>
          </Disclosure.Trigger>
          <Disclosure.Content>
            <Selectable>
              <Label
                variant="small"
                tone="muted"
                style={{
                  padding: space[8],
                  backgroundColor: c().surface,
                  fontFamily: monoFontFamily(fonts()),
                }}
              >
                {props.item.detail}
              </Label>
            </Selectable>
          </Disclosure.Content>
        </Disclosure.Root>
      </If>
    </View>
  );
}
