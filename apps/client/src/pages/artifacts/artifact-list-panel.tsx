/**
 * Reusable compact artifact list panel used inside Task right panel, Chat right panel,
 * and Project page `artifacts` tab.
 */
import type { ArtifactSummary } from "@yuki/client-contracts";
import { computed, effect, signal, View } from "nsh";
import {
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { border, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  artifactKindLabel,
  type OpenArtifactInput,
} from "../../services/artifacts";
import { follow, relativeTime, useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { Badge } from "../../ui";

const rowMinHeight = space[48];

export function ArtifactListPanel(props: {
  taskId?: string | undefined;
  conversationId?: string | undefined;
  projectId?: string | undefined;
  emptyKey?: "artifactEmptyTask" | "artifactEmptyChat" | "artifactEmptyTitle";
  selectedId?: () => string | undefined;
  onOpen?: ((input: OpenArtifactInput) => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  follow(() => (host.can("artifacts.list") ? "artifacts" : undefined));

  const fetched = signal<ArtifactSummary[] | undefined>(undefined);
  const loading = signal(false);

  async function refresh() {
    if (!host.can("artifacts.list")) return;
    loading.set(true);
    try {
      const result = await host.call("artifacts", "list", {
        ...(props.taskId ? { taskId: props.taskId } : {}),
        ...(props.conversationId
          ? { conversationId: props.conversationId }
          : {}),
        ...(props.projectId ? { projectId: props.projectId } : {}),
      });
      fetched.set(result.artifacts);
    } catch {
      // Fall back to pushed state target when available.
    } finally {
      loading.set(false);
    }
  }

  effect(() => {
    props.taskId;
    props.conversationId;
    props.projectId;
    void refresh();
  });

  const items = computed((): ArtifactSummary[] => {
    const pushed = host.list<ArtifactSummary>("artifacts", "list");
    const source = pushed.length > 0 ? pushed : (fetched() ?? []);
    return source
      .filter((item) => {
        if (props.taskId && item.taskId !== props.taskId) return false;
        if (
          props.conversationId &&
          item.conversationId !== props.conversationId
        ) {
          // For chats linked to a project, also allow conversation matches only when scoped
          return false;
        }
        if (props.projectId && item.projectId !== props.projectId) return false;
        return true;
      })
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
      );
  });

  const emptyMessage = () =>
    uiText(
      props.emptyKey ??
        (props.taskId
          ? "artifactEmptyTask"
          : props.conversationId
            ? "artifactEmptyChat"
            : "artifactEmptyTitle"),
    );

  return (
    <View testID="artifact-list-panel" style={{ ...grow, minHeight: 0 }}>
      <If
        when={items().length > 0}
        else={
          <EmptyState
            size="card"
            status={loading() ? "loading" : "empty"}
            loading={uiText("artifactLoading")}
            error={null}
            empty={{ title: emptyMessage() }}
            style={{ margin: space[12] }}
          />
        }
      >
        <SmoothScroll style={grow} scrollbar={false}>
          <Each of={items()} key={(item) => item.id}>
            {(item, index) => {
              const selected = () => props.selectedId?.() === item().id;
              const subLine = () =>
                [
                  artifactKindLabel(item().kind),
                  item().size > 0 ? fileSize(item().size) : "",
                  relativeTime(item().updatedAt),
                ]
                  .filter(Boolean)
                  .join(" · ");
              return (
                <View
                  testID={`artifact-list-row-${item().id}`}
                  role="button"
                  accessibilityLabel={`${item().title} ${uiText("artifactVersionTag", { version: item().currentVersion })}`}
                  accessibilityState={{ selected: selected() }}
                  onPress={() =>
                    props.onOpen?.({
                      artifactId: item().id,
                      title: item().title,
                      kind: item().kind,
                      version: item().currentVersion,
                      mode: "preview",
                    })
                  }
                  hoverStyle={
                    canHover && !selected()
                      ? { backgroundColor: c().selectedSoft }
                      : undefined
                  }
                  focusVisibleStyle={focusRing(c(), "inset")}
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    minHeight: rowMinHeight,
                    paddingHorizontal: space[12],
                    paddingVertical: space[8],
                    borderTopWidth: index() === 0 ? 0 : border.hair,
                    borderColor: c().border,
                    backgroundColor: selected() ? c().selected : "transparent",
                    cursor: "pointer",
                    ...hoverFade(),
                  }}
                >
                  <Icon
                    name="artifact"
                    size={icon.md}
                    tone={selected() ? "ink" : "muted"}
                  />
                  <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
                    <View
                      style={{
                        ...row,
                        alignItems: "center",
                        gap: space[4],
                        minWidth: 0,
                      }}
                    >
                      <Label
                        variant="small"
                        weight={weight.medium}
                        lines={1}
                        style={{ flex: 1, minWidth: 0 }}
                      >
                        {item().title}
                      </Label>
                      <Badge
                        size="caption"
                        tone="neutral"
                        label={uiText("artifactVersionTag", {
                          version: item().currentVersion,
                        })}
                      />
                    </View>
                    <Label variant="caption" tone="muted" lines={1}>
                      {subLine()}
                    </Label>
                  </View>
                </View>
              );
            }}
          </Each>
        </SmoothScroll>
      </If>
    </View>
  );
}
