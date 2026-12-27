/**
 * Central Artifact viewer shell (`ArtifactViewer` + `CenterArtifactTabView`):
 * Coordinates header actions, newer-version banner, export dialogs, and delegates state,
 * renderers, and inline annotation drafting to dedicated cohesive modules.
 */
import type { ArtifactStorage, WorkspaceTarget } from "@yuki/client-contracts";
import { cleanup, Clipboard, computed, signal, View, type JSX } from "nsh";

import { EmptyState } from "../../components/empty-state";
import { showToast } from "../../components/toast";

import { uiText } from "../../i18n";
import { downloadArtifactFile } from "../../services/artifacts";
import { fileSize } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import {
  ArtifactShareDialog,
  ArtifactSharingActions,
} from "../artifacts/artifact-sharing";
import { canSaveFiles, createFileSaver } from "../../services/file-saver";
import {
  Badge,
  ConfirmDialog,
  FieldDialog,
  Field,
  Modal,
  dialogWidth,
  Tabs,
  LayoutSelect,
  Segmented,
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  Screen as useScreen,
  SmoothScroll,
  border,
  control,
  icon,
  space,
  weight,
} from "../../ui";
import { ArtifactAnnotationBox } from "./artifact-annotation-box";
import {
  ArtifactDiffView,
  ArtifactPreviewView,
  ArtifactSourceView,
} from "./artifact-renderers";
import {
  createArtifactViewerState,
  type ArtifactViewerProps,
  type ViewMode,
} from "./artifact-viewer-state";
import type {
  CenterArtifactTab,
  CenterTabsController,
} from "./center-tabs-state";

export type { ArtifactViewerProps } from "./artifact-viewer-state";

export function ArtifactViewer(props: ArtifactViewerProps): JSX.Element {
  const c = colors();
  const layout = useScreen();
  const phone = (): boolean => layout() === "phone";
  const saver = createFileSaver();
  const s = createArtifactViewerState(props);
  const sharing = signal<string | undefined>();
  const inspector = signal<"closed" | "open" | "changed">("closed");
  const sourceText = signal<string | undefined>();
  const copyText = (): string | undefined => {
    if (s.mode() === "source") {
      return sourceText();
    }
    return s.textData()?.binary === true ? undefined : s.textData()?.text;
  };
  async function copyArtifact(): Promise<void> {
    try {
      await Clipboard.writeText(copyText() ?? "");
      showToast({ title: uiText("copied") });
    } catch {
      // A denied clipboard write must not show the success toast.
    }
  }
  const canInspect = (): boolean =>
    s.kind() === "html" &&
    s.host.can("artifacts.storage") &&
    s.host.can("artifacts.data") &&
    s.host.can("artifacts.kvList");
  const visibleInspector = (): "open" | "closed" | "changed" =>
    !s.isDeleted() && canInspect() ? inspector() : "closed";
  // A live page can autosave its old data. Drop it on the first write and
  // remount without a hot snapshot once the inspector closes.
  const showPreview = (): boolean =>
    s.mode() === "preview" && visibleInspector() !== "changed";
  const actionButtonSize = (): 24 | 44 =>
    phone() ? control.touch : control.sm;

  return (
    <View
      testID={`center-artifact-view-${props.artifactId}`}
      style={{ ...grow, minHeight: 0, backgroundColor: c().canvas }}
    >
      {/* Header bar */}
      <View
        testID="artifact-viewer-header"
        style={{
          ...row,
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[8],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().canvas,
          flexShrink: 0,
        }}
      >
        <View
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
            flex: 1,
            minWidth: 0,
          }}
        >
          <If when={props.onBack !== undefined}>
            <Button
              label={uiText("back")}
              icon="back"
              iconOnly={phone()}
              exit
              tone="ghost"
              size={actionButtonSize()}
              iconSize={icon.sm}
              onPress={() => props.onBack?.()}
            />
          </If>
          <If when={props.compactHeader !== true}>
            <Icon name="artifact" size={icon.md} tone="ink" />
            <Label
              variant="small"
              weight={weight.strong}
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {s.title()}
            </Label>
          </If>
          <If when={!s.isDeleted() && s.versions().length > 1}>
            <LayoutSelect
              accessibilityLabel={uiText("artifactVersionPicker")}
              items={s.versionItems()}
              value={String(s.activeVersion())}
              onChange={({ value }) => {
                const parsed = Number(value);
                if (!Number.isFinite(parsed)) {
                  return;
                }
                s.pinnedVersion.set(
                  parsed === s.latestVersion() ? undefined : parsed,
                );
              }}
            />
          </If>
          <If when={!s.isDeleted() && s.versions().length <= 1}>
            <Badge
              size="caption"
              tone="neutral"
              label={uiText("artifactVersionTag", {
                version: s.activeVersion(),
              })}
            />
          </If>
          <If when={!s.isDeleted() && s.detail()?.pinned}>
            <Badge
              size="caption"
              tone="neutral"
              label={uiText("artifactPinned")}
            />
          </If>
        </View>

        <If when={!s.isDeleted()}>
          <View
            style={{
              ...row,
              alignItems: "center",
              gap: space[8],
              flexShrink: 0,
            }}
          >
            <If when={s.kind() !== "image"}>
              <Segmented<ViewMode>
                value={s.mode()}
                options={s.modeOptions()}
                height={actionButtonSize()}
                labelVariant="caption"
                onChange={(next) => {
                  s.mode.set(next);
                  if (next === "diff" && s.diffFrom() === undefined) {
                    s.diffFrom.set(Math.max(1, s.activeVersion() - 1));
                  }
                }}
              />
            </If>

            <If when={s.kind() === "html" && s.mode() === "preview"}>
              <If when={s.canPickAnchor()}>
                <Button
                  label={uiText(s.annotating() ? "cancel" : "artifactAnnotate")}
                  tooltip={uiText(
                    s.annotating() ? "cancel" : "artifactAnnotate",
                  )}
                  icon="chat"
                  iconOnly
                  tone={s.annotating() ? "plain" : "ghost"}
                  size={actionButtonSize()}
                  iconSize={icon.sm}
                  onPress={() => {
                    s.annotating.update((was) => !was);
                  }}
                />
              </If>
              <Button
                label={uiText("artifactRefresh")}
                tooltip={uiText("artifactRefresh")}
                icon="refresh"
                iconOnly
                tone="ghost"
                size={actionButtonSize()}
                iconSize={icon.sm}
                onPress={() => {
                  s.webReload.update((n) => n + 1);
                }}
              />
            </If>

            <ActionMenu label={uiText("artifactMoreActions")}>
              <If when={canInspect()}>
                <ActionItem
                  label={uiText("artifactDataTitle")}
                  onSelect={() => {
                    inspector.set("open");
                  }}
                />
              </If>
              <If when={s.kind() === "html"}>
                <ArtifactSharingActions
                  artifactId={props.artifactId}
                  version={s.activeVersion()}
                  onShare={sharing.set}
                />
              </If>
              <If when={copyText() !== undefined}>
                <ActionItem
                  label={uiText("artifactCopy")}
                  onSelect={() => void copyArtifact()}
                />
              </If>
              <If when={canSaveFiles()}>
                <ActionItem
                  label={uiText("artifactDownload")}
                  onSelect={() => {
                    void downloadArtifactFile(s.host, saver, {
                      artifactId: props.artifactId,
                      version: s.activeVersion(),
                      filename: s.filename(),
                      contentType: s.activeVersionEntry()?.contentType,
                    });
                  }}
                />
              </If>
              <If
                when={
                  props.workspaceTarget !== undefined &&
                  s.host.can("artifacts.exportToWorkspace")
                }
              >
                <ActionItem
                  label={uiText("artifactExportToWorkspace")}
                  onSelect={() => {
                    s.exportPath.set(s.filename());
                    s.exportError.set("");
                    s.exportOpen.set(true);
                  }}
                />
              </If>
              <If when={s.host.can("artifacts.updateMeta")}>
                <ActionItem
                  label={uiText(
                    s.detail()?.pinned === true
                      ? "artifactUnpin"
                      : "artifactPin",
                  )}
                  onSelect={() => void s.togglePin()}
                />
              </If>
              <If
                when={
                  s.hasNewerVersion() && s.host.can("artifacts.restoreVersion")
                }
              >
                <ActionItem
                  label={uiText("artifactRestoreVersion")}
                  onSelect={() => void s.restoreCurrentVersion()}
                />
              </If>
              <If when={!canInspect() && s.canResetKv()}>
                <ActionItem
                  label={uiText("artifactResetKv")}
                  onSelect={() => void s.resetKvState()}
                />
              </If>
              <If when={s.host.can("artifacts.delete")}>
                <ActionItem
                  label={uiText("artifactDelete")}
                  onSelect={() => void s.deleteArtifact()}
                />
              </If>
            </ActionMenu>
          </View>
        </If>
      </View>

      {/* Newer version available bar */}
      <If when={!s.isDeleted() && s.hasNewerVersion()}>
        <View
          testID="artifact-newer-banner"
          style={{
            ...row,
            alignItems: "center",
            justifyContent: "space-between",
            gap: space[8],
            paddingHorizontal: space[12],
            paddingVertical: space[4],
            borderBottomWidth: border.hair,
            borderColor: c().border,
            backgroundColor: c().surface,
            flexShrink: 0,
          }}
        >
          <Label variant="caption" tone="muted" style={{ flex: 1 }}>
            {uiText("artifactUpdatedBanner", { version: s.latestVersion() })}
          </Label>
          <View style={{ ...row, gap: space[4] }}>
            <If when={s.canDiff()}>
              <Button
                label={uiText("artifactCompare")}
                tone="ghost"
                size={actionButtonSize()}
                labelVariant="caption"
                onPress={() => {
                  s.diffFrom.set(s.activeVersion());
                  s.pinnedVersion.set(undefined);
                  s.mode.set("diff");
                }}
              />
            </If>
            <Button
              label={uiText("artifactViewLatest")}
              tone="ghost"
              size={actionButtonSize()}
              labelVariant="caption"
              onPress={() => {
                s.pinnedVersion.set(undefined);
              }}
            />
          </View>
        </View>
      </If>

      {/* Main body */}
      <View style={{ ...grow, minHeight: 0 }}>
        <If when={s.isDeleted()}>
          <View
            testID="artifact-viewer-deleted"
            style={{ ...grow, minHeight: 0 }}
          >
            <EmptyState
              size="page"
              status="empty"
              loading={null}
              error={null}
              empty={{ title: uiText("artifactDeleted") }}
            />
          </View>
        </If>

        <If
          when={
            !s.isDeleted() &&
            !s.detail() &&
            (s.loadingDetail() || s.loadError() !== "")
          }
        >
          <EmptyState
            size="page"
            status={s.loadError() !== "" ? "error" : "loading"}
            loading={uiText("artifactLoading")}
            error={{
              title: uiText("artifactLoadFailed"),
              description: s.loadError(),
              retry: () => void s.fetchDetail(true),
              retrying: s.loadingDetail(),
            }}
            empty={{ title: uiText("artifactEmptyTitle") }}
          />
        </If>

        <If when={!s.isDeleted() && s.detail() !== undefined}>
          <If when={s.mode() === "diff"}>
            <ArtifactDiffView state={s} active={props.active} />
          </If>
          <If when={s.mode() === "source"}>
            <ArtifactSourceView state={s} onText={sourceText.set} />
          </If>
          <If when={showPreview()}>
            <ArtifactPreviewView
              artifactId={props.artifactId}
              state={s}
              phone={phone}
              saver={saver}
              active={props.active}
              onDraftPrompt={props.onDraftPrompt}
            />
          </If>
        </If>
      </View>

      {/* V2 Inline Annotation Draft Box */}
      <If when={!s.isDeleted()}>
        <ArtifactAnnotationBox state={s} phone={phone} />
      </If>

      <If
        when={
          sharing() !== undefined &&
          !s.isDeleted() &&
          s.host.can("artifacts.lan")
        }
      >
        <ArtifactShareDialog
          artifactId={sharing()!}
          onClose={() => {
            sharing.set(undefined);
          }}
        />
      </If>
      <If when={visibleInspector() !== "closed"}>
        <ArtifactDataDialog
          artifactId={props.artifactId}
          host={s.host}
          phone={phone}
          onChange={() => {
            inspector.set("changed");
          }}
          onClose={() => {
            inspector.set("closed");
          }}
        />
      </If>
      {/* Export to workspace dialogs */}
      <If when={s.exportOpen() && s.exportOverwritePath() === undefined}>
        <FieldDialog
          title={uiText("artifactExportToWorkspace")}
          label={uiText("artifactExportPathLabel")}
          value={s.exportPath()}
          phone={phone()}
          busy={s.exporting()}
          valid={s.exportPath().trim().length > 0}
          saveLabel={uiText("artifactExportConfirm")}
          error={s.exportError() || undefined}
          selectAll
          onChange={s.exportPath.set}
          onSave={() => void s.submitExportToWorkspace(false)}
          onClose={() => {
            s.exportOpen.set(false);
          }}
        />
      </If>
      <If when={s.exportOverwritePath()}>
        {(conflictPath) => (
          <ConfirmDialog
            title={uiText("artifactExportOverwriteTitle")}
            description={uiText("artifactExportOverwriteBody", {
              path: conflictPath(),
            })}
            confirmLabel={uiText("artifactExportOverwriteConfirm")}
            tone="danger"
            phone={phone()}
            busy={s.exporting()}
            onConfirm={() => void s.submitExportToWorkspace(true)}
            onClose={() => {
              s.exportOverwritePath.set(undefined);
            }}
          />
        )}
      </If>
      {saver.writer()}
    </View>
  );
}

export function CenterArtifactTabView(props: {
  tab: CenterArtifactTab;
  controller: CenterTabsController;
  active: () => boolean;
  conversationId?: string | undefined;
  taskId?: string | undefined;
  workspaceTarget?: WorkspaceTarget | undefined;
  onDraftPrompt?: (text: string) => void;
}): JSX.Element {
  const dirty = signal(false);
  let discard: (() => void) | undefined;

  props.controller.hooks.hasArtifactDraft.set(props.tab.id, () => dirty());
  props.controller.hooks.discardArtifactDraft.set(props.tab.id, () =>
    discard?.(),
  );
  cleanup(() => {
    props.controller.hooks.hasArtifactDraft.delete(props.tab.id);
    props.controller.hooks.discardArtifactDraft.delete(props.tab.id);
  });

  return (
    <ArtifactViewer
      artifactId={props.tab.artifactId}
      initialVersion={props.tab.version}
      initialMode={props.tab.mode}
      initialDiffFrom={props.tab.diffFromVersion}
      initialTitle={props.tab.title}
      jumpSeq={() => props.tab.jumpSeq}
      active={props.active}
      conversationId={props.conversationId}
      taskId={props.taskId}
      workspaceTarget={props.workspaceTarget}
      onDraftChange={dirty.set}
      onDiscardRegister={(fn) => {
        discard = fn;
      }}
      onDeleted={() => {
        props.controller.remove(props.tab.id);
      }}
      onDraftPrompt={props.onDraftPrompt}
    />
  );
}

interface DataRow {
  key: string;
  value: unknown;
}

function ArtifactDataDialog(props: {
  host: ReturnType<typeof createArtifactViewerState>["host"];
  artifactId: string;
  phone: () => boolean;
  onChange: () => void;
  onClose: () => void;
}): JSX.Element {
  const { host, artifactId } = props;
  const section = signal<"kv" | "db">("kv");
  const storage = signal<ArtifactStorage | undefined>();
  const rows = signal<DataRow[]>([]);
  const offset = signal(0);
  const count = signal(0);
  const revision = signal(0);
  const busy = signal(false);
  const error = signal("");
  const editor = signal<"add" | "edit" | "delete" | "clear" | undefined>();
  const key = signal("");
  const value = signal("");
  const isDb = (): boolean => section() === "db";
  const name = (): string =>
    uiText(isDb() ? "artifactDataDB" : "artifactDataKV");
  const itemHeight = (): 28 | 44 =>
    props.phone() ? control.touch : control.md;
  const editable = (): boolean =>
    isDb() ? host.can("artifacts.data") : host.can("artifacts.kvSet");
  const canDelete = (): boolean =>
    isDb() ? host.can("artifacts.data") : host.can("artifacts.kvDelete");
  const canClear = (): boolean =>
    isDb() ? host.can("artifacts.data") : host.can("artifacts.kvClear");
  const removing = (): boolean => editor() === "delete" || editor() === "clear";
  const summary = computed(() => {
    const item = storage();
    if (!item) {
      return [];
    }
    return [
      { name: uiText("artifactDataFiles"), size: item.versionBytes },
      { name: uiText("artifactDataAssets"), size: item.assetBytes },
      { name: uiText("artifactDataKV"), size: item.kvBytes },
      { name: uiText("artifactDataDB"), size: item.dbBytes },
    ];
  });
  const pageSize = 20;
  async function load(start = 0): Promise<void> {
    if (busy()) {
      return;
    }
    busy.set(true);
    error.set("");
    rows.set([]);
    count.set(0);
    offset.set(start);
    try {
      storage.set(await host.call("artifacts", "storage", { artifactId }));
      if (isDb()) {
        const response = await host.call("artifacts", "data", {
          artifactId,
          request: { action: "list", limit: pageSize, offset: start },
        });
        revision.set(response.revision);
        count.set(response.count ?? 0);
        rows.set(
          (response.documents ?? []).map((doc) => ({
            key: doc.path,
            value: doc.data,
          })),
        );
      } else {
        const response = await host.call("artifacts", "kvList", { artifactId });
        const entries = Object.entries(response.entries);
        count.set(entries.length);
        rows.set(
          entries
            .slice(start, start + pageSize)
            .map(([key, value]) => ({ key, value })),
        );
      }
    } catch (reason) {
      error.set(problemText(reason));
    } finally {
      busy.set(false);
    }
  }
  function open(
    action: "add" | "edit" | "delete" | "clear",
    item?: DataRow,
  ): void {
    error.set("");
    key.set(item?.key ?? "");
    value.set(item ? JSON.stringify(item.value, null, 2) : "{}");
    editor.set(action);
  }
  function close(): void {
    editor.set(undefined);
    error.set("");
  }
  async function save(): Promise<void> {
    const mode = editor();
    if (!mode || busy()) {
      return;
    }
    let json: unknown;
    if (!removing()) {
      try {
        json = JSON.parse(value());
      } catch {
        error.set(uiText("artifactDataInvalid"));
        return;
      }
    }
    busy.set(true);
    try {
      const target = key();
      if (mode === "add") {
        const exists = isDb()
          ? (
              await host.call("artifacts", "data", {
                artifactId,
                request: { action: "get", path: target },
              })
            ).documents?.length
          : Object.hasOwn(
              (await host.call("artifacts", "kvList", { artifactId })).entries,
              target,
            );
        if (exists) {
          error.set(uiText("artifactDataExists"));
          return;
        }
      }
      if (isDb()) {
        if (mode === "clear") {
          await host.call("artifacts", "data", {
            artifactId,
            request: { action: "clear" },
          });
        } else {
          if (
            mode !== "delete" &&
            (typeof json !== "object" || json === null || Array.isArray(json))
          ) {
            error.set(uiText("artifactDataInvalid"));
            return;
          }
          await host.call("artifacts", "data", {
            artifactId,
            request: {
              action: "batch",
              expectedRevision: revision(),
              writes: [
                mode === "delete"
                  ? { action: "delete", path: target }
                  : {
                      action: "set",
                      path: target,
                      data: json as Record<string, unknown>,
                    },
              ],
            },
          });
        }
      } else if (mode === "clear" && canClear()) {
        await host.call("artifacts", "kvClear", { artifactId });
      } else if (mode === "delete" && canDelete()) {
        await host.call("artifacts", "kvDelete", { artifactId, key: target });
      } else if ((mode === "add" || mode === "edit") && editable()) {
        await host.call("artifacts", "kvSet", {
          artifactId,
          key: target,
          value: json,
        });
      } else {
        return;
      }
      props.onChange();
      close();
    } catch (reason) {
      error.set(problemText(reason));
      return;
    } finally {
      busy.set(false);
    }
    await load(mode === "clear" || mode === "delete" ? 0 : offset());
  }
  void load();
  return (
    <>
      <Modal
        title={uiText("artifactDataTitle")}
        width={dialogWidth.lg}
        phone={props.phone()}
        dismissible={!editor() || !busy()}
        onClose={props.onClose}
        headerActions={
          <Button
            label={uiText("artifactRefresh")}
            icon="refresh"
            iconOnly
            tone="ghost"
            size={itemHeight()}
            disabled={busy()}
            onPress={() => void load(offset())}
          />
        }
      >
        <View style={{ padding: space[16], gap: space[12] }}>
          <View style={{ ...row, flexWrap: "wrap", gap: space[12] }}>
            <Each of={summary()} key={(item) => item.name}>
              {(item) => (
                <View style={{ gap: space[4] }}>
                  <Label variant="caption" tone="muted">
                    {item().name}
                  </Label>
                  <Label variant="small" mono>
                    {fileSize(item().size)}
                  </Label>
                </View>
              )}
            </Each>
          </View>
          <Tabs<"kv" | "db">
            options={[
              {
                value: "kv",
                label: uiText("artifactDataKV"),
                disabled: busy(),
              },
              {
                value: "db",
                label: uiText("artifactDataDB"),
                disabled: busy(),
              },
            ]}
            value={section()}
            onChange={(next) => {
              if (!busy()) {
                section.set(next);
                void load();
              }
            }}
          />
          <If when={!editor() && error() !== ""}>
            <Label tone="red" variant="small">
              {error()}
            </Label>
          </If>
          <If when={!rows().length && !error()}>
            <Label tone="muted" variant="small">
              {uiText(busy() ? "artifactLoading" : "artifactDataEmpty")}
            </Label>
          </If>
          <SmoothScroll style={{ maxHeight: dialogWidth.sm }}>
            <Each of={rows()} key={(entry) => entry.key}>
              {(item) => (
                <View
                  style={{
                    ...row,
                    alignItems: "center",
                    gap: space[8],
                    paddingVertical: space[4],
                  }}
                >
                  <View style={{ ...grow, minWidth: 0, gap: space[4] }}>
                    <Label mono variant="small" lines={1}>
                      {item().key}
                    </Label>
                    <Label mono variant="caption" tone="muted" lines={1}>
                      {JSON.stringify(item().value).slice(0, 128)}
                    </Label>
                  </View>
                  <If when={editable()}>
                    <Button
                      label={uiText("edit")}
                      tone="ghost"
                      size={itemHeight()}
                      disabled={busy()}
                      onPress={() => {
                        open("edit", item());
                      }}
                    />
                  </If>
                  <If when={canDelete()}>
                    <Button
                      label={uiText("delete")}
                      tone="ghost"
                      size={itemHeight()}
                      disabled={busy()}
                      onPress={() => {
                        open("delete", item());
                      }}
                    />
                  </If>
                </View>
              )}
            </Each>
          </SmoothScroll>
          <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
            <If when={editable()}>
              <Button
                label={uiText("artifactDataAdd")}
                disabled={busy()}
                size={itemHeight()}
                onPress={() => {
                  open("add");
                }}
              />
            </If>
            <If when={count() > 0 && canClear()}>
              <Button
                label={uiText("artifactDataClear", { name: name() })}
                tone="ghost"
                size={itemHeight()}
                disabled={busy()}
                onPress={() => {
                  open("clear");
                }}
              />
            </If>
            <If when={offset() > 0}>
              <Button
                label={uiText("artifactDataPrevious")}
                tone="ghost"
                size={itemHeight()}
                disabled={busy()}
                onPress={() => void load(Math.max(0, offset() - pageSize))}
              />
            </If>
            <If when={offset() + rows().length < count()}>
              <Button
                label={uiText("artifactDataNext")}
                tone="ghost"
                size={itemHeight()}
                disabled={busy()}
                onPress={() => void load(offset() + rows().length)}
              />
            </If>
          </View>
        </View>
      </Modal>
      <If when={editor() !== undefined}>
        <ConfirmDialog
          title={
            editor() === "clear"
              ? uiText("artifactDataClear", { name: name() })
              : editor() === "add"
                ? uiText("artifactDataAdd")
                : key()
          }
          phone={props.phone()}
          description={removing() ? uiText("artifactDataConfirm") : undefined}
          error={error() || undefined}
          busy={busy()}
          tone={removing() ? "danger" : "plain"}
          disabled={!removing() && !key().trim()}
          confirmLabel={uiText(removing() ? "delete" : "save")}
          onClose={close}
          onConfirm={() => void save()}
        >
          <If when={editor() === "add"}>
            <Field
              label={uiText(isDb() ? "artifactDataPath" : "artifactDataKey")}
              value={key()}
              onChange={key.set}
              placeholder={isDb() ? "notes/first" : uiText("artifactDataKey")}
            />
          </If>
          <If when={!removing()}>
            <Field
              multiline
              label={uiText("artifactDataValue")}
              value={value()}
              onChange={value.set}
              style={{ height: space[64] * 2 }}
            />
          </If>
        </ConfirmDialog>
      </If>
    </>
  );
}
