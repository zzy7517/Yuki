/** Bounded, advisory checks for immutable HTML versions. Never execute page code in Node. */
import { BrowserEngine, CdpConnection, CdpSession } from "@yuki/browser-engine";
import { type ArtifactVersionView } from "@yuki/client-contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Artifacts } from "./index";
import { artifactLibraryNames } from "./libs";
import { openCheckPreview } from "./preview";

export interface ArtifactIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

const VOID = new Set(
  "area base br col embed hr img input link meta param source track wbr".split(
    " ",
  ),
);
const OPTIONAL = new Set(
  "html head body p li dt dd rt rp optgroup option colgroup thead tbody tfoot tr td th".split(
    " ",
  ),
);
const RAW = new Set(["script", "style", "textarea", "title"]);
const MAX_ISSUES = 32;
const MAX_DETAIL = 256;

/** Scan tags once, skipping comments, quoted attributes and raw-text bodies. */
export function verifyArtifactHtml(
  html: string,
  version: Pick<ArtifactVersionView, "filename" | "files" | "capabilities">,
  assetIds: readonly string[] = [],
): ArtifactIssue[] {
  const issues: ArtifactIssue[] = [];
  const seen = new Set<string>();
  function report(
    code: string,
    message: string,
    severity: ArtifactIssue["severity"] = "warning",
  ): void {
    if (issues.length >= MAX_ISSUES) {
      return;
    }
    const detail = message.slice(0, MAX_DETAIL);
    if (seen.has(detail)) {
      return;
    }
    seen.add(detail);
    issues.push({ code, message: detail, severity });
  }
  if (!html.trim()) {
    report("empty_page", "HTML is empty", "error");
  }
  const paths = new Set([
    version.filename,
    ...(version.files ?? []).map((file) => file.path),
  ]);
  const assets = new Set(assetIds);
  const caps = new Set<string>(version.capabilities);
  if (caps.has("self")) {
    caps.add("artifact");
  }
  if (caps.has("artifact")) {
    caps.add("self");
  }
  function checkRef(ref: string): void {
    if (!ref || /^(?:[?#]|data:|blob:|mailto:|tel:)/iu.test(ref)) {
      return;
    }
    if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(ref)) {
      if (
        !/^https:\/\/(?:cdnjs\.cloudflare\.com\/|cdn\.jsdelivr\.net\/npm\/)/iu.test(
          ref,
        )
      ) {
        report(
          "external_url",
          `External URL outside the sandbox allowlist: ${ref}`,
        );
      }
      return;
    }
    let path = ref.split(/[?#]/u, 1)[0] ?? "";
    try {
      path = decodeURIComponent(path);
    } catch {
      report("invalid_url", `Malformed URL: ${ref}`);
      return;
    }
    path = path.replace(/^(?:\.\/|\/)/u, "");
    const local = path.replace(/^(?:a|artifacts)\//u, "");
    if (local.startsWith("_blob/")) {
      if (!assets.has(local.slice(6))) {
        report("missing_asset", "Missing asset: " + path, "error");
      }
    } else if (local.startsWith("_libs/")) {
      if (!artifactLibraryNames.includes(local.slice(6))) {
        report("missing_library", "Unknown offline library: " + path, "error");
      }
    } else if (!paths.has(path)) {
      report("missing_file", "Missing file: " + path, "error");
    }
  }
  const stack: string[] = [];
  const tag = /<!--|<(\/?)([a-z][\w:-]*)(?=[\s/>])/giu;
  for (let match = tag.exec(html); match !== null; match = tag.exec(html)) {
    if (issues.length >= MAX_ISSUES) {
      break;
    }
    if (match[0] === "<!--") {
      const end = html.indexOf("-->", tag.lastIndex);
      if (end < 0) {
        report("unclosed_comment", "Unclosed HTML comment", "error");
        break;
      }
      tag.lastIndex = end + 3;
      continue;
    }
    const name = match[2]?.toLowerCase();
    if (name === undefined) {
      continue;
    }
    const start = tag.lastIndex;
    let end = start;
    for (; end < html.length; end++) {
      const char = html[end];
      if (char === ">") {
        break;
      }
      if (char === '"' || char === "'") {
        const quote = html.indexOf(char, end + 1);
        if (quote < 0) {
          end = html.length;
          break;
        }
        end = quote;
      }
    }
    if (end >= html.length) {
      report("unclosed_tag", `Unterminated tag: ${name}`, "error");
      break;
    }
    tag.lastIndex = end + 1;
    if (match[1] !== undefined && match[1] !== "") {
      while (
        stack.length &&
        stack.at(-1) !== name &&
        OPTIONAL.has(stack.at(-1) ?? "")
      ) {
        stack.pop();
      }
      if (stack.pop() !== name) {
        report("unbalanced_tag", "Unexpected closing tag: " + name, "error");
      }
      continue;
    }
    const attrs = html.slice(start, end);
    let type = "";
    for (const attr of attrs.matchAll(
      /(?:^|\s)([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gu,
    )) {
      const key = attr[1]?.toLowerCase();
      const value = (attr[2] ?? attr[3] ?? attr[4] ?? "").trim();
      if (key === "type") {
        type = value.toLowerCase();
      }
      if (key === "src" || key === "href" || key === "poster") {
        checkRef(value);
      }
    }
    if (VOID.has(name) || attrs.endsWith("/")) {
      continue;
    }
    if (!RAW.has(name)) {
      stack.push(name);
      continue;
    }
    const close = new RegExp(`</${name}\\s*>`, "igu");
    close.lastIndex = tag.lastIndex;
    const closing = close.exec(html);
    if (!closing) {
      report("unbalanced_tag", `Unclosed tag: ${name}`, "error");
      break;
    }
    const body = html.slice(tag.lastIndex, closing.index);
    tag.lastIndex = close.lastIndex;
    if (name !== "script") {
      continue;
    }
    if (
      type === "application/json" ||
      type === "application/ld+json" ||
      type === "importmap"
    ) {
      try {
        JSON.parse(body);
      } catch {
        report(
          "invalid_json_script",
          `Invalid JSON script at offset ${start}`,
          "error",
        );
      }
    } else {
      for (const use of body.matchAll(
        /\bclaude\s*\.\s*use\s*\(\s*["']([\w-]+)["']/gu,
      )) {
        const cap = use[1] ?? "";
        if (!caps.has(cap)) {
          report(
            "undeclared_capability",
            "Undeclared claude.use capability: " + cap,
          );
        }
      }
    }
  }
  for (const name of stack) {
    if (!OPTIONAL.has(name)) {
      report("unbalanced_tag", "Unclosed tag: " + name, "error");
    }
  }
  return issues;
}

export async function verifyArtifact(
  artifacts: Artifacts,
  version: ArtifactVersionView,
): Promise<ArtifactIssue[]> {
  const { text, binary, truncated } = await artifacts.readText(
    version.artifactId,
    version.version,
  );
  if (binary || truncated) {
    return [
      {
        severity: "error",
        code: "unreadable_html",
        message: "Expected a complete UTF-8 page",
      },
    ];
  }
  const list = text.includes("_blob")
    ? await artifacts.asset(version.artifactId, { action: "list" })
    : undefined;
  return verifyArtifactHtml(
    text,
    version,
    list?.assets?.map((a) => a.id),
  );
}

interface ViewportReport {
  width: number;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: string[];
  brokenImages: string[];
  horizontalOverflow: boolean;
  screenshot?: string;
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

// Executed in an isolated world in the opaque child, never in the page's JS environment.
const INSPECT = `(() => {
  const brokenImages = [];
  for (const img of document.images) {
    if (img.complete && !img.naturalWidth && brokenImages.length < 16)
      brokenImages.push((img.currentSrc || img.src || "(empty)").slice(0,256));
  }
  const root = document.documentElement;
  return {brokenImages, horizontalOverflow:root.scrollWidth > root.clientWidth + 1};
})()`;

async function previewViewport(
  engine: BrowserEngine,
  cdp: CdpConnection,
  url: string,
  width: number,
  wait: number,
  screenshot: boolean,
  signal: AbortSignal,
): Promise<ViewportReport> {
  const { tabId, targetId } = await engine.openTab({
    scope: "artifact-check",
    context: "incognito",
    viewport: { width, height: 800, dpr: 1 },
  });
  const tab = engine.getTab(tabId);
  const { sessionId } = await cdp.send("Target.attachToTarget", {
    targetId,
    flatten: true,
  });
  if (typeof sessionId !== "string") {
    throw new Error("Cannot attach preview guard");
  }
  const guard = new CdpSession(cdp, sessionId);
  try {
    const compact = (text: string): string =>
      text.replaceAll(url, "./").slice(0, MAX_DETAIL);
    const blocked: string[] = [];
    let initial = true;
    const isInitial = (): boolean => initial;
    let navigationBlocked = false;
    // Fail closed before navigating. Only the first document and immutable, same-ticket resources may load.
    guard.onEvent(
      "Fetch.requestPaused",
      ({ requestId, request, resourceType }) => {
        const { url: destination, method } = record(request);
        const allowed =
          typeof destination === "string" &&
          method === "GET" &&
          (resourceType === "Document"
            ? initial && destination === url
            : destination.startsWith(url));
        if (resourceType === "Document") {
          initial = false;
          if (!allowed) {
            navigationBlocked = true;
          }
        }
        if (!allowed && blocked.length < 16) {
          blocked.push("Blocked: " + compact(String(destination)));
        }
        const reply = allowed
          ? guard.sendBypass("Fetch.continueRequest", { requestId })
          : guard.sendBypass("Fetch.failRequest", {
              requestId,
              errorReason: "BlockedByClient",
            });
        void reply.catch(() => {
          /* A request can disappear when its tab is closed. */
        });
      },
    );
    await guard.send("Fetch.enable", {
      patterns: [{ urlPattern: "*", requestStage: "Request" }],
    });
    const result = await tab.navigate(url, { timeoutMs: 8000 });
    if (
      (result.effects.loadError !== null && result.effects.loadError !== "") ||
      result.url !== url ||
      isInitial()
    ) {
      throw new Error("Failed to load the restricted preview");
    }
    await delay(wait, undefined, { signal });
    const { frameTree } = await guard.send("Page.getFrameTree");
    const frame = record(record(frameTree).frame);
    if (
      tab.info().url !== url ||
      frame.url !== url ||
      typeof frame.id !== "string" ||
      navigationBlocked
    ) {
      throw new Error("The page left its sandbox preview");
    }
    const { executionContextId } = await guard.send(
      "Page.createIsolatedWorld",
      { frameId: frame.id, worldName: "artifact-inspection" },
    );
    if (typeof executionContextId !== "number") {
      throw new Error("Cannot inspect preview frame");
    }
    const inspection = await guard.send("Runtime.evaluate", {
      expression: INSPECT,
      contextId: executionContextId,
      returnByValue: true,
      timeout: 1000,
    });
    const info = record(record(inspection.result).value);
    if (
      !Array.isArray(info.brokenImages) ||
      typeof info.horizontalOverflow !== "boolean"
    ) {
      throw new Error("Cannot inspect preview layout");
    }
    const png = screenshot
      ? await tab.screenshot({ format: "png" })
      : undefined;
    const errors = tab.console({ level: "error", limit: 32 });
    const failed = (await tab.network()).filter(
      (entry) => (entry.failed ?? false) || (entry.status ?? 0) >= 400,
    );
    return {
      width,
      consoleErrors: errors
        .filter((e) => e.source !== "exception")
        .map((e) => compact(e.text)),
      pageErrors: errors
        .filter((e) => e.source === "exception")
        .map((e) => compact(e.text)),
      failedRequests: [
        ...blocked,
        ...failed
          .slice(0, 16)
          .map(
            (e) => `${compact(e.url)} ${e.status ?? e.errorText ?? "failed"}`,
          ),
      ],
      brokenImages: info.brokenImages.map((s: unknown) => compact(String(s))),
      horizontalOverflow: info.horizontalOverflow,
      ...(png ? { screenshot: png.dataBase64 } : {}),
    };
  } finally {
    guard.dispose();
    await engine.closeTab(tabId);
  }
}

let previewBusy = false;

/** Use the built-in engine for one bounded check. Nothing persists across checks or viewports. */
export async function previewArtifact(
  artifacts: Artifacts,
  version: ArtifactVersionView,
  widths: number[],
  waitMs: number,
  screenshot: boolean,
  signal?: AbortSignal,
): Promise<ViewportReport[]> {
  if (previewBusy) {
    throw new Error("Another preview is running, retry shortly");
  }
  previewBusy = true;
  const deadline = AbortSignal.timeout(40_000);
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let dataDir: string | undefined;
  let wsUrl = "";
  let engine: BrowserEngine | undefined;
  let cdp: CdpConnection | undefined;
  const stop = (): void => {
    cdp?.close();
    void engine?.close().catch(() => undefined);
  };
  try {
    abort.throwIfAborted();
    dataDir = await mkdtemp(join(tmpdir(), "yuki-artifact-check-"));
    engine = new BrowserEngine({
      managed: {
        dataDir,
        headless: true,
        launchTimeoutMs: 10_000,
        extraArgs: [
          "--disable-background-networking",
          "--disable-domain-reliability",
          "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
          "--no-proxy-server",
          "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        ],
      },
      cdpCommandTimeoutMs: 8000,
      onEvent(event): void {
        if (event.type === "browserStarted") {
          wsUrl = event.wsUrl;
        }
      },
    });
    abort.addEventListener("abort", stop, { once: true });
    await engine.start();
    cdp = await CdpConnection.connect(wsUrl, { defaultTimeoutMs: 5000 });
    const reports: ViewportReport[] = [];
    for (const width of widths) {
      abort.throwIfAborted();
      const preview = await openCheckPreview(
        artifacts,
        version.artifactId,
        version.version,
      );
      try {
        reports.push(
          await previewViewport(
            engine,
            cdp,
            preview.url,
            width,
            waitMs,
            screenshot,
            abort,
          ),
        );
      } finally {
        await preview.close();
      }
    }
    return reports;
  } finally {
    abort.removeEventListener("abort", stop);
    cdp?.close();
    try {
      await engine?.close();
    } finally {
      previewBusy = false;
      if (dataDir !== undefined && dataDir !== "") {
        await rm(dataDir, { recursive: true, force: true, maxRetries: 3 });
      }
    }
  }
}
