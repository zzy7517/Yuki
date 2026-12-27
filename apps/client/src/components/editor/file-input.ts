import type { EditorHandle } from "./plugin";

import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "@yuki/client-contracts";
import { Picker } from "nsh";
import { uiText } from "../../i18n";
import { problemText } from "../../services/problem-text";
import { isBmp, pastedFile } from "./bmp-to-png";

/** Why a file over the size limit cannot go. */
export const tooLarge = (name: string): string =>
  uiText("composerFileTooLarge", {
    name,
    limit: `${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB`,
  });

const refused = new WeakMap<File, string>();

/** A file that cannot go (unreadable, too large to read): its block shows `error`. */
export function refusedFile(name: string, error: string): File {
  const file = new File([], name);
  refused.set(file, error);
  return file;
}

/** Why a file cannot go, before uploading it; nothing when it can. */
export function refusal(
  file: File,
  index: number,
  room: number,
): string | undefined {
  const error = refused.get(file);
  if (error !== undefined && error !== "") {
    return error;
  }
  if (index >= room) {
    return uiText("attachmentCountLimit", { count: MAX_ATTACHMENTS });
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return tooLarge(file.name);
  }
  return undefined;
}

/** Both file chips and Markdown pictures accept picks, drops and clipboard images.
 * Editing can become unavailable while the picker or a BMP conversion is pending. */
export function fileInput(
  place: (files: File[], editor: EditorHandle) => boolean,
  blocked?: () => boolean,
) {
  function insert(files: File[], editor: EditorHandle): boolean {
    if (blocked?.() === true) {
      return true;
    }
    if (!files.some((file) => isBmp(file))) {
      return place(files, editor);
    }
    void Promise.all(
      files.map((file) =>
        pastedFile(file).catch((error: unknown) =>
          refusedFile(file.name, problemText(error)),
        ),
      ),
    ).then((converted) => {
      if (blocked?.() !== true) {
        place(converted, editor);
      }
    });
    return true;
  }

  async function pick(editor: EditorHandle): Promise<void> {
    if (blocked?.() === true) {
      return;
    }
    const chosen = await Picker.pickFiles({
      multiple: true,
      maxSize: MAX_ATTACHMENT_BYTES,
    });
    if (blocked?.() === true) {
      return;
    }
    insert(
      chosen.map(
        (item) => item.file ?? refusedFile(item.name, tooLarge(item.name)),
      ),
      editor,
    );
    editor.focus();
  }
  return { insert, pick };
}
