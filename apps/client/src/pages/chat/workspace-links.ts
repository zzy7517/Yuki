import type { WorkspaceTarget } from "@yuki/client-contracts";
import type { TextViewInline } from "nsh/base";
import { computed, openUrl, signal, type Signal } from "nsh";
import type { TextPlugin } from "../../components/editor";
import { swapInline } from "../../components/editor/view-source";
import { showToast } from "../../components/toast";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import type { CenterTabsController } from "./center-tabs-state";
import type { WorkspaceState } from "./workspace-state";

export interface FileReference {
  path: string;
  line?: number;
}

export type OpenReference = (file: FileReference) => void;
export type WorkspaceDestination =
  | FileReference
  | {
      tab: "changes" | "checks";
      key: string;
    };

export interface ComposerWorkspace {
  target: () => WorkspaceTarget | undefined;
  panel: () => WorkspaceState | undefined;
  show: (key: string, tab: "changes" | "checks") => void;
  /** The task composer can open the same central tab as the workspace dock. */
  center?: Pick<CenterTabsController, "openChanges" | "tabs">;
}

/** A dock belongs to a single task or conversation, even in a second window. */
export interface WorkspaceNavigation {
  pending: Signal<WorkspaceDestination | undefined>;
  panel: Signal<WorkspaceState | undefined>;
}

export function workspaceNavigation(): WorkspaceNavigation {
  return {
    pending: signal<WorkspaceDestination>(),
    panel: signal<WorkspaceState>(),
  };
}

export function showBadWorkspacePath(): void {
  showToast({ title: uiText("workspaceBadPath"), tone: "red" });
}

/** The dock can be closed or still reading its roots. Keep only the latest click. */
export function createWorkspaceLinks(
  available: () => boolean,
  reveal: () => void,
) {
  const host = useHost();
  const navigation = workspaceNavigation();
  const { pending, panel } = navigation;
  const enabled = computed(
    () =>
      available() &&
      host.can("taskWorkspace.status") &&
      host.can("taskWorkspace.file"),
  );
  const open: OpenReference = (file) => {
    if (!enabled()) {
      return;
    }
    pending.set(file);
    reveal();
  };
  function composer(selected: ComposerWorkspace["target"]): ComposerWorkspace {
    return {
      target: () =>
        available() && host.can("taskWorkspace.status")
          ? selected()
          : undefined,
      panel,
      show(key, tab) {
        pending.set({ key, tab });
        reveal();
      },
    };
  }
  return {
    navigation,
    open: (): OpenReference | undefined => (enabled() ? open : undefined),
    composer,
  };
}

const drive = /^[a-z]:\//iu;
const location =
  /(?:#L(\d+)(?:C\d+)?(?:-L?\d+(?:C\d+)?)?|:(\d+)(?::\d+)?(?:-\d+(?::\d+)?)?)$/iu;

function hasAsciiControl(path: string): boolean {
  for (const char of path) {
    if ((char.codePointAt(0) ?? 0) < 32) {
      return true;
    }
  }
  return false;
}

/** A Markdown destination, including file URLs and the line formats used by agents. */
export function fileReference(url: string): FileReference | undefined {
  if (!url || url.startsWith("#") || url.includes("?")) {
    return;
  }
  let path = url.replace(/^file:\/\/(?:localhost)?(?=\/)/iu, "");
  try {
    path = decodeURIComponent(path).replaceAll("\\", "/");
  } catch {
    return;
  }
  const suffix = location.exec(path);
  const line = suffix ? Number(suffix[1] ?? suffix[2]) : undefined;
  if (line !== undefined && (!Number.isSafeInteger(line) || line < 1)) {
    return;
  }
  if (suffix) {
    path = path.slice(0, suffix.index);
  }
  path = path.replace(/^\/(?=[a-z]:\/)/iu, "").replace(/^\.\//u, "");
  const rest = drive.test(path) ? path.slice(3) : path.replace(/^\//u, "");
  if (
    !rest ||
    /[:#?]/u.test(rest) ||
    hasAsciiControl(rest) ||
    rest
      .split("/")
      .some(
        (part) =>
          !part || part === "." || part === ".." || /^\.git$/iu.test(part),
      )
  ) {
    return;
  }
  return line === undefined ? { path } : { path, line };
}

/** Only a path relative to a bound checkout is ever sent to the host. */
export function inWorkspace(
  file: FileReference,
  paths: readonly (string | undefined)[],
): { index: number; path: string } | undefined {
  const { path } = file;
  const windows = drive.test(path);
  if (!windows && !path.startsWith("/")) {
    return { index: 0, path };
  }
  let index = -1;
  let length = 0;
  paths.forEach((root, i) => {
    if (root === undefined || root === "") {
      return;
    }
    const prefix = `${root.replaceAll("\\", "/").replace(/\/$/u, "")}/`;
    if (prefix.length <= length) {
      return;
    }
    const start = path.slice(0, prefix.length);
    if (
      windows ? start.toLowerCase() === prefix.toLowerCase() : start === prefix
    ) {
      index = i;
      length = prefix.length;
    }
  });
  if (index >= 0 && length < path.length) {
    return { index, path: path.slice(length) };
  }
}

// A standalone name needs a familiar extension. A path with a directory
// or line number is less ambiguous. Don't link a command or a member access.
const filename =
  /^[\p{L}\p{N}_.-]+\.(?:[cm]?[jt]sx?|json|mdx?|txt|html|css|py|rs|go|java|ya?ml|toml|sh|sql|vue|svelte|rb|c|cpp|h|swift|kt|png|jpe?g|webp|gif)$/iu;
const candidate =
  /(?:^|[\s(（“"'【，。；：、])([\p{L}\p{N}_./\\:@#%+-]*[\p{L}\p{N}_-])(?=$|[\s)）”"'】,.;，。；：、])/gu;

function looksLikeFile(value: string): boolean {
  if (!value.includes(".") || /[\s<>|"`]/u.test(value)) {
    return false;
  }
  const file = fileReference(value);
  if (!file) {
    return false;
  }
  return (
    file.line !== undefined ||
    /\/[^/]+\.[\w-]+$/u.test(file.path) ||
    filename.test(file.path)
  );
}

function linked(node: TextViewInline): TextViewInline[] | undefined {
  if (node.type === "link") {
    return [node];
  }
  if (
    node.type === "code" &&
    (/^(Dockerfile|Makefile|\.gitignore)$/u.test(node.code) ||
      looksLikeFile(node.code))
  ) {
    return [{ type: "link", url: node.code, content: [node] }];
  }
  if (node.type !== "text" || !node.text.includes(".")) {
    return undefined;
  }
  const result: TextViewInline[] = [];
  let from = 0;
  for (const match of node.text.matchAll(candidate)) {
    const word = match[1];
    if (!word || !looksLikeFile(word)) {
      continue;
    }
    const end = match.index + match[0].length;
    const start = end - word.length;
    if (start > from) {
      result.push({ type: "text", text: node.text.slice(from, start) });
    }
    result.push({
      type: "link",
      url: word,
      content: [{ type: "text", text: word }],
    });
    from = end;
  }
  if (!from) {
    return undefined;
  }
  if (from < node.text.length) {
    result.push({ type: "text", text: node.text.slice(from) });
  }
  return result;
}

/** Extract deduplicated workspace file references mentioned in an agent reply's Markdown. */
export function replyFileReferences(markdown: string): FileReference[] {
  if (!markdown || !/\.[a-z]|`(?:Dockerfile|Makefile)/iu.test(markdown)) {
    return [];
  }
  // Strip fenced code blocks so examples inside ```...``` stay unlinked, matching `replyFiles`.
  const stripped = markdown.replaceAll(/```[\s\S]*?```/gu, "");
  const out: FileReference[] = [];
  const seen = new Set<string>();
  const add = (ref: FileReference | undefined): void => {
    if (!ref) {
      return;
    }
    const key = `${ref.path}:${ref.line ?? ""}`;
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    out.push(ref);
  };
  for (const match of stripped.matchAll(/\[[^\]]+\]\(([^)\s]+)\)/gu)) {
    const url = match[1];
    if (!url || /^(?:https?:\/\/|mailto:|#)/iu.test(url)) {
      continue;
    }
    add(fileReference(url));
  }
  for (const match of stripped.matchAll(/`([^`\n]+)`/gu)) {
    const code = match[1];
    if (!code) {
      continue;
    }
    if (
      /^(Dockerfile|Makefile|\.gitignore)$/u.test(code) ||
      looksLikeFile(code)
    ) {
      add(fileReference(code));
    }
  }
  const withoutLinksAndCode = stripped
    .replaceAll(/\[[^\]]+\]\([^)]+\)/gu, " ")
    .replaceAll(/`[^`\n]+`/gu, " ");
  for (const match of withoutLinksAndCode.matchAll(candidate)) {
    const word = match[1];
    if (!word || !looksLikeFile(word)) {
      continue;
    }
    add(fileReference(word));
  }
  return out;
}

export type ReplyFilesTarget =
  | (() => OpenReference | undefined)
  | { read: () => () => OpenReference | undefined };

/** Link the parsed reply only once settled (not while streaming, so TextView stays on its native
 * incremental fast path). Keep its Markdown, selection, code blocks and existing links intact. */
export function replyFiles(target: ReplyFilesTarget): TextPlugin {
  return {
    name: "replyFiles",
    view: {
      shown: (view) => {
        const open = typeof target === "function" ? target : target.read();
        return {
          touches: ({ markdown }) =>
            view.streaming !== true &&
            !!open() &&
            /\.[a-z]|`(?:Dockerfile|Makefile)/iu.test(markdown),
          document: (doc) =>
            view.streaming !== true && open() ? swapInline(doc, linked) : doc,
          onLinkPress(url) {
            if (/^(?:https?:\/\/|mailto:)/iu.test(url)) {
              void openUrl(url);
              return;
            }
            const visit = open();
            if (url.startsWith("#") || !visit) {
              return;
            }
            const file = fileReference(url);
            if (file) {
              visit(file);
            } else {
              showBadWorkspacePath();
            }
          },
        };
      },
    },
  };
}
