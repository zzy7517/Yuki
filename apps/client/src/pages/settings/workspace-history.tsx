import type {
  WorkspaceSections,
  WorkspaceCleanupRun,
} from "@yuki/client-contracts";
import { signal, View, type JSX } from "nsh";

import { keptText } from "../../components/workspace-text";
import { formatLocale, uiText } from "../../i18n";
import {
  MasterDetailNav,
  Selectable,
  TimelineItem,
  Button,
  Label,
  Modal,
  row,
  SmoothScroll,
  control,
  space,
} from "../../ui";
import { formatDuration } from "../../usage/format";

type Runs = WorkspaceSections["report"]["runs"];

/** A read-only view of completed cleanups, newest first. A new report can evict the oldest id. */
export function WorkspaceHistory(props: {
  runs: Runs;
  phone?: boolean;
  onClose: () => void;
}): JSX.Element {
  const selected = signal("");
  const current = (): WorkspaceCleanupRun | undefined =>
    props.runs.find((run) => run.id === selected());
  const summary = (run: Runs[number]): string =>
    uiText("cleanupCounts", {
      removed: run.counts.removed,
      kept: run.counts.kept,
      failed: run.counts.failed,
    });
  const time = (run: Runs[number]): string =>
    new Intl.DateTimeFormat(formatLocale(), {
      dateStyle: "short",
      timeStyle: "medium",
    }).format(new Date(run.startedAt));
  return (
    <Modal
      title={uiText("workspacesReport")}
      phone={props.phone}
      onClose={props.onClose}
    >
      <View style={{ flexShrink: 1, padding: space[16], gap: space[8] }}>
        <If
          when={current()}
          else={
            <SmoothScroll style={{ flexShrink: 1 }}>
              <Each of={props.runs} key={(run) => run.id}>
                {(run) => (
                  <TimelineItem
                    title={summary(run())}
                    time={time(run())}
                    status={uiText(
                      run().counts.failed ? "cleanupWithErrors" : "completed",
                    )}
                    tone={run().counts.failed ? "failed" : "success"}
                    duration={
                      run().finishedAt > run().startedAt
                        ? formatDuration(run().finishedAt - run().startedAt)
                        : undefined
                    }
                    last={run().id === props.runs.at(-1)?.id}
                    onOpen={() => {
                      selected.set(run().id);
                    }}
                  />
                )}
              </Each>
            </SmoothScroll>
          }
        >
          {(run) => (
            <>
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Button
                  tone="ghost"
                  size={control.md}
                  label={uiText("back")}
                  onPress={() => {
                    selected.set("");
                  }}
                />
                <MasterDetailNav
                  ids={props.runs.map((item) => item.id)}
                  selectedId={selected()}
                  onSelect={selected.set}
                />
              </View>
              <Label variant="caption" tone="muted">
                {time(run())}
              </Label>
              <Label>{summary(run())}</Label>
              <SmoothScroll style={{ flexShrink: 1 }}>
                <Each of={run().rows} key={(entry) => entry.key}>
                  {(entry) => (
                    <Selectable
                      style={{ paddingVertical: space[8], gap: space[4] }}
                    >
                      <Label mono variant="small">
                        {entry().key}
                      </Label>
                      <Label
                        variant="small"
                        tone={entry().outcome === "failed" ? "red" : "muted"}
                      >
                        {entry().outcome === "failed"
                          ? (entry().error ?? "") || uiText("failed")
                          : entry().outcome === "removed"
                            ? uiText("cleanupRemoved")
                            : keptText(entry())}
                      </Label>
                    </Selectable>
                  )}
                </Each>
              </SmoothScroll>
            </>
          )}
        </If>
      </View>
    </Modal>
  );
}
