import type {
  WorkspacePullRequestView,
  WorkspaceTarget,
} from "@yuki/client-contracts";
import { computed, effect, type JSX, type Signal, signal, View } from "nsh";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import {
  Button,
  colors,
  control,
  CopyButton,
  dialogWidth,
  Field,
  focusRing,
  hint,
  Icon,
  icon,
  Label,
  ListRow,
  radius,
  row,
  space,
} from "../../ui";
import { MenuFrame } from "../../ui/menu-frame";
import { PullRequestBadge } from "./workspace-git-badges";
import { openReview } from "./workspace-checks-header";
import { workspaceIdentity } from "./workspace-state";
import { codeOf, pullRequestState, workspaceProblem } from "./workspace-policy";

export interface ComposerPullRequestProps {
  target: WorkspaceTarget | undefined;
  links: string[] | undefined;
  current: WorkspacePullRequestView | null;
  phone: boolean;
  editor?: { open: Signal<boolean>; input: Signal<string> };
  checks?: (() => void) | undefined;
}

export function ComposerPullRequests(
  props: ComposerPullRequestProps,
): JSX.Element {
  const host = useHost();
  const c = colors();
  const open = props.editor?.open ?? signal(false);
  const extra = computed(() => {
    const current = props.current?.url.toLowerCase();
    return props.links?.filter((url) => url !== current) ?? [];
  });
  const editable = computed(
    () =>
      props.editor !== undefined &&
      props.target?.taskId !== undefined &&
      host.status() === "open",
  );
  const title = computed(() => uiText("workspacePrLinks"));
  const scope = computed(() =>
    open() ? [props.target ? workspaceIdentity(host, props.target) : ""] : [],
  );
  return (
    <>
      <PullRequestBadge
        pr={props.current}
        phone={props.phone}
        checks={props.checks}
      />
      <If
        when={
          host.can("tasks.linkPullRequest") &&
          (editable() || (props.links?.length ?? 0) > 0)
        }
      >
        <MenuFrame
          scroll
          align="end"
          open={open()}
          onOpenChange={(value) => {
            open.set(value);
            if (!value) {
              props.editor?.input.set("");
            }
          }}
          popupStyle={{ width: dialogWidth.md }}
          trigger={
            <View
              testID="composer-pr-links"
              role="button"
              accessibilityLabel={title()}
              accessibilityState={{ expanded: open() }}
              tooltip={hint(title(), c)}
              hoverStyle={{ backgroundColor: c().selected }}
              focusVisibleStyle={focusRing(c())}
              style={{
                ...row,
                height: props.phone ? control.touch : control.sm,
                paddingHorizontal: space[4],
                borderRadius: radius.md,
                gap: space[4],
                cursor: "pointer",
              }}
            >
              <If when={extra().length > 0}>
                <Label variant="caption">
                  {props.current
                    ? `+${String(extra().length)}`
                    : uiText("workspacePrCount", { count: extra().length })}
                </Label>
              </If>
              <Icon
                name={extra().length > 0 ? "down" : "link"}
                size={icon.sm}
                tone="muted"
              />
            </View>
          }
        >
          <Each of={scope()} key={(key) => key}>
            {() => <Rows {...props} writable={editable()} extra={extra()} />}
          </Each>
        </MenuFrame>
      </If>
    </>
  );
}

function Rows(
  props: ComposerPullRequestProps & { writable: boolean; extra: string[] },
): JSX.Element {
  const host = useHost();
  const input = props.editor?.input ?? signal("");
  const busy = signal(false);
  const failure = signal("");
  const size = (): number => (props.phone ? control.touch : control.md);
  const current = computed(() => props.current?.url.toLowerCase());
  const urls = computed(() => {
    const url = current();
    return url === undefined ? props.extra : [url, ...props.extra];
  });

  // Each open menu owns its lookups. Only the task subscription can add or remove rows.
  const running = new Set<string>();
  const details = signal(new Map<string, WorkspacePullRequestView | null>());
  const lookup = computed(() =>
    host.can("taskWorkspace.pullRequest") && host.status() === "open"
      ? props.target
      : undefined,
  );
  async function read(
    target: WorkspaceTarget,
    linkedUrl: string,
  ): Promise<void> {
    running.add(linkedUrl);
    const { pullRequest } = await host
      .call("taskWorkspace", "pullRequest", { ...target, linkedUrl })
      .catch(() => ({ pullRequest: null }));
    running.delete(linkedUrl);
    details.update((before) => new Map(before).set(linkedUrl, pullRequest));
  }
  effect(() => {
    const target = lookup();
    if (!target) {
      return;
    }
    const loaded = details();
    for (const url of props.extra) {
      if (running.size >= 2) {
        break;
      }
      if (!loaded.has(url) && !running.has(url)) {
        void read(target, url);
      }
    }
  });

  async function change(url: string, remove = false): Promise<void> {
    const taskId = props.target?.taskId;
    if (!props.writable || taskId === undefined || busy() || url === "") {
      return;
    }
    failure.set("");
    busy.set(true);
    try {
      await host.call("tasks", "linkPullRequest", { taskId, url, remove });
      if (!remove && url === input().trim()) {
        input.set("");
      }
    } catch (error) {
      const code = codeOf(error);
      if (code === "bad_args") {
        failure.set(uiText("workspacePrInvalid"));
      } else if (code === "limit_reached") {
        failure.set(uiText("workspacePrLimit"));
      } else {
        failure.set(workspaceProblem(error));
      }
    } finally {
      busy.set(false);
    }
  }
  const add = (): void => void change(input().trim());

  return (
    <>
      <If when={props.writable}>
        <View style={{ padding: space[12], gap: space[4] }}>
          <View style={{ ...row, gap: space[8] }}>
            <Field
              label={uiText("workspacePrUrl")}
              placeholder={uiText("workspacePrUrl")}
              value={input()}
              onChange={(value) => {
                input.set(value);
                failure.set("");
              }}
              onSubmit={add}
              style={{ flex: 1 }}
            />
            <Button
              label={uiText("workspacePrLink")}
              size={size()}
              busy={busy()}
              disabled={!input().trim()}
              onPress={add}
            />
          </View>
          <If when={failure()}>
            <Label variant="small" tone="red">
              {failure()}
            </Label>
          </If>
        </View>
      </If>
      <Each of={urls()} key={(url) => url}>
        {(url) => {
          const name = url()
            .replace(/^https?:\/\//u, "")
            .replace(/\/(?:pull|-\/merge_requests)\/(\d+)$/u, "#$1");
          const pr = computed(() =>
            url() === current() ? props.current : details().get(url()),
          );
          const meta = computed(() => {
            const review = pr();
            return review && pullRequestState(review.state);
          });
          const detail = computed(() => {
            const review = pr();
            if (review) {
              return [meta()?.stateText, review.title]
                .filter(Boolean)
                .join(" · ");
            }
            return uiText(
              review === undefined && lookup()
                ? "workspacePrLoading"
                : "workspacePrUnavailable",
            );
          });
          const linked = (): boolean => props.links?.includes(url()) === true;
          const action = (): string =>
            uiText(linked() ? "workspacePrUnlink" : "workspacePrLink");
          return (
            <ListRow
              title={name}
              detail={detail()}
              accessibilityLabel={`${uiText("workspacePrExternal")} · ${name}`}
              onPress={() => {
                openReview(url());
              }}
              leading={
                <Icon
                  name={meta()?.icon ?? "gitPullRequest"}
                  tone={meta()?.tone ?? "muted"}
                  size={icon.md}
                />
              }
              trailing={
                <>
                  <CopyButton
                    label={`${uiText("copyLink")} · ${name}`}
                    iconOnly
                    tone="ghost"
                    size={size()}
                    value={url()}
                    tooltip={uiText("copyLink")}
                  />
                  <If when={props.writable}>
                    <Button
                      label={`${action()} · ${name}`}
                      icon={linked() ? "linkBreak" : "link"}
                      iconOnly
                      tone="ghost"
                      disabled={busy()}
                      size={size()}
                      tooltip={action()}
                      onPress={() => void change(url(), linked())}
                    />
                  </If>
                </>
              }
            />
          );
        }}
      </Each>
    </>
  );
}
