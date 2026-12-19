import type { AttachmentView } from "@eta/client-contracts";
import type { EtaEditorHandle } from "../../components/eta-editor/editor";
import type { TextPlugin, Uploads } from "../../components/eta-editor";
import {
  attachmentPicturePath,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
} from "@eta/client-contracts";
import { docText } from "@eta/client-contracts/composer-doc";
import { setMeta } from "nsh/base";
import { Picker } from "nsh";
import { uiText } from "../../i18n";
import { isBmp, pastedFile } from "../../components/eta-editor/bmp-to-png";
import {
  refusedFile,
  tooLarge,
} from "../../components/eta-editor/plugins/attachment";
import { showToast } from "../../components/toast";
import { problemText } from "../../services/problem-text";

/**
 * Attachment ids named in a description's Markdown as Multica-style inline images:
 * `![alt](/attachments/<id>)`.
 */
export function attachmentIdsInMarkdown(text: string): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(
    /!\[[^\]]*\]\(\/attachments\/([^)\s]+)\)/g,
  )) {
    const id = decodeURIComponent(match[1] ?? "");
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

/** Whether `src` is a host attachment picture path (`/attachments/<id>`). */
export function attachmentIdOfSrc(src: string): string | undefined {
  try {
    const path = src.includes("://") ? new URL(src).pathname : src;
    const match = /^\/attachments\/([^/]+)$/.exec(path);
    return match ? decodeURIComponent(match[1]!) : undefined;
  } catch {
    return undefined;
  }
}

const isImage = (type: string): boolean => type.startsWith("image/");

/** Alt text safe inside `![…](…)`. */
const altOf = (name: string): string => name.replace(/[[\]]/g, "");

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
  pick: (editor: EtaEditorHandle) => Promise<void>;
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
  function insert(files: File[], editor: EtaEditorHandle): boolean {
    if (options.blocked?.()) {
      return true;
    }
    if (files.some(isBmp)) {
      void Promise.all(
        files.map((file) =>
          pastedFile(file).catch((error: unknown) =>
            refusedFile(file.name, problemText(error)),
          ),
        ),
      ).then((converted) => place(converted, editor));
      return true;
    }
    return place(files, editor);
  }
  function place(files: File[], editor: EtaEditorHandle): boolean {
    let room = MAX_ATTACHMENTS - options.used();
    const parts: string[] = [];
    for (const file of files) {
      if (!isImage(file.type)) {
        showToast({
          title: uiText("attachRefused", { name: file.name }),
          body: uiText("descriptionMarkdownHint"),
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
      const error =
        file.size > MAX_ATTACHMENT_BYTES ? tooLarge(file.name) : undefined;
      if (error) {
        showToast({
          title: uiText("attachRefused", { name: file.name }),
          body: error,
          tone: "red",
        });
        continue;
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
    async pick(editor) {
      if (options.blocked?.()) {
        return;
      }
      const chosen = await Picker.pickFiles({
        multiple: true,
        maxSize: MAX_ATTACHMENT_BYTES,
      });
      // Non-images are refused in `place`: a description only keeps pictures inline.
      insert(
        chosen.map(
          (item) => item.file ?? refusedFile(item.name, tooLarge(item.name)),
        ),
        editor,
      );
      editor.focus();
    },
  };
}
