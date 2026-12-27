import type { EditorHandle } from "../../components/editor/plugin";
import {
  type AttachmentView,
  attachmentPicturePath,
  MAX_ATTACHMENTS,
} from "@yuki/client-contracts";

import type { TextPlugin, Uploads } from "../../components/editor";

import { docText } from "@yuki/client-contracts/composer-doc";
import { setMeta } from "nsh/base";
import { uiText } from "../../i18n";
import { fileInput, refusal } from "../../components/editor/file-input";
import { showToast } from "../../components/toast";
import { attachmentIdOfSrc } from "../../services/pictures";

/**
 * Attachment ids named in a description's Markdown as Multica-style inline images:
 * `![alt](/attachments/<id>)`.
 */
export function attachmentIdsInMarkdown(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(
    /!\[[^\]]*\]\((\/attachments\/[^)\s]+)\)/gu,
  )) {
    const id = attachmentIdOfSrc(match[1] ?? "");
    if (id === undefined || id === "" || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

const isImage = (type: string): boolean => type.startsWith("image/");

/** Alt text safe inside `![…](…)`. */
const altOf = (name: string): string => name.replaceAll(/[[\]]/gu, "");

/**
 * Pasted or picked pictures go into a task's description as Multica-style Markdown images
 * (`![name](/attachments/<id>)`), uploading under that id. Non-images are refused: a description
 * keeps pictures inline in its Markdown, not as file chips beside it.
 */
export function descriptionImages(options: {
  uploads: Uploads;
  /** Known attachments (already on the description, or finished this session). */
  known: () => readonly AttachmentView[];
  remember: (attachment: AttachmentView) => void;
  /** How many images the Markdown already names (read from the live document). */
  used: () => number;
  blocked?: () => boolean;
}): TextPlugin & {
  pick: (editor: EditorHandle) => Promise<void>;
  /** Attachment views the current Markdown still names. */
  ofMarkdown: (text: string) => AttachmentView[];
} {
  const { uploads } = options;
  function ofMarkdown(text: string): AttachmentView[] {
    const known = new Map(
      options.known().map((file) => [file.id, file] as const),
    );
    return attachmentIdsInMarkdown(text).flatMap((id) => {
      const upload = uploads.state(id);
      if (upload?.state === "done") {
        return [upload.attachment];
      }
      const kept = known.get(id);
      return kept ? [kept] : [];
    });
  }
  const { insert, pick } = fileInput(place, options.blocked);
  function place(files: File[], editor: EditorHandle): boolean {
    let room = MAX_ATTACHMENTS - options.used();
    const parts: string[] = [];
    for (const file of files) {
      const error = refusal(file, 0, room);
      if (
        room > 0 &&
        ((error !== undefined && error !== "") || !isImage(file.type))
      ) {
        showToast({
          title: uiText("attachRefused", { name: file.name }),
          body: error ?? uiText("descriptionMarkdownHint"),
          tone: "red",
        });
        continue;
      }
      if (room <= 0) {
        showToast({
          title: uiText("attachmentCountLimit", {
            count: MAX_ATTACHMENTS,
          }),
          tone: "red",
        });
        break;
      }
      const id = crypto.randomUUID();
      uploads.start(id, file);
      options.remember({
        id,
        name: file.name,
        contentType: file.type || "image/png",
        size: file.size,
      });
      parts.push(`![${altOf(file.name)}](${attachmentPicturePath(id)})`);
      room--;
    }
    if (parts.length) {
      const prefix = docText(editor.doc()).trim() ? "\n\n" : "";
      editor.session.run(setMeta("closeHistory$", true));
      editor.session.pasteText(prefix + parts.join("\n\n"));
    }
    return true;
  }
  return {
    name: "descriptionImages",
    ofMarkdown,
    editor: {
      files: insert,
    },
    pick,
  };
}
