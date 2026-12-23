/**
 * Global Artifact Library page (`ArtifactsPage`):
 * Search, filter by kind / pinned / project, inspect in-place with `ArtifactViewer`,
 * pin/unpin, and delete with 5s undo toast across desktop, tablet, and phone layouts.
 */
import type { ArtifactKind, ArtifactSummary } from "@yuki/client-contracts";
import type { Layout } from "../../components";
import { computed, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Header,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { showToast, undoMs } from "../../components/toast";
import { border, control, icon, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { artifactKindLabel, useArtifactsList } from "../../services/artifacts";
import { relativeTime, useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import { LayoutSelect, SearchField } from "../../ui";
import { ArtifactViewer } from "../chat/center-artifact-tab";
import { ArtifactRow } from "./artifact-row";

type KindFilter = "all" | ArtifactKind;

const listColumnWidth = 340;
const rowMinHeight = 56;

export function ArtifactsPage(props: { layout: Layout; onBack?: () => void }) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";
  const list = useArtifactsList(host);

  const query = signal("");
  const kindFilter = signal<KindFilter>("all");
  const pinnedOnly = signal(false);
  const projectFilter = signal("");
  const selectedId = signal<string | undefined>(undefined);

  const allArtifacts = list.items;

  const filtered = computed((): ArtifactSummary[] => {
    const q = query().trim().toLowerCase();
    const kf = kindFilter();
    const pin = pinnedOnly();
    const proj = projectFilter();
    return allArtifacts().filter((item) => {
      if (kf !== "all" && item.kind !== kf) return false;
      if (pin && !item.pinned) return false;
      if (proj && item.projectId !== proj) return false;
      if (q) {
        const hay =
          `${item.title} ${item.filename} ${item.summary}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  });

  const hasFilters = computed(
    () =>
      query().trim() !== "" ||
      kindFilter() !== "all" ||
      pinnedOnly() ||
      projectFilter() !== "",
  );

  const clearFilters = () => {
    query.set("");
    kindFilter.set("all");
    pinnedOnly.set(false);
    projectFilter.set("");
  };

  const kindItems = computed(() => [
    { value: "all", title: uiText("artifactKindAll") },
    { value: "markdown", title: uiText("artifactKindMarkdown") },
    { value: "html", title: uiText("artifactKindHtml") },
    { value: "mermaid", title: uiText("artifactKindMermaid") },
    { value: "svg", title: uiText("artifactKindSvg") },
    { value: "image", title: uiText("artifactKindImage") },
    { value: "file", title: uiText("artifactKindFile") },
  ]);

  const projectItems = computed(() => [
    { value: "", title: uiText("artifactFilterAllProjects") },
    ...host
      .projects()
      .filter((p) => p.kind !== "agent_home" && !p.archived)
      .map((p) => ({ value: p.id, title: p.name })),
  ]);

  const selectedArtifact = computed(() => {
    const id = selectedId();
    if (!id) return undefined;
    return allArtifacts().find((item) => item.id === id);
  });

  async function togglePin(item: ArtifactSummary) {
    if (!host.can("artifacts.updateMeta")) return;
    try {
      await host.call("artifacts", "updateMeta", {
        artifactId: item.id,
        pinned: !item.pinned,
      });
      if (list.liveList() === undefined) void list.refresh();
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  async function removeArtifact(item: ArtifactSummary) {
    if (!host.can("artifacts.delete")) return;
    try {
      await host.call("artifacts", "delete", { artifactId: item.id });
      if (selectedId() === item.id) selectedId.set(undefined);
      showToast({
        title: uiText("artifactDeletedToast", { title: item.title }),
        duration: undoMs,
        action: host.can("artifacts.restore")
          ? {
              label: uiText("undo"),
              onPress: () => {
                void host
                  .call("artifacts", "restore", { artifactId: item.id })
                  .then(() => {
                    if (list.liveList() === undefined) void list.refresh();
                  })
                  .catch(() => {});
              },
            }
          : undefined,
      });
      if (list.liveList() === undefined) void list.refresh();
    } catch (error) {
      showToast({
        title: uiText("saveFailed"),
        body: problemText(error),
        tone: "red",
      });
    }
  }

  const projectNameOf = (projectId: string | null) => {
    if (!projectId) return "";
    return (
      host.projects().find((p) => p.id === projectId)?.name ??
      host.deletedProject(projectId)?.name ??
      ""
    );
  };

  const showingPhoneDetail = () => phone() && selectedArtifact() !== undefined;

  return (
    <View
      testID="artifacts-page"
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      <If when={!showingPhoneDetail()}>
        <Header
          title={uiText("artifactLibraryTitle")}
          layout={props.layout}
          onBack={props.onBack}
        >
          <Button
            label={uiText("artifactRefresh")}
            tooltip={uiText("artifactRefresh")}
            icon="refresh"
            iconOnly
            tone="ghost"
            size={phone() ? control.touch : control.md}
            iconSize={icon.md}
            onPress={() => void list.refresh()}
          />
        </Header>
      </If>

      <If
        when={showingPhoneDetail()}
        else={
          <View
            style={{ ...row, ...grow, minHeight: 0, alignItems: "stretch" }}
          >
            <View
              style={
                !phone() && selectedArtifact() !== undefined
                  ? {
                      width: listColumnWidth,
                      flexShrink: 0,
                      borderRightWidth: border.hair,
                      borderColor: c().border,
                    }
                  : { ...grow, minWidth: 0 }
              }
            >
              {/* Search & filter controls */}
              <View
                style={{
                  padding: space[12],
                  gap: space[8],
                  borderBottomWidth: border.hair,
                  borderColor: c().border,
                  flexShrink: 0,
                }}
              >
                <SearchField
                  label={uiText("artifactSearchPlaceholder")}
                  placeholder={uiText("artifactSearchPlaceholder")}
                  value={query()}
                  onChange={query.set}
                />
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    flexWrap: "wrap",
                  }}
                >
                  <LayoutSelect
                    accessibilityLabel={uiText("artifactKindFilter")}
                    items={kindItems()}
                    value={kindFilter()}
                    onChange={({ value }) =>
                      kindFilter.set((value as KindFilter | undefined) ?? "all")
                    }
                  />
                  <Button
                    label={uiText("artifactFilterPinned")}
                    tone={pinnedOnly() ? "plain" : "ghost"}
                    size={phone() ? control.touch : control.sm}
                    labelVariant="caption"
                    onPress={() => pinnedOnly.update((was) => !was)}
                  />
                  <If when={projectItems().length > 1}>
                    <LayoutSelect
                      accessibilityLabel={uiText("artifactProjectFilter")}
                      items={projectItems()}
                      value={projectFilter()}
                      onChange={({ value }) => projectFilter.set(value ?? "")}
                    />
                  </If>
                </View>
              </View>

              {/* Artifact list */}
              <If
                when={filtered().length > 0}
                else={
                  <EmptyState
                    size="page"
                    status={
                      list.error() !== "" && allArtifacts().length === 0
                        ? "error"
                        : list.loading() && allArtifacts().length === 0
                          ? "loading"
                          : "empty"
                    }
                    loading={uiText("artifactLoading")}
                    error={{
                      title: uiText("artifactLoadFailed"),
                      description: list.error(),
                      retry: () => void list.refresh(),
                      retrying: list.loading(),
                    }}
                    empty={{
                      title: uiText(
                        hasFilters()
                          ? "artifactEmptyFiltered"
                          : "artifactEmptyTitle",
                      ),
                      description: hasFilters()
                        ? undefined
                        : uiText("artifactEmptyHint"),
                      actions: hasFilters()
                        ? [
                            {
                              label: uiText("artifactClearFilters"),
                              onPress: clearFilters,
                            },
                          ]
                        : undefined,
                    }}
                  />
                }
              >
                <SmoothScroll style={grow}>
                  <Each of={filtered()} key={(item) => item.id}>
                    {(item, index) => {
                      const selected = () => selectedId() === item().id;
                      const meta = () =>
                        [
                          artifactKindLabel(item().kind),
                          projectNameOf(item().projectId),
                          item().size > 0 ? fileSize(item().size) : "",
                          relativeTime(item().updatedAt),
                        ]
                          .filter(Boolean)
                          .join(" · ");
                      return (
                        <ArtifactRow
                          testID={`artifact-library-row-${item().id}`}
                          item={item()}
                          first={index() === 0}
                          selected={selected()}
                          meta={meta()}
                          minHeight={rowMinHeight}
                          showPinnedBadge
                          onPress={() => selectedId.set(item().id)}
                          trailing={
                            <ActionMenu label={uiText("artifactMoreActions")}>
                              <If when={host.can("artifacts.updateMeta")}>
                                <ActionItem
                                  label={uiText(
                                    item().pinned
                                      ? "artifactUnpin"
                                      : "artifactPin",
                                  )}
                                  onSelect={() => void togglePin(item())}
                                />
                              </If>
                              <If when={host.can("artifacts.delete")}>
                                <ActionItem
                                  label={uiText("artifactDelete")}
                                  onSelect={() => void removeArtifact(item())}
                                />
                              </If>
                            </ActionMenu>
                          }
                        />
                      );
                    }}
                  </Each>
                </SmoothScroll>
              </If>
            </View>

            {/* Right detail pane on desktop/tablet */}
            <If when={!phone() && selectedArtifact() !== undefined}>
              <View style={{ ...grow, minWidth: 0, minHeight: 0 }}>
                <Each of={[selectedArtifact()!]} key={(item) => item.id}>
                  {(item) => (
                    <ArtifactViewer
                      artifactId={item().id}
                      initialTitle={item().title}
                      conversationId={item().conversationId ?? undefined}
                      taskId={item().taskId ?? undefined}
                      onDeleted={() => {
                        selectedId.set(undefined);
                        if (list.liveList() === undefined) void list.refresh();
                      }}
                    />
                  )}
                </Each>
              </View>
            </If>
          </View>
        }
      >
        <Each of={[selectedArtifact()!]} key={(item) => item.id}>
          {(item) => (
            <ArtifactViewer
              artifactId={item().id}
              initialTitle={item().title}
              conversationId={item().conversationId ?? undefined}
              taskId={item().taskId ?? undefined}
              onBack={() => selectedId.set(undefined)}
              onDeleted={() => {
                selectedId.set(undefined);
                if (list.liveList() === undefined) void list.refresh();
              }}
            />
          )}
        </Each>
      </If>
    </View>
  );
}
