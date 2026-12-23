/**
 * Compact chat-timeline Artifact card (`ArtifactCard`).
 *
 * Follows docs/DESIGN.md & lint:client rules:
 * - Neutral `surface`/`canvas` + hairline `border` + linear `"artifact"` icon (NO pastel *Fill).
 * - Action buttons strictly `ghost` or `plain` (NEVER `primary`).
 * - `StatusDot` always paired with visible text.
 */
import type {
  ArtifactSummary,
  MessageArtifactRef,
} from "@yuki/client-contracts";
import { View } from "nsh";
import { Button, colors, focusRing, Icon, Label, row } from "../../components";
import { canHover } from "../../components/menu";
import { hoverFade } from "../../components/motion";
import { StatusDot } from "../../components/status-dot";
import {
  border,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../components/tokens";
import { uiText } from "../../i18n";
import {
  artifactKindLabel,
  downloadArtifactFile,
  type OpenArtifactInput,
} from "../../services/artifacts";
import { canSaveFiles, createFileSaver } from "../../services/file-saver";
import { useHost } from "../../services/host";
import { fileSize } from "../../services/pictures";
import { Badge, Card } from "../../ui";

export function ArtifactCard(props: {
  artifact: MessageArtifactRef;
  streaming?: boolean;
  deleted?: boolean;
  onOpen?: ((input: OpenArtifactInput) => void) | undefined;
}) {
  const host = useHost();
  const c = colors();
  const saver = createFileSaver();

  const liveSummary = (): ArtifactSummary | undefined =>
    host
      .list<ArtifactSummary>("artifacts", "list")
      .find((entry) => entry.id === props.artifact.artifactId);

  const latestVersion = () => liveSummary()?.currentVersion;
  const hasNewer = () => {
    const latest = latestVersion();
    return latest !== undefined && latest > props.artifact.version;
  };
  const canCompare = () =>
    !props.streaming &&
    !props.deleted &&
    props.artifact.version > 1 &&
    host.can("artifacts.diff") &&
    props.onOpen !== undefined;
  const canExport = () =>
    !props.streaming &&
    !props.deleted &&
    canSaveFiles() &&
    host.address() !== null;

  function openPreview(version: number | undefined = props.artifact.version) {
    if (props.deleted || !props.onOpen) return;
    props.onOpen({
      artifactId: props.artifact.artifactId,
      title: props.artifact.title,
      kind: props.artifact.kind,
      version,
      mode: "preview",
    });
  }

  function openCompare() {
    if (props.deleted || !props.onOpen) return;
    props.onOpen({
      artifactId: props.artifact.artifactId,
      title: props.artifact.title,
      kind: props.artifact.kind,
      version: props.artifact.version,
      mode: "diff",
      diffFromVersion: Math.max(1, props.artifact.version - 1),
    });
  }

  function handleExport() {
    void downloadArtifactFile(host, saver, {
      artifactId: props.artifact.artifactId,
      version: props.artifact.version,
      filename: props.artifact.filename || props.artifact.title,
    });
  }

  const metaLine = () => {
    const parts: string[] = [];
    if (props.artifact.summary.trim())
      parts.push(props.artifact.summary.trim());
    if (props.artifact.size > 0) parts.push(fileSize(props.artifact.size));
    return parts.join(" · ");
  };

  return (
    <Card
      testID={`artifact-card-${props.artifact.artifactId}`}
      style={{
        padding: space[12],
        gap: space[8],
        backgroundColor: c().surface,
        borderWidth: border.hair,
        borderColor: c().border,
        borderRadius: radius.lg,
      }}
    >
      <View
        role={props.deleted || !props.onOpen ? undefined : "button"}
        accessibilityLabel={
          props.deleted || !props.onOpen
            ? undefined
            : `${props.artifact.title} ${uiText("artifactVersionTag", { version: props.artifact.version })}`
        }
        onPress={
          props.deleted || !props.onOpen ? undefined : () => openPreview()
        }
        hoverStyle={
          canHover && !props.deleted && props.onOpen
            ? { backgroundColor: c().selectedSoft }
            : undefined
        }
        focusVisibleStyle={
          !props.deleted && props.onOpen ? focusRing(c(), "inset") : undefined
        }
        style={{
          gap: space[4],
          borderRadius: radius.md,
          cursor: !props.deleted && props.onOpen ? "pointer" : "default",
          ...hoverFade(),
        }}
      >
        <View
          style={{ ...row, alignItems: "center", gap: space[8], minWidth: 0 }}
        >
          <Icon
            name="artifact"
            size={icon.md}
            tone={props.deleted ? "faint" : "ink"}
          />
          <Label
            variant="small"
            weight={weight.medium}
            tone={props.deleted ? "muted" : "ink"}
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {props.artifact.title}
          </Label>
          <Badge
            size="caption"
            tone="neutral"
            label={uiText("artifactVersionTag", {
              version: props.artifact.version,
            })}
          />
          <Label variant="caption" tone="muted" lines={1}>
            {artifactKindLabel(props.artifact.kind)}
          </Label>
        </View>

        <If when={props.streaming}>
          <View style={{ ...row, alignItems: "center", gap: space[8] }}>
            <StatusDot color={c().blue} running />
            <Label variant="caption" tone="muted">
              {uiText("artifactGenerating")}
            </Label>
          </View>
        </If>

        <If when={props.deleted}>
          <Label variant="caption" tone="muted">
            {uiText("artifactDeleted")}
          </Label>
        </If>

        <If when={!props.streaming && !props.deleted && metaLine() !== ""}>
          <Label variant="caption" tone="muted" lines={2}>
            {metaLine()}
          </Label>
        </If>
      </View>

      <If when={!props.deleted && !props.streaming}>
        <View
          style={{
            ...row,
            alignItems: "center",
            justifyContent: "space-between",
            gap: space[8],
            flexWrap: "wrap",
          }}
        >
          <View
            style={{ ...row, alignItems: "center", gap: space[8], minWidth: 0 }}
          >
            <If when={hasNewer()}>
              <Button
                label={uiText("artifactNewerVersion", {
                  version: latestVersion() ?? props.artifact.version,
                })}
                tone="ghost"
                size={control.sm}
                labelVariant="caption"
                labelTone="muted"
                onPress={() => openPreview(undefined)}
              />
            </If>
          </View>
          <View style={{ ...row, alignItems: "center", gap: space[4] }}>
            <If when={canCompare()}>
              <Button
                label={uiText("artifactCompareWith", {
                  version: Math.max(1, props.artifact.version - 1),
                })}
                tone="ghost"
                size={control.sm}
                labelVariant="caption"
                onPress={openCompare}
              />
            </If>
            <If when={canExport()}>
              <Button
                label={uiText("artifactExport")}
                icon="download"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                onPress={handleExport}
              />
            </If>
            <If when={props.onOpen !== undefined}>
              <Button
                label={uiText("artifactOpen")}
                icon="external"
                tone="plain"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                onPress={() => openPreview()}
              />
            </If>
          </View>
        </View>
      </If>
      {saver.writer()}
    </Card>
  );
}
