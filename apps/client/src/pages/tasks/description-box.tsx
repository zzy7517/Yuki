import type { AttachmentView } from "@eta/client-contracts";
import type { MenuMember } from "@eta/client-contracts/composer-menu";
import type { ViewStyle } from "nsh";
import type { EtaEditorHandle } from "../../components/eta-editor/editor";
import type { Uploads } from "../../components/eta-editor";
import { MAX_ATTACHMENTS } from "@eta/client-contracts";
import { docText } from "@eta/client-contracts/composer-doc";
import { sameDoc } from "@eta/client-contracts/composer-markdown";
import { mentionLabel } from "@eta/client-contracts/composer-target";
import { effect, signal, untracked, View } from "nsh";
import { colors, focusRing, Icon, Label, row } from "../../components";
import {
  descriptionText,
  limit,
  mention,
  submitKeys,
} from "../../components/eta-editor";
import { icon, opacity, space } from "../../components/tokens";
import { corner, Skin } from "../../components/window-style";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { rememberPicture } from "../../services/pictures";
import { createUploadQueue, taskUploads } from "../../services/upload-queue";
import {
  attachmentIdsInMarkdown,
  descriptionImages,
} from "./description-images";

/** The longest description the forms take. */
const DESCRIPTION_MAX = 20_000;

/** A count with its thousands apart: 20 000. */
const grouped = (count: number): string =>
  String(count).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

/** The description being written: its editor and what the form reads from it. */
export interface Description {
  editor: EtaEditorHandle;
  /** The description as Markdown, to keep: the text it started with when nothing was changed. */
  read: () => string;
  /**
   * Pictures the Markdown names (`![…](/attachments/<id>)`), as Multica keeps them with the
   * description — claimed on save so the executor is told of them.
   */
  attachments: () => AttachmentView[];
  /** Local files not yet on the host (a new task's paste before create): upload after create. */
  pendingFiles: () => { id: string; file: File }[];
  /** Characters written. */
  count: () => number;
  /** Over `DESCRIPTION_MAX`, or a picture still uploading / failed: the form does not take it. */
  tooLong: () => boolean;
  /** A picture is still uploading or failed. */
  busy: () => boolean;
  /** ＋: pick pictures from the device, when the box takes them. */
  pick?: () => void;
  /** Whether the box takes pictures (`tasks.attach`). */
  takesFiles: () => boolean;
}

/**
 * The agents `@` offers in a description, by the names it writes: `members` first (a task's own),
 * then the others.
 */
function useAgents(first?: () => readonly string[]) {
  const host = useHost();
  return (): MenuMember[] => {
    const own = new Set(first?.() ?? []);
    const agents = host.agents();
    const ordered = [
      ...agents.filter((agent) => own.has(agent.id)),
      ...agents.filter((agent) => !own.has(agent.id)),
    ].map((agent) => ({ id: agent.id, name: agent.name, busy: false }));
    return ordered.map((member) => ({
      ...member,
      name: mentionLabel(member, ordered),
    }));
  };
}

/**
 * Uploads that stay on the device until a task exists: a new task's description can take a paste
 * before `tasks.create`, then the form uploads under the new id and claims them.
 */
function localUploads(): Uploads & {
  pending: () => { id: string; file: File }[];
  revision: () => unknown;
} {
  const states = signal<
    Record<
      string,
      | { state: "done"; attachment: AttachmentView }
      | { state: "failed"; error: string }
      | { state: "uploading" }
    >
  >({});
  const thumbnails = new Map<string, string>();
  const pending = new Map<string, File>();
  return {
    state: (id) => states()[id],
    revision: () => states(),
    thumbnail: (id) => {
      states();
      return thumbnails.get(id);
    },
    start(id, file, error) {
      if (error) {
        states.update((all) => ({ ...all, [id]: { state: "failed", error } }));
        return;
      }
      pending.set(id, file);
      const attachment: AttachmentView = {
        id,
        name: file.name,
        contentType: file.type || "image/png",
        size: file.size,
      };
      if (file.type.startsWith("image/") && file.size <= 4 * 1024 * 1024) {
        void file.arrayBuffer().then((data) => {
          const bytes = new Uint8Array(data);
          thumbnails.set(
            id,
            `data:${file.type};base64,${Buffer.from(bytes).toString("base64")}`,
          );
          rememberPicture("local", id, bytes, file.type);
          states.update((all) => ({ ...all }));
        });
      }
      states.update((all) => ({
        ...all,
        [id]: { state: "done", attachment },
      }));
    },
    retry: () => false,
    pending: () => [...pending.entries()].map(([id, file]) => ({ id, file })),
  };
}

/**
 * A task's description in the WYSIWYG editor: Markdown as you type, ⌘B / ⌘I / ⌘E, `@` an agent,
 * and (when `tasks.attach`) a pasted or picked picture as Multica-style inline Markdown
 * (`![name](/attachments/<id>)`). ⏎ is a new line; ⌘⏎ is `onSubmit`. A description opened and not
 * changed is kept as it was written, byte for byte.
 */
export function createDescription(options: {
  /** The description as kept (Markdown). */
  text: string;
  /** Pictures the description already carries (bound beside the Markdown). */
  attachments?: readonly AttachmentView[];
  /** The task being edited: uploads go with `tasks.attach`. Absent is a new task (local until create). */
  taskId?: string;
  /** The task's own agents, offered first. */
  agents?: () => readonly string[];
  onSubmit?: () => void;
}): Description {
  const host = useHost();
  const limits = limit(DESCRIPTION_MAX);
  const count = signal(0);
  const members = useAgents(options.agents);
  const takesFiles = (): boolean => host.can("tasks.attach");
  const remembered = signal<AttachmentView[]>([...(options.attachments ?? [])]);
  const queue = createUploadQueue({
    onDone(id, attachment) {
      remembered.update((all) => {
        const rest = all.filter((file) => file.id !== id);
        return [...rest, attachment];
      });
    },
  });
  queue.remember(options.attachments ?? []);
  const local = options.taskId ? undefined : localUploads();
  const uploads: Uploads = options.taskId
    ? queue.uploads(host, taskUploads(host, options.taskId))
    : local!;
  const uploading = signal(0);
  let editor!: EtaEditorHandle;
  function readLive(): string {
    return descriptionText.write(editor.doc()).text;
  }
  const images = descriptionImages({
    uploads,
    known: remembered,
    remember: (attachment) =>
      remembered.update((all) => {
        if (all.some((file) => file.id === attachment.id)) {
          return all;
        }
        return [...all, attachment];
      }),
    used: () => attachmentIdsInMarkdown(readLive()).length,
    blocked: () => !takesFiles(),
  });
  editor = descriptionText.createEditor({
    text: { text: options.text },
    plugins: [
      submitKeys({ enter: "newline", onSubmit: () => options.onSubmit?.() }),
      mention({ members, describe: () => uiText("mentionInDescription") }),
      images,
      limits,
      {
        name: "count",
        editor: {
          setup(handle): () => void {
            const measure = (): void => count.set(docText(handle.doc()).length);
            measure();
            return handle.onChange(measure);
          },
        },
      },
    ],
  });
  effect(() => {
    editor.revision();
    if (options.taskId) {
      queue.states();
    } else {
      local!.revision();
    }
    let n = 0;
    for (const id of attachmentIdsInMarkdown(readLive())) {
      const state = uploads.state(id);
      if (state?.state === "uploading") {
        n++;
      }
      if (state?.state === "failed") {
        n++;
      }
    }
    uploading.set(n);
  });
  const first = untracked(() => editor.doc());
  const busy = (): boolean =>
    uploading() > 0 ||
    attachmentIdsInMarkdown(readLive()).length > MAX_ATTACHMENTS;
  return {
    editor,
    count,
    tooLong: () => limits.tooLong() || busy(),
    busy,
    takesFiles,
    pick: () => void host.action(() => images.pick(editor)),
    pendingFiles: () => {
      const ids = new Set(attachmentIdsInMarkdown(readLive()));
      return (local?.pending() ?? []).filter((file) => ids.has(file.id));
    },
    attachments: () => images.ofMarkdown(readLive()),
    read() {
      const doc = editor.doc();
      if (sameDoc(doc, first)) {
        return options.text;
      }
      return descriptionText.write(doc).text.trim();
    },
  };
}

/** The box, and the line under it. */
const boxHeight = { phone: 200, regular: 240 } as const;
const footHeight = 28;

/**
 * The description box of a form (new task, a draft's confirmation, editing a task): a fixed
 * 240 high (200 on a phone) that scrolls inside, a line under it with the Markdown it takes and
 * the count. No toolbar; ＋ when the box takes pictures (Multica-style inline Markdown).
 */
export function DescriptionBox(props: {
  description: Description;
  label: string;
  placeholder?: string;
  phone: boolean;
  autoFocus?: boolean;
  style?: ViewStyle;
}) {
  const skin = Skin();
  const c = colors();
  const editor = props.description.editor;
  const height = (): 240 | 200 =>
    props.phone ? boxHeight.phone : boxHeight.regular;
  const foot = footHeight;
  return (
    <View
      style={{
        height: height(),
        borderWidth: 1,
        borderColor: editor.focused() ? c().ink : c().strong,
        // The box round the text is square in a classic window (DESIGN §7).
        borderRadius: corner(skin(), "md"),
        backgroundColor: c().canvas,
        flexShrink: 0,
        ...props.style,
      }}
    >
      <descriptionText.Editor
        editor={editor}
        label={props.label}
        placeholder={props.placeholder}
        autoFocus={props.autoFocus}
        variant="body"
        clip
        minHeight={height() - foot - 2}
        maxHeight={height() - foot - 2}
        padding={{
          top: space[8],
          bottom: space[8],
          left: space[12],
          right: space[12],
        }}
        style={{ flexShrink: 0 }}
      />
      <View
        style={{
          ...row,
          height: foot,
          flexShrink: 0,
          gap: space[8],
          paddingHorizontal: space[12],
          borderTopWidth: 1,
          borderColor: c().border,
          alignItems: "center",
        }}
      >
        <If when={props.description.takesFiles()}>
          <View
            role="button"
            accessibilityLabel={uiText("attachFiles")}
            onPress={() => props.description.pick?.()}
            hoverStyle={{ opacity: opacity.muted }}
            focusVisibleStyle={focusRing(c())}
            style={{
              ...row,
              justifyContent: "center",
              width: icon.md,
              height: icon.md,
              flexShrink: 0,
              cursor: "pointer",
              marginLeft: -space[4],
            }}
          >
            <Icon name="plus" size={icon.md} tone="muted" />
          </View>
        </If>
        <Label variant="caption" tone="faint" lines={1} style={{ flex: 1 }}>
          {uiText("descriptionMarkdownHint")}
        </Label>
        <Label
          variant="caption"
          tone={props.description.tooLong() ? "warning" : "faint"}
        >
          {`${grouped(props.description.count())} / ${grouped(DESCRIPTION_MAX)}`}
        </Label>
      </View>
    </View>
  );
}
