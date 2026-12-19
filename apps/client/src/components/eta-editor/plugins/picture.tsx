import type { TextViewInline } from "nsh/base";
import type { ShownPicture } from "../../picture-cards";
import type { ShownPart, TextPlugin } from "../plugin";
import { isPictureType } from "@eta/client-contracts";
import { DOC_NODES } from "@eta/client-contracts/composer-doc";
import { fileSize } from "@eta/client-contracts/composer-draft";
import { computed, signal, View } from "nsh";
import { uiText } from "../../../i18n";
import { Host } from "../../../services/host";
import { PictureModes } from "../../../services/picture-mode";
import { useAttachmentPictures } from "../../../services/pictures";
import { PictureCards, PictureChip } from "../../picture-cards";
import { Lightbox } from "../../picture-viewer";
import { row } from "../../theme";
import { space } from "../../tokens";
import { SavedFileChip } from "./attachment";
import { someInline, swapInline } from "../view-source";

/** A Markdown image whose `src` is a host attachment (`/attachments/<id>`). */
function attachmentIdOfSrc(src: string): string | undefined {
  try {
    const path = src.includes("://") ? new URL(src).pathname : src;
    const match = /^\/attachments\/([^/]+)$/.exec(path);
    return match ? decodeURIComponent(match[1]!) : undefined;
  } catch {
    return undefined;
  }
}

/** A file standing in the shown text, picture or not. */
function attachmentOf(
  node: TextViewInline,
): { id: string; name: string; contentType: string; size: number } | undefined {
  if (node.type !== "custom" || node.name !== DOC_NODES.file) {
    return undefined;
  }
  const file = node.attributes ?? {};
  return {
    id: String(file.id ?? ""),
    name: String(file.name ?? ""),
    contentType: String(file.contentType ?? ""),
    size: Number(file.size ?? 0),
  };
}

type RowItem =
  | { kind: "picture"; picture: ShownPicture }
  | {
      kind: "file";
      file: { id: string; name: string; contentType: string; size: number };
    };

/**
 * Pictures and files where a text is shown. Compact (the default) puts every chip in one
 * wrapping row under the text, in the order they were sent: an inline chip is drawn on top of
 * the next one, so a press lands on whichever is painted last. Expanded keeps picture cards
 * under the text and leaves a file that is not a picture in the line. A press opens the viewer,
 * which walks through all of the text's pictures. Only shown text follows the setting: an
 * editor shows chips.
 */
export function pictures(): TextPlugin {
  return { name: "pictures", view: { shown: shownPictures } };
}

function shownPictures(): ShownPart {
  const modes = PictureModes();
  const host = Host();
  const ofFile = host ? useAttachmentPictures() : undefined;
  const expanded = (): boolean => modes.mode() === "expanded";
  const opened = signal<number>();
  // One picture per key, so a chip, a card and the viewer read the same one.
  const known = new Map<string, ShownPicture>();
  function pictureOf(node: TextViewInline): ShownPicture | undefined {
    if (node.type === "image") {
      // Multica-style description pictures: `![…](/attachments/<id>)` loads with the host token.
      const attachmentId = attachmentIdOfSrc(node.src);
      if (attachmentId && ofFile) {
        let picture = known.get(attachmentId);
        if (!picture) {
          const name = node.alt || node.title || uiText("pictureUnnamed");
          picture = {
            name,
            ...ofFile({ id: attachmentId, name, size: 0 }),
            caption: name,
          };
          known.set(attachmentId, picture);
        }
        return picture;
      }
      const key = `image:${node.src}`;
      let picture = known.get(key);
      if (!picture) {
        const name = node.alt || node.title || uiText("pictureUnnamed");
        const src = node.src;
        picture = {
          key,
          name,
          caption: name,
          src: (): string => src,
          failed: (): false => false,
          load: (): void => {},
        };
        known.set(key, picture);
      }
      return picture;
    }
    if (node.type !== "custom" || node.name !== DOC_NODES.file) {
      return undefined;
    }
    const file = node.attributes ?? {};
    if (!isPictureType(file.contentType)) {
      return undefined;
    }
    const key = file.id ?? "";
    let picture = known.get(key);
    if (!picture) {
      const named = {
        id: key,
        name: file.name ?? "",
        size: Number(file.size ?? 0),
      };
      picture = {
        key,
        name: named.name,
        src: (): undefined => undefined,
        failed: (): false => false,
        load: (): void => {},
        ...ofFile?.(named),
        caption: `${named.name} · ${fileSize(named.size)}`,
      };
      known.set(key, picture);
    }
    return picture;
  }
  let all: () => ShownPicture[] = () => [];
  const open = (key: string): void => {
    const at = all().findIndex((picture) => picture.key === key);
    if (at >= 0) {
      opened.set(at);
    }
  };
  /** A file that is not a picture, taken out of the line only while chips sit under the text. */
  const plainFile = (
    node: TextViewInline,
  ):
    | { id: string; name: string; contentType: string; size: number }
    | undefined => {
    const file = attachmentOf(node);
    return file && !isPictureType(file.contentType) ? file : undefined;
  };
  /** Whether this node leaves the line: every picture does, and in compact a file does too. */
  const leaves = (node: TextViewInline): boolean =>
    !!pictureOf(node) || (!expanded() && !!plainFile(node));
  return {
    // A Markdown image, or any file the text carried: compact lays the files in one row.
    touches: ({ markdown, stands }) =>
      markdown.includes("![") ||
      stands.some((stand) => stand.type === DOC_NODES.file),
    document: (document) =>
      !someInline(document, (node) => leaves(node))
        ? document
        : swapInline(document, (node) => (leaves(node) ? [] : undefined)),
    after(read) {
      const list = computed(() => {
        const out: ShownPicture[] = [];
        someInline(read(), (node) => {
          const picture = pictureOf(node);
          if (picture && !out.includes(picture)) {
            out.push(picture);
          }
        });
        return out;
      });
      const row = computed(() => {
        if (expanded()) {
          return [];
        }
        const out: RowItem[] = [];
        someInline(read(), (node) => {
          const picture = pictureOf(node);
          if (picture) {
            if (
              !out.some(
                (item) => item.kind === "picture" && item.picture === picture,
              )
            ) {
              out.push({ kind: "picture", picture });
            }
            return;
          }
          const file = plainFile(node);
          if (file) {
            out.push({ kind: "file", file });
          }
        });
        return out;
      });
      all = list;
      return (
        <>
          <If when={expanded() && list().length > 0}>
            <PictureCards pictures={list()} onOpen={open} />
          </If>
          <If when={row().length > 0}>
            <View
              style={{
                ...row,
                flexWrap: "wrap",
                alignItems: "flex-start",
                gap: space[8],
                paddingTop: space[8],
                width: "100%",
              }}
            >
              <Each
                of={row()}
                key={(item) =>
                  item.kind === "picture" ? item.picture.key : item.file.id
                }
              >
                {(item) => {
                  const current = item();
                  return current.kind === "picture" ? (
                    <PictureChip
                      picture={current.picture}
                      onOpen={() => open(current.picture.key)}
                    />
                  ) : (
                    <SavedFileChip file={current.file} />
                  );
                }}
              </Each>
            </View>
          </If>
          <If when={list().length > 0}>
            <Lightbox pictures={list} index={opened} onIndex={opened.set} />
          </If>
        </>
      );
    },
  };
}
