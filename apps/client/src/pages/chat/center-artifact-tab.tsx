/**
 * Central Artifact viewer shell (`ArtifactViewer` + `CenterArtifactTabView`):
 * Coordinates header actions, newer-version banner, export dialogs, and delegates state,
 * renderers, and inline annotation drafting to dedicated cohesive modules.
 */
import type { WorkspaceTarget } from "@yuki/client-contracts";
import { cleanup, Clipboard, signal, View } from "nsh";
import {
  ActionItem,
  ActionMenu,
  Button,
  colors,
  grow,
  Icon,
  Label,
  row,
  Screen as useScreen,
} from "../../components";
import { EmptyState } from "../../components/empty-state";
import { showToast } from "../../components/toast";
import { border, control, icon, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { downloadArtifactFile } from "../../services/artifacts";
import { canSaveFiles, createFileSaver } from "../../services/file-saver";
import {
  Badge,
  ConfirmDialog,
  FieldDialog,
  LayoutSelect,
  Segmented,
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

export function ArtifactViewer(props: ArtifactViewerProps) {
  const c = colors();
  const layout = useScreen();
  const phone = () => layout() === "phone";
  const saver = createFileSaver();
  const s = createArtifactViewerState(props);
  const actionButtonSize = () => (phone() ? control.touch : control.sm);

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
          <If when={!props.compactHeader}>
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
                if (!Number.isFinite(parsed)) return;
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
              <Button
                label={uiText("artifactRefresh")}
                tooltip={uiText("artifactRefresh")}
                icon="refresh"
                iconOnly
                tone="ghost"
                size={actionButtonSize()}
                iconSize={icon.sm}
                onPress={() => s.webReload.update((n) => n + 1)}
              />
            </If>

            <ActionMenu label={uiText("artifactMoreActions")}>
              <If
                when={s.textData()?.text !== undefined && !s.textData()?.binary}
              >
                <ActionItem
                  label={uiText("artifactCopy")}
                  onSelect={() => {
                    void Clipboard.writeText(s.textData()?.text ?? "")
                      .then(() => showToast({ title: uiText("copied") }))
                      .catch(() => {});
                  }}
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
                    s.detail()?.pinned ? "artifactUnpin" : "artifactPin",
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
              <If when={s.canResetKv()}>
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
              onPress={() => s.pinnedVersion.set(undefined)}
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
            <ArtifactSourceView state={s} />
          </If>
          <If when={s.mode() === "preview"}>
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
          onClose={() => s.exportOpen.set(false)}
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
            onClose={() => s.exportOverwritePath.set(undefined)}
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
}) {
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
      onDeleted={() => props.controller.remove(props.tab.id)}
      onDraftPrompt={props.onDraftPrompt}
    />
  );
}
