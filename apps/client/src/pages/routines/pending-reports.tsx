import type { RoutineSummary } from "@eta/client-contracts";
import { computed, View } from "nsh";
import { dialogWidth, grow, Modal, SmoothScroll } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { RunEvent } from "./history";
import { space } from "../../components/tokens";
import { uiText } from "../../i18n";

export function PendingReports(props: {
  routines: RoutineSummary[];
  onOpen: (routine: string, run: string) => void;
  onClose: () => void;
}) {
  const reports = computed(() =>
    props.routines
      .flatMap((routine) =>
        routine.runs
          .filter((run) => run.status === "sent" || run.status === "failed")
          .slice(0, 3)
          .map((run) => ({ routine, run })),
      )
      .sort((a, b) => b.run.startedAt - a.run.startedAt),
  );
  return (
    <Modal
      title={uiText("pending")}
      width={dialogWidth.sm}
      height="100%"
      side
      overPhoneNavigation
      onClose={props.onClose}
    >
      <SmoothScroll style={grow}>
        <View style={{ padding: space[12], gap: space[8] }}>
          <If when={!reports().length}>
            <EmptyState
              size="page"
              status="empty"
              loading={null}
              error={null}
              empty={{
                title: uiText("noNewReports"),
                description: uiText("noNewReportsHint"),
              }}
              style={{
                paddingHorizontal: space[4],
                paddingVertical: space[16],
              }}
            />
          </If>
          <Each of={reports()} key={(entry) => entry.run.id}>
            {(entry) => (
              <RunEvent
                run={entry().run}
                routineName={entry().routine.name}
                last={entry().run.id === reports().at(-1)?.run.id}
                onOpen={() => props.onOpen(entry().routine.id, entry().run.id)}
              />
            )}
          </Each>
        </View>
      </SmoothScroll>
    </Modal>
  );
}
