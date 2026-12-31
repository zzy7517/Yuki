/**
 * Artifact body renderers: Diff, Source, and Preview modes (Markdown, HTML, Mermaid, SVG,
 * Image, plain text File, and Binary metadata card).
 */
import type { ArtifactReadTextResult } from "@yuki/client-contracts";
import { cleanup, computed, effect, signal, Scroll, View, type JSX } from "nsh";
import { Markdown } from "../../components";
import { EmptyState } from "../../components/empty-state";
import { MermaidBlock } from "../../components/mermaid";
import { Lightbox, PictureStage } from "../../components/picture-viewer";
import { FullscreenImage } from "../../ui/image-viewer";

import { uiText } from "../../i18n";
import { downloadArtifactFile } from "../../services/artifacts";
import { canSaveFiles, type createFileSaver } from "../../services/file-saver";
import { relativeTime } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { problemText } from "../../services/problem-text";
import {
  Card,
  LayoutSelect,
  Segmented,
  Tabs,
  Button,
  colors,
  focusRing,
  grow,
  Label,
  row,
  Selectable,
  SmoothScroll,
  border,
  control,
  icon,
  radius,
  space,
} from "../../ui";
import type { ArtifactViewerState } from "./artifact-viewer-state";
import { ArtifactWebViewFrame } from "./widgets/artifact-webview-frame";
import type { SvgBackgroundMode } from "./widgets/artifact-webview";
import { WorkspaceDiff } from "./workspace-diff";

const lineNumberWidth = space[32];
const metaLabelWidth = 96;

export function ArtifactDiffView(props: {
  state: ArtifactViewerState;
  active?: () => boolean;
}): JSX.Element {
  const c = colors();
  const s = props.state;
  return (
    <View style={{ ...grow, minHeight: 0 }}>
      <View
        style={{
          ...row,
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[12],
          paddingVertical: space[4],
          borderBottomWidth: border.hair,
          borderColor: c().border,
          backgroundColor: c().surface,
          flexShrink: 0,
        }}
      >
        <Label variant="caption" tone="muted">
          {uiText("artifactDiffFrom")}
        </Label>
        <LayoutSelect
          accessibilityLabel={uiText("artifactDiffFrom")}
          items={s.versionItems()}
          value={String(s.effectiveDiffFrom())}
          onChange={({ value }) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) {
              s.diffFrom.set(parsed);
            }
          }}
        />
        <Label variant="caption" tone="muted">
          {uiText("artifactDiffTo")}
        </Label>
        <LayoutSelect
          accessibilityLabel={uiText("artifactDiffTo")}
          items={s.versionItems()}
          value={String(s.activeVersion())}
          onChange={({ value }) => {
            const parsed = Number(value);
            if (Number.isFinite(parsed)) {
              s.pinnedVersion.set(
                parsed === s.latestVersion() ? undefined : parsed,
              );
            }
          }}
        />
      </View>
      <If when={s.effectiveDiffFrom() === s.activeVersion()}>
        <View style={{ padding: space[16] }}>
          <Label variant="small" tone="muted">
            {uiText("artifactDiffSameVersion")}
          </Label>
        </View>
      </If>
      <If
        when={
          s.effectiveDiffFrom() !== s.activeVersion() &&
          (s.diffLoading() || s.diffError() !== "")
        }
      >
        <EmptyState
          size="page"
          status={s.diffError() !== "" ? "error" : "loading"}
          loading={uiText("artifactLoading")}
          error={{
            title: uiText("artifactDiffFailed"),
            description: s.diffError(),
            retry: () =>
              void s.loadDiff(s.effectiveDiffFrom(), s.activeVersion()),
            retrying: s.diffLoading(),
          }}
          empty={{ title: uiText("artifactDiffEmpty") }}
        />
      </If>
      <If
        when={
          s.effectiveDiffFrom() !== s.activeVersion() &&
          !s.diffLoading() &&
          s.diffError() === "" &&
          s.diffData() !== undefined
        }
      >
        <WorkspaceDiff
          view={s.diffData()!}
          state={s.diffState}
          active={props.active}
        />
      </If>
    </View>
  );
}

export function ArtifactSourceView(props: {
  state: ArtifactViewerState;
  onText: (text: string | undefined) => void;
}): JSX.Element {
  const s = props.state;
  const selected = signal("");
  const available = computed(() =>
    s.host.can("artifacts.readSource")
      ? (s.activeVersionEntry()?.files ?? [])
      : [],
  );
  const path = computed(() =>
    available().some((file) => file.path === selected()) ? selected() : "",
  );
  const source = signal<ArtifactReadTextResult | undefined>();
  const error = signal("");
  let seq = 0;
  effect(() => {
    const current = path() ? source() : s.textData();
    props.onText(current?.binary === true ? undefined : current?.text);
  });
  cleanup(() => {
    props.onText(undefined);
    seq++;
  });
  effect(() => {
    const current = ++seq;
    const file = path();
    source.set(undefined);
    error.set("");
    if (!file) {
      return;
    }
    const v = s.activeVersionEntry();
    if (!v || !s.host.can("artifacts.readSource")) {
      return;
    }
    void s.host
      .call("artifacts", "readSource", {
        artifactId: v.artifactId,
        version: v.version,
        path: file,
      })
      .then((result) => {
        if (seq === current) {
          source.set(result);
        }
      })
      .catch((reason) => {
        if (seq === current) {
          error.set(problemText(reason));
        }
      });
  });
  return (
    <>
      <If when={available().length > 0}>
        <Scroll horizontal style={{ height: space[40], flexShrink: 0 }}>
          <Tabs
            value={path()}
            options={[
              { value: "", label: s.filename() },
              ...available().map((file) => ({
                value: file.path,
                label: file.path,
              })),
            ]}
            onChange={selected.set}
          />
        </Scroll>
      </If>
      <If
        when={path() === ""}
        else={
          <SmoothScroll style={grow}>
            <View style={{ padding: space[12] }}>
              <If
                when={source() !== undefined}
                else={
                  <Label tone={error() ? "red" : "muted"}>
                    {error() || uiText("artifactLoading")}
                  </Label>
                }
              >
                <If
                  when={source()?.binary !== true}
                  else={
                    <Label tone="muted">{uiText("artifactBinaryNotice")}</Label>
                  }
                >
                  <Selectable>
                    <Label mono variant="small">
                      {source()?.text ?? ""}
                    </Label>
                  </Selectable>
                </If>
              </If>
            </View>
          </SmoothScroll>
        }
      >
        <EntrySource state={s} />
      </If>
    </>
  );
}

function EntrySource(props: { state: ArtifactViewerState }): JSX.Element {
  const c = colors();
  const s = props.state;
  return (
    <If
      when={s.textData() !== undefined && s.textError() === ""}
      else={
        <EmptyState
          size="page"
          status={s.textError() !== "" ? "error" : "loading"}
          loading={uiText("artifactLoading")}
          error={{
            title: uiText("artifactLoadFailed"),
            description: s.textError(),
            retry: () => void s.loadText(s.activeVersion(), true),
            retrying: s.textLoading(),
          }}
          empty={{ title: uiText("artifactEmptyTitle") }}
        />
      }
    >
      <If
        when={s.textData()?.binary !== true}
        else={
          <View style={{ padding: space[16] }}>
            <Label variant="small" tone="muted">
              {uiText("artifactBinaryNotice")}
            </Label>
          </View>
        }
      >
        <SmoothScroll style={grow}>
          <View style={{ paddingVertical: space[8] }}>
            <Each of={s.sourceLines()} key={(_line, idx) => String(idx)}>
              {(line, index) => {
                const lineNo = (): number => index() + 1;
                const selected = (): boolean => {
                  const draft = s.annotation();
                  return (
                    draft !== undefined &&
                    draft.annotatedVersion === s.activeVersion() &&
                    lineNo() >= draft.startLine &&
                    lineNo() <= draft.endLine
                  );
                };
                return (
                  <View
                    testID={`artifact-source-line-${lineNo()}`}
                    style={{
                      ...row,
                      alignItems: "baseline",
                      gap: space[8],
                      paddingHorizontal: space[12],
                      minHeight: space[20],
                      backgroundColor: selected() ? c().selected : undefined,
                    }}
                  >
                    <View
                      role="button"
                      testID={`artifact-source-annotate-${lineNo()}`}
                      accessibilityLabel={uiText("artifactAnnotateLine", {
                        line: lineNo(),
                      })}
                      accessibilityState={{ selected: selected() }}
                      onPress={() => {
                        s.pickSourceLine(lineNo(), s.sourceLines());
                      }}
                      hoverStyle={{ backgroundColor: c().selectedSoft }}
                      focusVisibleStyle={focusRing(c(), "inset")}
                      style={{
                        width: lineNumberWidth,
                        alignItems: "flex-end",
                        flexShrink: 0,
                        cursor: "pointer",
                      }}
                    >
                      <Label
                        variant="caption"
                        mono
                        tone={selected() ? "ink" : "faint"}
                      >
                        {String(lineNo())}
                      </Label>
                    </View>
                    <Selectable style={{ flex: 1, minWidth: 0 }}>
                      <Label variant="small" mono>
                        {line() || " "}
                      </Label>
                    </Selectable>
                  </View>
                );
              }}
            </Each>
          </View>
        </SmoothScroll>
      </If>
    </If>
  );
}

export function ArtifactPreviewView(props: {
  artifactId: string;
  state: ArtifactViewerState;
  phone: () => boolean;
  saver: ReturnType<typeof createFileSaver>;
  active?: () => boolean;
  onDraftPrompt?: (text: string) => void;
}): JSX.Element {
  const c = colors();
  const s = props.state;
  const controlSize = (): 24 | 44 =>
    props.phone() ? control.touch : control.sm;
  return (
    <>
      {/* IMAGE */}
      <If when={s.kind() === "image"}>
        <View style={{ ...grow, minHeight: 0 }}>
          <View
            style={{
              ...row,
              alignItems: "center",
              justifyContent: "flex-end",
              gap: space[4],
              paddingHorizontal: space[12],
              paddingVertical: space[4],
              borderBottomWidth: border.hair,
              borderColor: c().border,
              backgroundColor: c().surface,
              flexShrink: 0,
            }}
          >
            <Button
              label={uiText(
                s.imageActual() ? "artifactImageFit" : "artifactImageActual",
              )}
              tone="ghost"
              size={controlSize()}
              labelVariant="caption"
              onPress={() => {
                s.imageActual.update((was) => !was);
              }}
            />
            <Button
              label={uiText("artifactImageFullscreen")}
              icon="external"
              tone="ghost"
              size={controlSize()}
              iconSize={icon.sm}
              labelVariant="caption"
              onPress={() => {
                s.lightboxIndex.set(0);
              }}
            />
          </View>
          <View
            style={{
              ...grow,
              minHeight: 0,
              backgroundColor: c().surface,
            }}
          >
            <PictureStage
              picture={s.picture}
              actual={s.imageActual}
              onToggleActual={() => {
                s.imageActual.update((was) => !was);
              }}
              testID="artifact-image-stage"
            />
          </View>
          <If when={s.lightboxIndex() !== undefined}>
            <If
              when={s.picture().src()}
              else={
                <Lightbox
                  pictures={() => [s.picture()]}
                  index={s.lightboxIndex}
                  onIndex={(index) => {
                    s.lightboxIndex.set(index);
                  }}
                />
              }
            >
              {(src) => (
                <FullscreenImage
                  src={src()}
                  caption={s.picture().caption}
                  onClose={() => {
                    s.lightboxIndex.set(undefined);
                  }}
                />
              )}
            </If>
          </If>
        </View>
      </If>

      {/* TEXT-BASED KINDS */}
      <If when={s.kind() !== "image"}>
        <If
          when={s.textData() !== undefined && s.textError() === ""}
          else={
            <EmptyState
              size="page"
              status={s.textError() !== "" ? "error" : "loading"}
              loading={uiText("artifactLoading")}
              error={{
                title: uiText("artifactLoadFailed"),
                description: s.textError(),
                retry: () => void s.loadText(s.activeVersion(), true),
                retrying: s.textLoading(),
              }}
              empty={{ title: uiText("artifactEmptyTitle") }}
            />
          }
        >
          {/* MARKDOWN */}
          <If when={s.kind() === "markdown"}>
            <SmoothScroll style={grow}>
              <View
                testID="artifact-markdown-preview"
                style={{
                  padding: space[16],
                  gap: space[12],
                }}
              >
                <Each
                  of={s.markdownBlocks()}
                  key={(block) => `${block.index}:${block.startLine}`}
                >
                  {(block) => {
                    const selected = (): boolean => {
                      const draft = s.annotation();
                      return (
                        draft !== undefined &&
                        draft.annotatedVersion === s.activeVersion() &&
                        draft.startLine <= block().endLine &&
                        draft.endLine >= block().startLine
                      );
                    };
                    return (
                      <View
                        testID={`artifact-md-block-${block().index}`}
                        style={{
                          ...row,
                          alignItems: "flex-start",
                          gap: space[8],
                          padding: space[8],
                          borderRadius: radius.md,
                          borderLeftWidth: selected() ? border.thick : 0,
                          borderColor: c().ink,
                          backgroundColor: selected()
                            ? c().selectedSoft
                            : undefined,
                        }}
                      >
                        <View style={{ flex: 1, minWidth: 0 }}>
                          <Markdown value={block().text} />
                        </View>
                        <Button
                          label={uiText("artifactAnnotateBlock", {
                            start: block().startLine,
                            end: block().endLine,
                          })}
                          tooltip={uiText("artifactAnnotate")}
                          icon="chat"
                          iconOnly
                          tone="ghost"
                          size={controlSize()}
                          iconSize={icon.sm}
                          iconTestID={`artifact-md-annotate-${block().index}`}
                          onPress={() => {
                            s.openRangeAnnotation(
                              block().startLine,
                              block().endLine,
                              block().text,
                            );
                          }}
                        />
                      </View>
                    );
                  }}
                </Each>
              </View>
            </SmoothScroll>
          </If>

          {/* HTML */}
          <If when={s.kind() === "html"}>
            <ArtifactWebViewFrame
              artifactId={props.artifactId}
              title={s.title()}
              mode="html"
              version={() => s.textData()?.version ?? s.activeVersion()}
              annotating={s.annotating}
              onAnchor={s.pickAnchor}
              code={() => s.textData()?.text ?? ""}
              active={props.active}
              reloadKey={s.webReload}
              onDraft={props.onDraftPrompt}
            />
          </If>

          {/* MERMAID */}
          <If when={s.kind() === "mermaid"}>
            <SmoothScroll style={grow}>
              <View style={{ padding: space[16] }}>
                <MermaidBlock code={s.textData()?.text ?? ""} />
              </View>
            </SmoothScroll>
          </If>

          {/* SVG */}
          <If when={s.kind() === "svg"}>
            <View style={{ ...grow, minHeight: 0 }}>
              <View
                style={{
                  ...row,
                  alignItems: "center",
                  justifyContent: "flex-end",
                  gap: space[8],
                  paddingHorizontal: space[12],
                  paddingVertical: space[4],
                  borderBottomWidth: border.hair,
                  borderColor: c().border,
                  backgroundColor: c().surface,
                  flexShrink: 0,
                }}
              >
                <Segmented<SvgBackgroundMode>
                  choice
                  value={s.svgBg()}
                  height={controlSize()}
                  options={[
                    { value: "light", label: uiText("artifactSvgBgLight") },
                    { value: "dark", label: uiText("artifactSvgBgDark") },
                    { value: "checker", label: uiText("artifactSvgBgChecker") },
                  ]}
                  onChange={s.svgBg.set}
                />
              </View>
              <ArtifactWebViewFrame
                artifactId={props.artifactId}
                title={s.title()}
                mode="svg"
                code={() => s.textData()?.text ?? ""}
                svgBackground={s.svgBg}
                active={props.active}
                reloadKey={s.webReload}
              />
            </View>
          </If>

          {/* FILE */}
          <If when={s.kind() === "file"}>
            <If
              when={s.textData()?.binary}
              else={
                <SmoothScroll style={grow}>
                  <Scroll horizontal contentStyle={{ padding: space[12] }}>
                    <Selectable>
                      <Label variant="small" mono>
                        {s.textData()?.text ?? ""}
                      </Label>
                    </Selectable>
                  </Scroll>
                </SmoothScroll>
              }
            >
              <SmoothScroll style={grow}>
                <View style={{ padding: space[16], gap: space[12] }}>
                  <Card
                    style={{
                      padding: space[16],
                      gap: space[12],
                      backgroundColor: c().surface,
                      borderWidth: border.hair,
                      borderColor: c().border,
                      borderRadius: radius.lg,
                    }}
                  >
                    <Label variant="small" tone="muted">
                      {uiText("artifactBinaryNotice")}
                    </Label>
                    <MetaRow
                      label={uiText("artifactMetaFilename")}
                      value={s.filename()}
                      mono
                    />
                    <MetaRow
                      label={uiText("artifactMetaType")}
                      value={
                        s.activeVersionEntry()?.contentType ??
                        s.detail()?.contentType ??
                        ""
                      }
                      mono
                    />
                    <MetaRow
                      label={uiText("artifactMetaSize")}
                      value={fileSize(
                        s.activeVersionEntry()?.size ?? s.detail()?.size ?? 0,
                      )}
                      mono
                    />
                    <MetaRow
                      label={uiText("artifactMetaHash")}
                      value={(
                        s.activeVersionEntry()?.sha256 ??
                        s.detail()?.sha256 ??
                        ""
                      ).slice(0, 16)}
                      mono
                    />
                    <MetaRow
                      label={uiText("artifactMetaUpdated")}
                      value={relativeTime(
                        s.activeVersionEntry()?.createdAt ??
                          s.detail()?.updatedAt ??
                          0,
                      )}
                    />
                    <If when={Boolean(s.activeVersionEntry()?.sourcePath)}>
                      <MetaRow
                        label={uiText("artifactMetaSource")}
                        value={s.activeVersionEntry()?.sourcePath ?? ""}
                        mono
                      />
                    </If>
                    <View style={{ ...row, gap: space[8] }}>
                      <If when={canSaveFiles()}>
                        <Button
                          label={uiText("artifactDownload")}
                          icon="download"
                          tone="plain"
                          size={props.phone() ? control.touch : control.md}
                          onPress={() =>
                            void downloadArtifactFile(s.host, props.saver, {
                              artifactId: props.artifactId,
                              version: s.activeVersion(),
                              filename: s.filename(),
                              contentType: s.activeVersionEntry()?.contentType,
                            })
                          }
                        />
                      </If>
                    </View>
                  </Card>
                </View>
              </SmoothScroll>
            </If>
          </If>
        </If>
      </If>
    </>
  );
}

function MetaRow(props: {
  label: string;
  value: string;
  mono?: boolean;
}): JSX.Element {
  return (
    <View style={{ ...row, alignItems: "baseline", gap: space[8] }}>
      <Label
        variant="caption"
        tone="muted"
        style={{ width: metaLabelWidth, flexShrink: 0 }}
      >
        {props.label}
      </Label>
      <Selectable style={{ flex: 1, minWidth: 0 }}>
        <Label variant="small" mono={props.mono} lines={2}>
          {props.value}
        </Label>
      </Selectable>
    </View>
  );
}
