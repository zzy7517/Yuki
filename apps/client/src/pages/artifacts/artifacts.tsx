/**
 * Global Artifact Library page (`ArtifactsPage`):
 * Search, filter by kind / pinned / project, inspect in-place with `ArtifactViewer`,
 * pin/unpin, and delete with 5s undo toast across desktop, tablet, and phone layouts.
 */
import type { ArtifactKind, ArtifactSummary } from "@yuki/client-contracts";
import type { Layout } from "../../components";
import { computed, effect, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  row,
  SmoothScroll,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { showToast, undoMs } from "../../components/toast";
import { border, control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { artifactKindLabel } from "../../services/artifacts";
import { follow, relativeTime, useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import { Badge, LayoutSelect, SearchField, Segmented } from "../../ui";
import { ArtifactViewer } from "../chat/center-artifact-tab";

type KindFilter = "all" | ArtifactKind;

const listColumnWidth = 340;
const rowMinHeight = 56;

export function ArtifactsPage(props: { layout: Layout; onBack?: () => void }) {
  const host = useHost();
  const c = colors();
  const phone = () => props.layout === "phone";

  follow(() => (host.can("artifacts.list") ? "artifacts" : undefined));

  const query = signal("");
  const kindFilter = signal<KindFilter>("all");
  const pinnedOnly = signal(false);
  const projectFilter = signal("");
  const selectedId = signal<string | undefined>(undefined);
  const fetched = signal<ArtifactSummary[] | undefined>(undefined);
  const loading = signal(false);
  const loadError = signal("");

  async function refresh() {
    if (!host.can("artifacts.list")) return;
    loading.set(true);
    loadError.set("");
    try {
      const result = await host.call("artifacts", "list", {});
      fetched.set(result.artifacts);
    } catch (error) {
      loadError.set(problemText(error));
    } finally {
      loading.set(false);
    }
  }

  effect(() => {
    void refresh();
  });

  const allArtifacts = computed((): ArtifactSummary[] => {
    const pushed = host.list<ArtifactSummary>("artifacts", "list");
    const source = pushed.length > 0 ? pushed : (fetched() ?? []);
    return source.filter((item) => item.archivedAt === null);
  });

  const filtered = computed((): ArtifactSummary[] => {
    const q = query().trim().toLowerCase();
    const kf = kindFilter();
    const pin = pinnedOnly();
    const proj = projectFilter();
    return allArtifacts()
      .filter((item) => {
        if (kf !== "all" && item.kind !== kf) return false;
        if (pin && !item.pinned) return false;
        if (proj && item.projectId !== proj) return false;
        if (q) {
          const hay =
            `${item.title} ${item.filename} ${item.summary}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      })
      .sort(
        (a, b) =>
          Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt,
      );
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
      void refresh();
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
                  .then(() => void refresh())
                  .catch(() => {});
              },
            }
          : undefined,
      });
      void refresh();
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
      <If
        when={showingPhoneDetail()}
        else={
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
              onPress={() => void refresh()}
            />
          </Header>
        }
      >
        <Header
          title={selectedArtifact()?.title ?? uiText("artifactLibraryTitle")}
          layout={props.layout}
          onBack={() => selectedId.set(undefined)}
        />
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
                  <Segmented<KindFilter>
                    value={kindFilter()}
                    height={control.sm}
                    labelVariant="caption"
                    options={[
                      { value: "all", label: uiText("artifactKindAll") },
                      {
                        value: "markdown",
                        label: uiText("artifactKindMarkdown"),
                      },
                      { value: "html", label: uiText("artifactKindHtml") },
                      {
                        value: "mermaid",
                        label: uiText("artifactKindMermaid"),
                      },
                      { value: "svg", label: uiText("artifactKindSvg") },
                      { value: "image", label: uiText("artifactKindImage") },
                      { value: "file", label: uiText("artifactKindFile") },
                    ]}
                    onChange={kindFilter.set}
                  />
                  <Button
                    label={uiText("artifactFilterPinned")}
                    tone={pinnedOnly() ? "plain" : "ghost"}
                    size={control.sm}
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
                      loadError() !== "" && allArtifacts().length === 0
                        ? "error"
                        : loading() && allArtifacts().length === 0
                          ? "loading"
                          : "empty"
                    }
                    loading={uiText("artifactLoading")}
                    error={{
                      title: uiText("artifactLoadFailed"),
                      description: loadError(),
                      retry: () => void refresh(),
                      retrying: loading(),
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
                        <View
                          testID={`artifact-library-row-${item().id}`}
                          style={{
                            ...row,
                            alignItems: "center",
                            gap: space[8],
                            minHeight: rowMinHeight,
                            paddingHorizontal: space[12],
                            paddingVertical: space[8],
                            borderTopWidth: index() === 0 ? 0 : border.hair,
                            borderColor: c().border,
                            backgroundColor: selected()
                              ? c().selected
                              : "transparent",
                          }}
                        >
                          <View
                            role="button"
                            accessibilityLabel={`${item().title} ${uiText("artifactVersionTag", { version: item().currentVersion })}`}
                            accessibilityState={{ selected: selected() }}
                            onPress={() => selectedId.set(item().id)}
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
                              flex: 1,
                              minWidth: 0,
                              cursor: "pointer",
                              ...hoverFade(),
                            }}
                          >
                            <Icon
                              name="artifact"
                              size={icon.md}
                              tone={selected() ? "ink" : "muted"}
                            />
                            <View
                              style={{ flex: 1, minWidth: 0, gap: space[2] }}
                            >
                              <View
                                style={{
                                  ...row,
                                  alignItems: "center",
                                  gap: space[4],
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
                                <If when={item().pinned}>
                                  <Badge
                                    size="caption"
                                    tone="neutral"
                                    label={uiText("artifactPinned")}
                                  />
                                </If>
                              </View>
                              <Label variant="caption" tone="muted" lines={1}>
                                {meta()}
                              </Label>
                            </View>
                          </View>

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
                        </View>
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
                        void refresh();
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
              onDeleted={() => {
                selectedId.set(undefined);
                void refresh();
              }}
            />
          )}
        </Each>
      </If>
    </View>
  );
}
