import {
  type WebViewDownload,
  type WebViewRef,
  cleanup,
  Clipboard,
  platform,
  signal,
  WebView,
  type JSX,
} from "nsh";
import {
  mkdir,
  readdir,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "fs/promises";

import { uiText } from "../i18n";
import { showToast } from "../components/toast";
import type { ProgressHandle } from "../components/progress-notification";

// NSH expands this placeholder when its file APIs access app storage.
const savedDirectory = `\${dataDir}/saved-files`;
const downloadDirectory = `\${dataDir}/downloads`;
const directWriteLimit = 8 * 1024 * 1024;
const chunkSize = 128 * 1024;
const transferPage = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'"><script>
const parts = [];
addEventListener("message", event => {
  const {data, name, mime} = JSON.parse(event.data);
  if (data) {
    const chunk = atob(data);
    parts.push(Uint8Array.from(chunk, char => char.charCodeAt(0)));
    window.nsh.postMessage("next");
    return;
  }
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob(parts, {type:mime}));
  parts.length = 0;
  link.download = name;
  document.body.append(link);
  link.click();
});
</script><body></body>`;

async function removeSaved(directory: string): Promise<void> {
  for (const name of await readdir(directory)) {
    await unlink(`${directory}/${name}`);
  }
  await rmdir(directory);
}

interface Transfer {
  bytes: Uint8Array;
  name: string;
  mime: string;
  destination: string;
  resolve: () => void;
  reject: (cause: Error) => void;
  closed: boolean;
  finalizing?: Promise<void>;
}

async function finishDownload(job: Transfer, id: string): Promise<void> {
  const directory = `${downloadDirectory}/${id}`;
  const source = `${directory}/${job.name}`;
  try {
    const sourceInfo = await stat(source);
    if (sourceInfo.size !== job.bytes.length) {
      throw new Error("Incomplete download.");
    }
    if (job.closed) {
      await unlink(source);
      return;
    }
    await rename(source, job.destination);
    job.resolve();
  } catch (error) {
    await unlink(source).catch(() => {});
    job.reject(error instanceof Error ? error : new Error(String(error)));
  } finally {
    await rmdir(directory).catch(() => {});
  }
}

// NSH's direct file writer accepts up to 8 MiB. Its WebView download writes
// larger files through the platform, from a Blob owned by this local page.
function FileTransfer(props: { job: Transfer }): JSX.Element {
  let page: WebViewRef | undefined;
  let closed = false;
  let started = false;
  let timeout: ReturnType<typeof setTimeout>;
  function deadline(): void {
    clearTimeout(timeout);
    timeout = setTimeout(() => {
      props.job.reject(new Error("File download timed out."));
    }, 60_000);
  }
  deadline();
  cleanup(() => {
    closed = true;
    clearTimeout(timeout);
  });
  let offset = 0;
  function writeNext(): void {
    if (!page || closed || props.job.closed) {
      return;
    }
    deadline();
    const { bytes, name, mime } = props.job;
    if (offset === bytes.length) {
      page.postMessage(JSON.stringify({ name, mime }));
      return;
    }
    const chunk = bytes.subarray(offset, offset + chunkSize);
    offset += chunk.length;
    page.postMessage(
      JSON.stringify({ data: Buffer.from(chunk).toString("base64") }),
    );
  }
  function received(event: WebViewDownload): void {
    const job = props.job;
    if (closed || job.closed || job.finalizing) {
      return;
    }
    if (event.state === "started") {
      deadline();
      return;
    }
    if (event.state !== "finished") {
      job.reject(
        new Error((event.message ?? "") || "File download was interrupted."),
      );
      return;
    }
    if (!/^[\w-]+$/u.test(event.id) || event.filename !== job.name) {
      job.reject(new Error("Unexpected download filename."));
      return;
    }
    job.finalizing = finishDownload(job, event.id);
  }
  return (
    <WebView
      html={transferPage}
      baseUrl="https://yuki-export.invalid/"
      incognito
      ref={(ref) => {
        page = ref;
      }}
      style={{
        position: "absolute",
        left: 0,
        bottom: 0,
        width: 1,
        height: 1,
        opacity: 0,
        pointerEvents: "none",
      }}
      onLoad={() => {
        if (!started) {
          started = true;
          writeNext();
        }
      }}
      onMessage={({ data }) => {
        if (data === "next") {
          writeNext();
        }
      }}
      onDownload={received}
      onError={(error) => {
        props.job.reject(new Error(error.message));
      }}
    />
  );
}

/** A download can supply a name, never a path. */
export function savedFileName(name: string, fallback: string): string {
  const cleaned = name.replaceAll(/[\\/:*?"<>|\p{Cc}]/gu, "-").trim();
  return cleaned.replace(/^\.+/u, "") || fallback;
}

async function copySavedPath(path: string): Promise<void> {
  try {
    await Clipboard.writeText(path);
    showToast({ title: uiText("copied") });
  } catch {
    // The download has already succeeded even if the clipboard is unavailable.
  }
}

/** A desktop save has a local path to copy. Browsers manage the destination themselves. */
export function completeFileSave(
  progress: ProgressHandle,
  name: string,
  path: string,
): void {
  progress.complete({
    title: uiText("fileSaved", { name }),
    detail: path || name,
    onOpen: path ? (): void => void copySavedPath(path) : undefined,
    showWhenQuick: Boolean(path),
  });
}

/**
 * Whether a saved file has somewhere to go: a desktop writes it into the app's storage, which the
 * user can reach, and a browser hands it to its downloads. A phone or a pad has neither — nsh 0.8
 * moved the system share sheet out into the `nsh-extra` module (`nsh add nsh-extra --features
 * share`, then `import { Share } from "nsh-extra"`), which this app does not ship — so saving
 * there would only fill storage nobody opens.
 */
export function canSaveFiles(): boolean {
  return platform.desktop || platform.os === "web";
}

/**
 * Saves a file the app holds — one a message carried — into the app's storage (`savedPath` says
 * where); files over NSH's direct write limit go through a WebView download (`writer` mounts it).
 * One file at a time.
 *
 * Only where `canSaveFiles()`: with the share sheet gone to `nsh-extra` (nsh 0.8 on), a phone has
 * nowhere to hand a file, so `save` refuses there and the buttons that lead to it are off. Asking
 * `nsh-extra`'s `Share.available()` first is how this comes back once native packaging is ported
 * here.
 */
export function createFileSaver() {
  const transfer = signal<Transfer | undefined>();
  const savedPath = signal("");
  let active = false;
  let closed = false;
  cleanup(() => {
    closed = true;
    const job = transfer();
    if (job) {
      job.closed = true;
      job.reject(new Error("Save closed."));
    }
  });
  async function save(
    bytes: Uint8Array,
    name: string,
    mime: string,
    request?: AbortSignal,
  ): Promise<void> {
    if (!canSaveFiles()) {
      throw new Error(uiText("fileSaveUnavailable"));
    }
    if (closed || active) {
      throw new Error("Another file save is in progress.");
    }
    active = true;
    savedPath.set("");
    const id = crypto.randomUUID();
    let directory: string | undefined;
    let keep = false;
    let job: Transfer | undefined;
    const stopped = (): boolean | undefined => closed || request?.aborted;
    const cancel = (): void => {
      if (job) {
        job.closed = true;
        job.reject(new Error("Save cancelled."));
      }
    };
    request?.addEventListener("abort", cancel);
    try {
      if (stopped() === true) {
        return;
      }
      directory = `${savedDirectory}/${id}`;
      const path = `${directory}/${name}`;
      await mkdir(directory, { recursive: true });
      if (stopped() === true) {
        return;
      }
      await (bytes.length <= directWriteLimit
        ? writeFile(path, bytes)
        : new Promise<void>((resolve, reject) => {
            job = {
              bytes,
              name,
              mime,
              destination: path,
              closed: false,
              resolve,
              reject,
            };
            transfer.set(job);
          }));
      transfer.set(undefined);
      if (stopped() === true) {
        return;
      }
      // NSH exposes the storage directory on the VM global.
      // eslint-disable-next-line node/prefer-global/process
      const dataDir = globalThis.process?.dataDir;
      if (dataDir === null || dataDir === "") {
        throw new Error("No local file destination is available.");
      }
      savedPath.set(`${dataDir}/saved-files/${id}/${name}`);
      keep = true;
    } finally {
      request?.removeEventListener("abort", cancel);
      if (job) {
        job.closed = true;
      }
      transfer.set(undefined);
      // A native rename already in flight can still create the destination after an abort.
      await job?.finalizing;
      if (!keep && directory !== undefined && directory !== "") {
        await removeSaved(directory).catch(() => {});
      }
      active = false;
    }
  }
  const writer = (): JSX.Element => (
    <If when={transfer()}>{(job) => <FileTransfer job={job()} />}</If>
  );
  return { save, writer, savedPath };
}
