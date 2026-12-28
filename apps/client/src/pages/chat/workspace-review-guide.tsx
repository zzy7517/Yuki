import type {
  CodeReviewReport,
  WorkspaceChangeView,
  WorkspaceDiffView,
  WorkspaceStatusView,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import { type JSX, type Signal, View } from "nsh";
import { uiText } from "../../i18n";
import {
  CODE_REVIEW_ACTION_ID,
  type ClientHost,
  dismissReviewFinding,
  invokePluginAction,
  isCodeReviewEnabled,
  isCodeReviewReport,
  isReviewFindingSelected,
  matchesReviewSnapshot,
  ReviewFindingCard,
  toggleReviewFindingSelected,
} from "../../plugins";
import { useHost } from "../../services/host";
import { hostIdentity } from "../../services/host-storage-key";
import {
  border,
  Button,
  colors,
  control,
  Label,
  row,
  Segmented,
  space,
  weight,
} from "../../ui";
import { reviewContext } from "./workspace-review-context";
import type { ReviewRow } from "./workspace-change-rows";

interface ReviewSource {
  status: WorkspaceStatusView;
  diffs: Map<string, WorkspaceDiffView>;
}

interface ReadyReview {
  phase: "ready";
  source?: ReviewSource;
  report: CodeReviewReport;
  guided: boolean;
  read: ReadonlySet<string>;
}

export type ChangesReview =
  | { phase: "pending" | "failed" | "stale" }
  | { phase: "running"; source?: ReviewSource }
  | ReadyReview;

/** Git owns membership. A missing or partial guide never hides files. */
export function orderedReviewChanges(
  items: WorkspaceChangeView[],
  guide: ReadonlyMap<string, string>,
): WorkspaceChangeView[] {
  if (guide.size === 0) {
    return items;
  }
  const byPath = new Map(items.map((item) => [item.path, item]));
  const ordered: WorkspaceChangeView[] = [];
  for (const path of guide.keys()) {
    const item = byPath.get(path);
    if (item) {
      ordered.push(item);
    }
  }
  return [...ordered, ...items.filter((item) => !guide.has(item.path))];
}

function changeRead(
  session: Signal<ChangesReview>,
  items: WorkspaceChangeView[],
  item: WorkspaceChangeView,
  jump: (item: WorkspaceChangeView) => void,
): void {
  const state = session();
  if (state.phase !== "ready") {
    return;
  }
  const read = new Set(state.read);
  if (read.delete(item.path)) {
    session.set({ ...state, read });
    return;
  }
  read.add(item.path);
  session.set({ ...state, read });
  const at = items.indexOf(item);
  const next =
    items.slice(at + 1).find((other) => !read.has(other.path)) ??
    items.find((other) => !read.has(other.path));
  if (next) {
    jump(next);
  }
}

function matchesReview(
  report: CodeReviewReport,
  target: WorkspaceTarget,
  committed?: string,
): boolean {
  if (
    report.taskId !== target.taskId ||
    (target.directoryId !== undefined &&
      report.directoryId !== target.directoryId)
  ) {
    return false;
  }
  return matchesReviewSnapshot(report, committed ?? null);
}

/** A new review requires an explicit command. Refreshes and tab changes only check freshness. */
export async function startChangesReview(
  host: ClientHost,
  review: Signal<ChangesReview>,
  target: WorkspaceTarget,
  status: WorkspaceStatusView,
  committed: string | undefined,
  stillOpen: () => boolean,
): Promise<void> {
  if (
    review().phase !== "pending" ||
    target.taskId === undefined ||
    !isCodeReviewEnabled(host)
  ) {
    return;
  }
  const address = hostIdentity(host.address());
  const source: ReviewSource = { status, diffs: new Map() };
  const running = { phase: "running", source } as const;
  review.set(running);
  const ownsRequest = (): boolean => review() === running && stillOpen();
  const available = (): boolean =>
    address === hostIdentity(host.address()) && isCodeReviewEnabled(host);
  const result = await invokePluginAction(
    host,
    CODE_REVIEW_ACTION_ID,
    reviewContext(target.taskId, target.directoryId, committed),
    {
      accept: (reply) =>
        ownsRequest() &&
        available() &&
        reply.ok &&
        reply.kind === "diff_annotations" &&
        isCodeReviewReport(reply.data) &&
        matchesReview(reply.data, target, committed),
    },
  );
  if (ownsRequest()) {
    review.set(
      available() && isCodeReviewReport(result?.data)
        ? {
            phase: "ready",
            source,
            report: result.data,
            guided: true,
            read: new Set(),
          }
        : { phase: "failed" },
    );
  }
}

export function ReviewGuideRow(props: {
  line: ReviewRow;
  readOnly?: boolean;
  session: Signal<ChangesReview> | undefined;
  report: CodeReviewReport | undefined;
  canSend: boolean;
  items: WorkspaceChangeView[];
  jump: (item: WorkspaceChangeView) => void;
}): JSX.Element {
  const host = useHost();
  const isRead = (item: WorkspaceChangeView): boolean => {
    const state = props.session?.();
    return state?.phase === "ready" && state.read.has(item.path);
  };
  const buttonLabel = (item: WorkspaceChangeView): string => {
    if (isRead(item)) {
      return uiText("workspaceReviewUndo");
    }
    const more = props.items.some((other) => other !== item && !isRead(other));
    return uiText(more ? "workspaceReviewNext" : "workspaceReviewMark");
  };
  return (
    <>
      <If when={props.line.kind === "review-finding" ? props.line : undefined}>
        {(line) => (
          <ReviewFindingCard
            finding={line().finding}
            fileLevel={line().fileLevel}
            selected={isReviewFindingSelected(host, line().finding.id)}
            onToggle={
              props.canSend && !line().fileLevel
                ? (): void => {
                    toggleReviewFindingSelected(host, line().finding.id);
                  }
                : undefined
            }
            onDismiss={
              props.readOnly !== true && host.can("codeReview.setFindingStatus")
                ? (): void => {
                    if (props.report) {
                      void dismissReviewFinding(
                        host,
                        props.report,
                        line().finding.id,
                      );
                    }
                  }
                : undefined
            }
          />
        )}
      </If>
      <If when={props.line.kind === "review-step" ? props.line : undefined}>
        {(step) => (
          <View style={{ ...row, padding: space[12], gap: space[8] }}>
            <Label variant="caption" mono tone="muted">
              {`${step().index + 1}/${props.items.length}`}
            </Label>
            <Label variant="small" weight={weight.medium} style={{ flex: 1 }}>
              {step().note}
            </Label>
          </View>
        )}
      </If>
      <If
        when={props.line.kind === "review-read" ? props.line.item : undefined}
      >
        {(item) => (
          <View
            style={{ ...row, justifyContent: "flex-end", padding: space[8] }}
          >
            <Button
              testID={`review-read-${item().path}`}
              label={buttonLabel(item())}
              icon={isRead(item()) ? "check" : "book"}
              size={control.md}
              tone={isRead(item()) ? "ghost" : "plain"}
              onPress={() => {
                if (props.session) {
                  changeRead(props.session, props.items, item(), props.jump);
                }
              }}
            />
          </View>
        )}
      </If>
    </>
  );
}

export function ReviewGuide(props: {
  review: Signal<ChangesReview>;
  total: number;
  otherScope: { label: string; open: () => void } | null;
  retry: () => void;
}): JSX.Element {
  const c = colors();
  const ready = (): ReadyReview | undefined => {
    const state = props.review();
    return state.phase === "ready" ? state : undefined;
  };
  const failed = (): boolean =>
    props.review().phase === "failed" || props.review().phase === "stale";
  const statusText = (): string => {
    if (props.review().phase === "stale") {
      return uiText("workspaceReviewChanged");
    }
    return uiText(
      failed() ? "workspaceReviewFailed" : "workspaceReviewRunning",
    );
  };
  return (
    <View
      testID="workspace-review-guide"
      style={{
        gap: space[4],
        paddingHorizontal: space[12],
        paddingVertical: space[8],
        borderBottomWidth: border.hair,
        borderColor: c().border,
      }}
    >
      <If
        when={ready()}
        else={
          <View style={{ ...row, gap: space[8] }}>
            <Label variant="small" tone="mutedInk" style={{ flex: 1 }}>
              {statusText()}
            </Label>
            <If when={failed()}>
              <Button
                label={uiText("retry")}
                size={control.sm}
                tone="plain"
                onPress={props.retry}
              />
            </If>
          </View>
        }
      >
        {(state) => (
          <>
            <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
              <Segmented
                options={[
                  { value: "guide", label: uiText("workspaceReviewGuide") },
                  { value: "files", label: uiText("workspaceFilesTab") },
                ]}
                value={state().guided ? "guide" : "files"}
                height={control.md}
                labelVariant="caption"
                subtle
                boldActive
                onChange={(value) => {
                  props.review.set({ ...state(), guided: value === "guide" });
                }}
              />
              <Label variant="caption" tone="mutedInk">
                {uiText("workspaceReviewRead", {
                  read: state().read.size,
                  total: props.total,
                })}
              </Label>
              <If when={state().report.complete === false}>
                <Label variant="caption" tone="warning">
                  {uiText("workspaceReviewPartial")}
                </Label>
              </If>
              <Label
                variant="caption"
                tone="muted"
                lines={1}
                style={{ flexShrink: 1 }}
              >
                {state().report.reviewerLabel}
              </Label>
              <If when={props.otherScope}>
                {(other) => (
                  <Button
                    label={other().label}
                    size={control.sm}
                    tone="plain"
                    onPress={() => {
                      other().open();
                    }}
                  />
                )}
              </If>
            </View>
            <If when={state().guided}>
              <Label variant="small" lines={3} weight={weight.medium}>
                {state().report.summary}
              </Label>
            </If>
          </>
        )}
      </If>
    </View>
  );
}
