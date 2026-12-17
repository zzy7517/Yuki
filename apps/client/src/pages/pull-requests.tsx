/*
 * Open PRs as a main-nav page: every open pull request the host has collected from task
 * worktrees, with a link out to GitHub. Nothing here discovers or judges: the host's
 * `pullRequests.scan` does that, and the page only draws what it pushes.
 */
import type {
  OpenPullRequestView,
  PullRequestSections,
} from "@eta/client-contracts";
import type { Layout } from "../components";
import { openUrl, signal, View } from "nsh";
import {
  Button,
  colors,
  grow,
  Header,
  Label,
  row,
  SmoothScroll,
} from "../components";
import { EmptyState } from "../components/empty-state";
import { control, space } from "../components/tokens";
import { formatLocale, uiText, useText } from "../i18n";
import { useFeatures } from "../services/features";
import { follow, useHost } from "../services/host";
import { ListRow } from "../ui";
import { emptyStyle } from "./settings/section";

/** First non-empty line of a PR body, for the list's detail. */
function bodyPreview(body: string | null): string | undefined {
  if (body === null) return undefined;
  const line = body.split("\n").find((part) => part.trim() !== "");
  return line?.trim() || undefined;
}

export function PullRequests(props: { layout: Layout; phone?: boolean }) {
  const host = useHost();
  const text = useText();
  const features = useFeatures();
  const c = colors();
  const working = signal(false);
  follow(() => (features.pullRequests() ? "pullRequests" : undefined));

  const list = (): OpenPullRequestView[] =>
    host.section<PullRequestSections["list"]>("pullRequests", "list") ?? [];
  const report = (): PullRequestSections["report"] | undefined =>
    host.section<PullRequestSections["report"]>("pullRequests", "report");

  async function scan() {
    if (working()) return;
    working.set(true);
    await host.action(() => host.call("pullRequests", "scan", {}));
    working.set(false);
  }

  const time = (at: number) =>
    new Intl.DateTimeFormat(formatLocale(), {
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    }).format(new Date(at));

  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <Header title={text("pr")} layout={props.layout} />
      <If when={!host.can("pullRequests.scan")}>
        <EmptyState
          size="page"
          width="narrow"
          style={emptyStyle}
          status={host.state().ops.length ? "error" : "loading"}
          loading={uiText("loadingEllipsis")}
          error={{
            title: uiText("openPullRequestsUnsupported"),
            description: uiText("loadFailedUnsupported"),
          }}
          empty={{ title: uiText("openPullRequestsUnsupported") }}
        />
      </If>
      <If when={host.can("pullRequests.scan")}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[16],
            paddingVertical: space[8],
            gap: space[8],
            justifyContent: "space-between",
            borderBottomWidth: 1,
            borderColor: c().border,
          }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1, minWidth: 0 }}>
            {report()?.lastScanAt
              ? uiText("openPullRequestsLastScan", {
                  time: time(report()!.lastScanAt!),
                })
              : uiText("openPullRequestsHint")}
          </Label>
          <Button
            label={
              working() || report()?.scanning
                ? uiText("openPullRequestsScanning")
                : uiText("openPullRequestsScan")
            }
            size={props.phone ? control.md : undefined}
            style={
              props.phone
                ? { paddingHorizontal: space[12], gap: space[4] }
                : undefined
            }
            icon="refresh"
            disabled={working() || report()?.scanning}
            onPress={() => void scan()}
          />
        </View>
        <If
          when={list().length}
          else={
            <EmptyState
              size="page"
              width="narrow"
              style={emptyStyle}
              status="empty"
              loading={uiText("loadingEllipsis")}
              error={{
                title: uiText("openPullRequestsUnsupported"),
                description: uiText("loadFailedUnsupported"),
              }}
              empty={{
                title: uiText("openPullRequestsEmpty"),
                description: uiText("openPullRequestsEmptyHint"),
              }}
            />
          }
        >
          <SmoothScroll style={grow} scrollbar={false}>
            <Each of={list()} key={(one) => one.id}>
              {(one) => (
                <ListRow
                  title={one().title || `#${one().number}`}
                  detail={[
                    one().repo,
                    `#${one().number}`,
                    bodyPreview(one().body),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  detailLines={2}
                  onPress={() => void host.action(() => openUrl(one().url))}
                  accessibilityLabel={uiText("openPullRequestsOpen")}
                  chevron
                />
              )}
            </Each>
          </SmoothScroll>
        </If>
      </If>
    </View>
  );
}
