/**
 * Reusable compact artifact list panel used inside Task right panel, Chat right panel,
 * and Project page `artifacts` tab.
 */
import { grow, SmoothScroll, space } from "../../ui";
import { View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";

import { uiText } from "../../i18n";
import {
  artifactKindLabel,
  useArtifactsList,
  type OpenArtifactInput,
} from "../../services/artifacts";
import { relativeTime, useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { ArtifactRow } from "./artifact-row";

export function ArtifactListPanel(props: {
  taskId?: string | undefined;
  conversationId?: string | undefined;
  projectId?: string | undefined;
  emptyKey?: "artifactEmptyTask" | "artifactEmptyChat" | "artifactEmptyTitle";
  selectedId?: () => string | undefined;
  onOpen?: ((input: OpenArtifactInput) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const list = useArtifactsList(host, {
    scope: () => ({
      taskId: props.taskId,
      conversationId: props.conversationId,
      projectId: props.projectId,
    }),
  });

  const emptyMessage = (): string => {
    if (props.emptyKey !== undefined) {
      return uiText(props.emptyKey);
    }
    if (props.taskId !== undefined && props.taskId !== "") {
      return uiText("artifactEmptyTask");
    }
    return props.conversationId !== undefined && props.conversationId !== ""
      ? uiText("artifactEmptyChat")
      : uiText("artifactEmptyTitle");
  };

  return (
    <View testID="artifact-list-panel" style={{ ...grow, minHeight: 0 }}>
      <If
        when={list.items().length > 0}
        else={
          <EmptyState
            size="card"
            status={list.loading() ? "loading" : "empty"}
            loading={uiText("artifactLoading")}
            error={null}
            empty={{ title: emptyMessage() }}
            style={{ margin: space[12] }}
          />
        }
      >
        <SmoothScroll style={grow} scrollbar={false}>
          <Each of={list.items()} key={(item) => item.id}>
            {(item, index) => {
              const selected = (): boolean =>
                props.selectedId?.() === item().id;
              const subLine = (): string =>
                [
                  artifactKindLabel(item().kind),
                  item().size > 0 ? fileSize(item().size) : "",
                  relativeTime(item().updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · ");
              return (
                <ArtifactRow
                  testID={`artifact-list-row-${item().id}`}
                  item={item()}
                  first={index() === 0}
                  selected={selected()}
                  meta={subLine()}
                  onPress={() =>
                    props.onOpen?.({
                      artifactId: item().id,
                      title: item().title,
                      kind: item().kind,
                      version: undefined,
                      mode: "preview",
                    })
                  }
                />
              );
            }}
          </Each>
        </SmoothScroll>
      </If>
    </View>
  );
}
