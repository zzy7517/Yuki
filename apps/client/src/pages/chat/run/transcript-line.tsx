import type {
  AttachmentView,
  LogBlock,
  RunImage,
  SessionImage,
} from "@eta/client-contracts";
import type { Signal } from "nsh";
import type { ShownPicture } from "../../../components/picture-cards";
import { fileSize } from "@eta/client-contracts/composer-draft";
import { fullOutputOf } from "@eta/client-contracts/tool-shape";
import { computed, signal, View } from "nsh";
import { Caption, colors, Label, Markdown, row } from "../../../components";
import { SavedFileChip } from "../../../components/eta-editor/plugins/attachment";
import { PictureCards, PictureChip } from "../../../components/picture-cards";
import { Lightbox } from "../../../components/picture-viewer";
import { space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { PictureModes } from "../../../services/picture-mode";
import { isPicture, useAttachmentPictures } from "../../../services/pictures";
import { ToolTraceStep } from "./tool-trace-step";
import { ToolInput, ToolOutput } from "./tool-code";

export function TranscriptLine(props: {
  session: string;
  block: LogBlock;
  senderLabel?: string;
  attachments?: AttachmentView[];
  firstTool: boolean;
  afterTool: boolean;
  phone: boolean;
  selected: boolean;
  opened: boolean;
  onToggle: () => void;
}) {
  const c = colors();
  const tool = ():
    | {
        type: "tool";
        id: string;
        name: string;
        input: unknown;
        output?: string | undefined;
        images?: RunImage[] | undefined;
        details?: unknown;
        status: "running" | "completed" | "failed";
      }
    | undefined => (props.block.type === "tool" ? props.block : undefined);
  const images = (): RunImage[] =>
    props.block.type === "tool" || props.block.type === "user"
      ? (props.block.images ?? [])
      : [];
  const output = (): string | undefined => {
    const entry = tool();
    return entry && (fullOutputOf(entry) ?? entry.output);
  };
  return (
    <If
      when={tool()}
      else={
        <View
          style={{
            paddingTop: props.afterTool
              ? props.phone
                ? space[32]
                : space[12]
              : space[4],
            paddingBottom: space[4],
            backgroundColor: props.selected ? c().selected : c().canvas,
          }}
        >
          <If when={props.block.type === "error"}>
            <Label variant="small" tone="red">
              {props.block.type === "error"
                ? [
                    props.block.aborted
                      ? uiText("runStopped")
                      : uiText("runFailed"),
                    props.block.text,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : ""}
            </Label>
          </If>
          <If
            when={
              props.block.type === "thinking" ||
              props.block.type === "summary" ||
              props.block.type === "user"
            }
          >
            <Caption
              text={
                props.block.type === "thinking"
                  ? uiText("runThinking")
                  : props.block.type === "user"
                    ? (props.senderLabel ?? uiText("runUser"))
                    : uiText("runSummary")
              }
            />
          </If>
          <If when={props.block.type !== "error"}>
            <Markdown
              value={
                props.block.type !== "error" && props.block.type !== "tool"
                  ? props.block.text
                  : ""
              }
            />
          </If>
          <If when={images().length}>
            <TranscriptImages session={props.session} images={images} />
          </If>
          <If when={props.block.type === "user" && props.attachments?.length}>
            <TranscriptAttachments
              attachments={() => props.attachments ?? []}
            />
          </If>
        </View>
      }
    >
      {(entry) => (
        <View
          style={{
            borderTopWidth: props.firstTool ? 1 : 0,
            borderLeftWidth: 1,
            borderRightWidth: 1,
            borderBottomWidth: 1,
            borderColor: c().border,
          }}
        >
          <ToolTraceStep
            tool={entry()}
            expanded={props.opened}
            selected={props.selected}
            onToggle={props.onToggle}
          />
          <If when={props.opened}>
            <View
              style={{
                padding: space[12],
                gap: space[4],
                backgroundColor: c().surface,
              }}
            >
              <If when={entry().input !== undefined}>
                <Caption text={uiText("runInput")} />
                <ToolInput name={entry().name} input={entry().input} />
              </If>
              <If when={output()}>
                <Caption text={uiText("runOutput")} />
                <ToolOutput text={String(output())} />
              </If>
              <If when={images().length}>
                <TranscriptImages session={props.session} images={images} />
              </If>
              <If
                when={
                  entry().input === undefined && !output() && !images().length
                }
              >
                <Label variant="caption" tone="muted">
                  {uiText("noRunDetails")}
                </Label>
              </If>
            </View>
          </If>
        </View>
      )}
    </If>
  );
}

type RunPictureState = Signal<{ src?: string; failed?: boolean }>;

// The pictures runs carried, as `data:` URLs by session, entry and index: those the view left out
// are fetched once (`sessions.image`) and kept, so the preview and the lightbox show them at once.
const runPictures = new Map<string, RunPictureState>();

function runPicture(
  session: string,
  image: RunImage,
): { key: string; state: RunPictureState } {
  const key = `${session}:${image.entryId}:${image.index}`;
  let state = runPictures.get(key);
  if (!state) {
    state = signal<{ src?: string; failed?: boolean }>(
      image.data ? { src: `data:${image.mimeType};base64,${image.data}` } : {},
    );
    runPictures.set(key, state);
  }
  return { key, state };
}

/** The kind and size of a picture, as a caption: "PNG · 84 KB". */
function sizeLabel(image: RunImage): string {
  const kind = image.mimeType.replace(/^image\//, "").toUpperCase();
  const bytes = image.bytes ?? Math.floor((image.data.length * 3) / 4);
  if (bytes <= 0) {
    return kind;
  }
  const size =
    bytes >= 1024 * 1024
      ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
      : `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${kind} · ${size}`;
}

/**
 * The pictures a step carried (a screenshot a tool read back, an image the user attached), as
 * Settings › Appearance › Images in messages says: compact, a chip each ("Screenshot 1 · PNG ·
 * 84 KB") whose thumbnail shows when the pointer rests on it (desktops); expanded, 180-wide cards.
 * A press opens it over the window, where the others of the step are a swipe or an arrow key away.
 */
function TranscriptImages(props: {
  session: string;
  images: () => RunImage[];
}) {
  const host = useHost();
  const modes = PictureModes();
  const open = signal<number>();
  const asked = new Set<string>();
  const pictures = computed(() =>
    props.images().map((image, index): ShownPicture & { detail: string } => {
      const { key, state } = runPicture(props.session, image);
      return {
        key,
        name: uiText("screenshotNamed", { index: index + 1 }),
        detail: sizeLabel(image),
        caption: sizeLabel(image),
        src: () => state().src,
        failed: () => state().failed === true,
        // Asked for once it is drawn, once each.
        load() {
          if (state().src || asked.has(key) || host.state().status !== "open") {
            return;
          }
          asked.add(key);
          void host
            .call<SessionImage>("sessions", "image", {
              session: props.session,
              entryId: image.entryId,
              index: image.index,
            })
            .then(
              (found) => {
                if (found.data) {
                  state.set({
                    src: `data:${image.mimeType};base64,${found.data}`,
                  });
                } else {
                  state.set({ failed: true });
                }
              },
              () => {
                asked.delete(key);
                state.set({ failed: true });
              },
            );
        },
      };
    }),
  );
  const openAt = (key: string): void =>
    open.set(pictures().findIndex((other) => other.key === key));
  return (
    <>
      <If
        when={modes.mode() === "expanded"}
        else={
          <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
            <Each of={pictures()} key={(picture) => picture.key}>
              {(picture) => (
                <PictureChip
                  picture={picture()}
                  detail={picture().detail}
                  label={uiText("openImage", {
                    index: pictures().indexOf(picture()) + 1,
                    count: pictures().length,
                  })}
                  onOpen={() => openAt(picture().key)}
                />
              )}
            </Each>
          </View>
        }
      >
        <PictureCards pictures={pictures()} onOpen={openAt} />
      </If>
      <Lightbox pictures={pictures} index={open} onIndex={open.set} />
    </>
  );
}

/** Attachments carried by a saved steered insert when the live session transcript is no longer held. */
function TranscriptAttachments(props: { attachments: () => AttachmentView[] }) {
  const modes = PictureModes();
  const pictureOf = useAttachmentPictures();
  const open = signal<number>();
  const pictures = computed(() =>
    props
      .attachments()
      .filter((file) => isPicture(file))
      .map(
        (file): ShownPicture => ({
          name: file.name,
          ...pictureOf(file),
          caption: `${file.name} · ${fileSize(file.size)}`,
        }),
      ),
  );
  const others = computed(() =>
    props.attachments().filter((file) => !isPicture(file)),
  );
  const openAt = (key: string): void =>
    open.set(pictures().findIndex((other) => other.key === key));
  return (
    <>
      <If when={modes.mode() === "expanded" && pictures().length > 0}>
        <PictureCards pictures={pictures()} onOpen={openAt} />
      </If>
      <If
        when={
          (modes.mode() !== "expanded" && pictures().length > 0) ||
          others().length > 0
        }
      >
        <View
          style={{
            ...row,
            flexWrap: "wrap",
            gap: space[4],
            paddingTop: space[4],
          }}
        >
          <If when={modes.mode() !== "expanded"}>
            <Each of={pictures()} key={(picture) => picture.key}>
              {(picture) => (
                <PictureChip
                  picture={picture()}
                  onOpen={() => openAt(picture().key)}
                />
              )}
            </Each>
          </If>
          <Each of={others()} key={(file) => file.id}>
            {(file) => <SavedFileChip file={file()} />}
          </Each>
        </View>
      </If>
      <Lightbox pictures={pictures} index={open} onIndex={open.set} />
    </>
  );
}
