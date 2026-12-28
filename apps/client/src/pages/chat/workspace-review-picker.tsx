import {
  reviewSourceLabel,
  type WorkspaceStatusView,
  type WorkspaceTarget,
} from "@yuki/client-contracts";
import { computed, type JSX, Scroll, signal, View } from "nsh";
import { uiText } from "../../i18n";
import { isCodeReviewEnabled } from "../../plugins";
import { useHost } from "../../services/host";
import {
  border,
  Button,
  CheckControl,
  colors,
  control,
  icon,
  Label,
  Modal,
  radius,
  row,
  space,
  weight,
} from "../../ui";
import { changesTabId } from "./center-tabs-state";
import type { ComposerWorkspace } from "./workspace-links";
import { canReviewPullRequests } from "./workspace-pr-review";

interface EntryProps {
  target: WorkspaceTarget;
  center: ComposerWorkspace["center"];
  status?: WorkspaceStatusView | undefined;
  links: string[] | undefined;
  phone: boolean;
  narrow: boolean;
}

/** Keep a one-click review for a workspace without linked PRs. */
export function ReviewEntry(props: EntryProps): JSX.Element {
  const host = useHost();
  const choosing = signal(false);
  const urls = computed(() =>
    canReviewPullRequests(host) ? (props.links ?? []) : [],
  );
  const local = computed(() => {
    const { center, status } = props;
    if (
      !center ||
      !status ||
      !host.can("taskWorkspace.status") ||
      !(host.can("taskWorkspace.diff") || host.can("taskWorkspace.diffBatch"))
    ) {
      return null;
    }
    const working = status.changes.length > 0;
    const committed = working ? undefined : status.comparison?.committed;
    if (!working && (committed?.changes.length ?? 0) === 0) {
      return null;
    }
    const id = changesTabId(props.target, Boolean(committed));
    const resume = center
      .tabs()
      .some(
        (tab) =>
          tab.kind === "changes" &&
          tab.id === id &&
          tab.committed === committed?.snapshot &&
          tab.review !== undefined,
      );
    return {
      resume,
      open: (): void => {
        choosing.set(false);
        center.openChanges({
          target: props.target,
          rootPath: status.path,
          guided: true,
          ...(committed
            ? {
                committed: committed.snapshot,
                baseline: status.comparison?.target ?? undefined,
              }
            : {}),
        });
      },
    };
  });
  const label = computed(() =>
    uiText(
      urls().length === 0 && local()?.resume === true
        ? "workspaceReviewContinue"
        : "workspaceReviewChanges",
    ),
  );
  return (
    <If
      when={
        props.center &&
        props.target.taskId !== undefined &&
        host.status() === "open" &&
        isCodeReviewEnabled(host) &&
        (local() !== null || urls().length > 0)
      }
    >
      <Button
        testID="composer-git-review"
        icon={props.narrow ? undefined : "book"}
        label={props.narrow ? uiText("workspaceReviewShort") : label()}
        accessibilityLabel={label()}
        tooltip={label()}
        size={control.md}
        labelWeight={weight.medium}
        tone="plain"
        onPress={() => {
          if (urls().length > 0) {
            choosing.set(true);
          } else {
            local()?.open();
          }
        }}
      />
      <If when={choosing() && urls().length > 0}>
        <ReviewPicker
          phone={props.phone}
          urls={urls()}
          local={local()?.open}
          onClose={() => {
            choosing.set(false);
          }}
          onStart={(pullRequests) => {
            choosing.set(false);
            props.center?.openChanges({
              target: props.target,
              guided: true,
              pullRequests,
            });
          }}
        />
      </If>
    </If>
  );
}

function ReviewPicker(props: {
  phone: boolean;
  urls: string[];
  local: (() => void) | undefined;
  onClose: () => void;
  onStart: (urls: string[]) => void;
}): JSX.Element {
  const c = colors();
  const checked = signal(new Set<string>());
  // Resolve in task order and discard links removed while the dialog was open.
  const selected = computed(() =>
    props.urls.filter((url) => checked().has(url)),
  );
  const all = computed(() => selected().length === props.urls.length);
  return (
    <Modal
      phone={props.phone}
      overPhoneNavigation
      title={uiText("workspaceReviewChanges")}
      onClose={props.onClose}
    >
      <View
        style={{
          padding: space[16],
          gap: space[12],
          flexShrink: 1,
          minHeight: 0,
        }}
      >
        <If when={props.local}>
          {(open) => (
            <Button
              testID="review-local"
              icon="gitDiff"
              label={uiText("reviewLocal")}
              tone="plain"
              size={props.phone ? control.touch : control.lg}
              onPress={open()}
            />
          )}
        </If>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Label variant="small" weight={weight.strong}>
            {uiText("workspacePrLinks")}
          </Label>
          <Button
            testID="review-pr-all"
            label={uiText(all() ? "reviewPrClear" : "reviewPrAll")}
            tone="ghost"
            size={control.md}
            onPress={() => {
              checked.set(new Set(all() ? [] : props.urls));
            }}
          />
        </View>
        <Scroll style={{ flexShrink: 1, minHeight: 0 }}>
          <Each of={props.urls} key={(url) => url}>
            {(url) => (
              <CheckControl
                label={reviewSourceLabel(url())}
                size={icon.md}
                checked={checked().has(url())}
                style={{
                  ...row,
                  gap: space[8],
                  paddingHorizontal: space[8],
                  minHeight: props.phone ? control.touch : control.lg,
                  borderRadius: radius.md,
                  backgroundColor: checked().has(url())
                    ? c().selectedSoft
                    : c().canvas,
                }}
                hoverStyle={{ backgroundColor: c().selected }}
                onChange={(on) => {
                  const next = new Set(checked());
                  if (on) {
                    next.add(url());
                  } else {
                    next.delete(url());
                  }
                  checked.set(next);
                }}
              >
                <Label variant="small" mono style={{ flex: 1 }}>
                  {reviewSourceLabel(url())}
                </Label>
              </CheckControl>
            )}
          </Each>
        </Scroll>
        <View
          style={{
            gap: space[12],
            paddingTop: space[12],
            borderTopWidth: border.hair,
            borderColor: c().border,
          }}
        >
          <Label variant="caption" tone="mutedInk">
            {uiText("reviewPrHint")}
          </Label>
          <Button
            testID="review-pr-start"
            tone="primary"
            label={uiText("reviewPrStart", { count: selected().length })}
            size={props.phone ? control.touch : control.lg}
            disabled={selected().length === 0}
            onPress={() => {
              if (selected().length > 0) {
                props.onStart(selected());
              }
            }}
          />
        </View>
      </View>
    </Modal>
  );
}
