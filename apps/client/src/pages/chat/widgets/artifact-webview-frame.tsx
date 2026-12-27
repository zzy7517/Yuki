/**
 * Full-height dual-layer sandbox WebView host for HTML and read-only SVG artifacts.
 *
 * - Bridges theme tokens, 120ms streaming DOM patches, `window.yuki.sendPrompt`, and V2
 *   per-artifact `window.yuki.kv` operations (`artifacts.kvGet/kvSet/kvDelete/kvList`).
 * - Applies an LRU eviction cap to inactive HTML WebViews so keeping many tabs open does not
 *   accumulate unbounded OS WebView processes.
 */
import {
  Button,
  colors,
  fontFamily,
  Fonts,
  grow,
  Label,
  monoFontFamily,
  row,
  Screen as useScreen,
  space,
} from "../../../ui";
import {
  parseArtifactAnchor,
  type ArtifactAnchor,
  type ArtifactPageRequest,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import {
  type WebViewRef,
  cleanup,
  colorScheme,
  effect,
  signal,
  View,
  WebView,
  type JSX,
} from "nsh";

import { uiText } from "../../../i18n";
import { clearArtifactKv } from "../../../services/artifacts";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import {
  artifactHtmlDocument,
  artifactSvgDocument,
  type ArtifactWebViewMode,
  type SvgBackgroundMode,
} from "./artifact-webview";

const STREAM_INTERVAL = 120;
const STARTUP_TIMEOUT_MS = 8000;
const MAX_ACTIVE_HTML_WEBVIEWS_DESKTOP = 3;
const MAX_ACTIVE_HTML_WEBVIEWS_PHONE = 1;

/** Shared LRU registry tracking mounted HTML artifact WebViews so inactive ones unmount cleanly. */
const htmlLruOrder: string[] = [];
const htmlLruVersion = signal(0);

function touchHtmlLru(instanceId: string, cap: number): void {
  const index = htmlLruOrder.indexOf(instanceId);
  if (index !== -1) {
    htmlLruOrder.splice(index, 1);
  }
  htmlLruOrder.push(instanceId);
  while (htmlLruOrder.length > cap) {
    htmlLruOrder.shift();
  }
  htmlLruVersion.update((n) => n + 1);
}

function releaseHtmlLru(instanceId: string): void {
  const index = htmlLruOrder.indexOf(instanceId);
  if (index >= 0) {
    htmlLruOrder.splice(index, 1);
    htmlLruVersion.update((n) => n + 1);
  }
}

function isInHtmlLru(instanceId: string): boolean {
  htmlLruVersion();
  return htmlLruOrder.includes(instanceId);
}

const newToken = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");

export function ArtifactWebViewFrame(props: {
  artifactId: string;
  title: string;
  mode: ArtifactWebViewMode;
  code: () => string;
  version?: () => number;
  annotating?: () => boolean;
  onAnchor?: (anchor: ArtifactAnchor | null) => void;
  streaming?: () => boolean;
  svgBackground?: () => SvgBackgroundMode;
  active?: () => boolean;
  reloadKey?: () => number;
  onDraft?: (text: string) => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const screen = useScreen();
  const instanceId = `${props.mode}:${props.artifactId}:${crypto.randomUUID()}`;
  let token = newToken();
  const html = (): string =>
    props.mode === "svg"
      ? artifactSvgDocument(token)
      : artifactHtmlDocument(token, host.can("artifacts.resource"));
  let hotState: unknown;
  let handoffTimer: ReturnType<typeof setTimeout> | undefined;
  const ready = signal(false);
  const problem = signal(false);
  const attempt = signal(0);
  let frame: WebViewRef | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let sent:
    | {
        code: string;
        final: boolean;
        bg?: SvgBackgroundMode;
        version?: number | undefined;
      }
    | undefined;
  let themeSent: string | undefined;
  let configSent: boolean | undefined;
  let lastReloadKey = props.reloadKey?.() ?? 0;
  let disposed = false;

  // Keep this HTML WebView in the LRU while active (desktop: 3, phone: 1).
  effect(() => {
    if (props.mode !== "html") {
      return;
    }
    const cap =
      screen() === "phone"
        ? MAX_ACTIVE_HTML_WEBVIEWS_PHONE
        : MAX_ACTIVE_HTML_WEBVIEWS_DESKTOP;
    if (props.active === undefined || props.active()) {
      touchHtmlLru(instanceId, cap);
    }
  });
  cleanup(() => {
    disposed = true;
    clearTimeout(handoffTimer);
    clearTimeout(startup);
    clearTimeout(timer);
    if (props.mode === "html") {
      releaseHtmlLru(instanceId);
    }
  });

  const mounted = (): boolean =>
    props.mode !== "html" ||
    props.active === undefined ||
    props.active() ||
    isInHtmlLru(instanceId);

  function armTimeout(): void {
    clearTimeout(startup);
    startup = setTimeout(() => {
      if (!ready() && mounted()) {
        problem.set(true);
      }
    }, STARTUP_TIMEOUT_MS);
  }

  function reload(): void {
    if (handoffTimer !== undefined) {
      return;
    }
    if (
      ready() &&
      sent?.final === true &&
      props.mode === "html" &&
      host.can("artifacts.runtime")
    ) {
      handoffTimer = setTimeout(resetInstance, 800);
      post({ kind: "handoff" });
    } else {
      resetInstance();
    }
  }

  function resetInstance(): void {
    clearTimeout(handoffTimer);
    handoffTimer = undefined;
    token = newToken();
    clearTimeout(timer);
    timer = undefined;
    frame = undefined;
    problem.set(false);
    ready.set(false);
    sent = undefined;
    themeSent = undefined;
    configSent = undefined;
    attempt.update((n) => n + 1);
    armTimeout();
  }

  effect(() => {
    const nextReload = props.reloadKey?.() ?? 0;
    if (nextReload !== lastReloadKey) {
      lastReloadKey = nextReload;
      reload();
    }
  });

  // Reset readiness whenever LRU unmounts and later remounts the WebView.
  let wasMounted = false;
  effect(() => {
    const now = mounted();
    if (now && !wasMounted) {
      wasMounted = true;
      problem.set(false);
      ready.set(false);
      sent = undefined;
      themeSent = undefined;
      configSent = undefined;
      armTimeout();
    } else if (!now && wasMounted) {
      wasMounted = false;
      clearTimeout(handoffTimer);
      handoffTimer = undefined;
      token = newToken();
      attempt.update((n) => n + 1);
      clearTimeout(startup);
      clearTimeout(timer);
      timer = undefined;
      ready.set(false);
      frame = undefined;
    }
  });

  function post(message: object): void {
    frame?.postMessage(JSON.stringify({ token, message }));
  }

  const kvEnabled = (): boolean =>
    props.mode === "html" &&
    host.can("artifacts.kvGet") &&
    host.can("artifacts.kvSet") &&
    host.can("artifacts.kvList") &&
    (host.can("artifacts.kvClear") || host.can("artifacts.kvDelete"));

  function draw(reset = false): void {
    const code = props.code();
    if (props.mode === "svg") {
      const bg = props.svgBackground?.() ?? "light";
      if (!reset && sent?.code === code && sent.bg === bg) {
        return;
      }
      sent = { code, final: true, bg };
      post({ kind: "svg", svg: code, bg });
      return;
    }
    const final = !(props.streaming?.() ?? false);
    const version = props.version?.();
    if (
      !reset &&
      sent?.code === code &&
      sent.final === final &&
      sent.version === version
    ) {
      return;
    }
    // Remount the WebView on finalized version switches so scripts run in a clean JS realm
    // without const/let redeclaration errors or leaked timers from the previous version.
    if (
      !reset &&
      sent !== undefined &&
      sent.final &&
      (sent.code !== code || sent.version !== version)
    ) {
      reload();
      return;
    }
    sent = { code, final, version };
    post({ kind: "content", html: code, final, reset });
  }

  effect(() => {
    if (!ready() || !mounted()) {
      return;
    }
    if (props.mode === "html") {
      const canKv = kvEnabled();
      if (configSent !== canKv) {
        configSent = canKv;
        post({
          kind: "config",
          kvEnabled: canKv,
          resources: host.can("artifacts.resource"),
        });
      }
      const theme = c();
      const sans = fontFamily(fonts().interface);
      const mono = monoFontFamily(fonts());
      const themeKey = JSON.stringify([theme, sans, mono, colorScheme()]);
      if (themeKey !== themeSent) {
        themeSent = themeKey;
        post({
          kind: "theme",
          mode: colorScheme(),
          colors: {
            "--color-text-primary": theme.ink,
            "--color-text-secondary": theme.muted,
            "--color-background-primary": theme.canvas,
            "--color-background-secondary": theme.selected,
            "--color-border-primary": theme.strong,
            "--color-border-tertiary": theme.border,
            "--color-text-info": theme.blue,
            "--color-text-success": theme.green,
            "--color-text-warning": theme.warning,
            "--color-text-danger": theme.red,
            "--font-sans": sans,
            "--font-mono": mono,
          },
        });
      }
    }
    const code = props.code();
    if (props.mode === "svg") {
      props.svgBackground?.();
      draw();
      return;
    }
    if (!code) {
      return;
    }
    const isStreaming = props.streaming?.() ?? false;
    if (!isStreaming) {
      clearTimeout(timer);
      timer = undefined;
      draw();
    } else if (timer === undefined) {
      timer = setTimeout(() => {
        timer = undefined;
        draw();
      }, STREAM_INTERVAL);
    }
  });

  effect(() => {
    if (ready() && props.mode === "html") {
      post({
        kind: "annotate",
        enabled:
          host.can("artifacts.comments") && props.annotating?.() === true,
      });
    }
  });

  async function handleKv(
    reqId: string,
    op: string,
    key?: string,
    value?: unknown,
  ): Promise<void> {
    const myAttempt = attempt();
    const reply = (payload: object): void => {
      if (disposed || attempt() !== myAttempt) {
        return;
      }
      post(payload);
    };
    try {
      if (!kvEnabled()) {
        throw new Error("KV storage is unavailable");
      }
      // Bind writes to the document actually displayed, never the newest props or a page-supplied field.
      const versioned = host.can("artifacts.page");
      const expectedVersion = versioned ? sent?.version : undefined;
      if (
        versioned &&
        (!ready() ||
          expectedVersion === undefined ||
          handoffTimer !== undefined)
      ) {
        throw new Error("Page is not ready");
      }
      const writeTarget =
        expectedVersion === undefined
          ? { artifactId: props.artifactId }
          : { artifactId: props.artifactId, expectedVersion };
      if (op === "get") {
        if (typeof key !== "string") {
          throw new TypeError("Invalid key");
        }
        const res = await host.call("artifacts", "kvGet", {
          artifactId: props.artifactId,
          key,
        });
        reply({
          kind: "kv-result",
          reqId,
          value: res.found ? res.value : null,
        });
      } else if (op === "set") {
        if (typeof key !== "string") {
          throw new TypeError("Invalid key");
        }
        await host.call("artifacts", "kvSet", {
          ...writeTarget,
          key,
          value,
        });
        reply({ kind: "kv-result", reqId, value: true });
      } else if (op === "delete") {
        if (typeof key !== "string") {
          throw new TypeError("Invalid key");
        }
        if (!host.can("artifacts.kvDelete")) {
          throw new Error("KV delete is unavailable");
        }
        await host.call("artifacts", "kvDelete", {
          ...writeTarget,
          key,
        });
        reply({ kind: "kv-result", reqId, value: true });
      } else if (op === "keys") {
        const res = await host.call("artifacts", "kvList", {
          artifactId: props.artifactId,
        });
        reply({ kind: "kv-result", reqId, value: Object.keys(res.entries) });
      } else if (op === "clear") {
        await clearArtifactKv(host, props.artifactId, expectedVersion);
        reply({ kind: "kv-result", reqId, value: true });
      } else {
        throw new Error(`Unsupported KV op: ${op}`);
      }
    } catch (error) {
      reply({ kind: "kv-result", reqId, error: problemText(error) });
    }
  }

  async function connected(): Promise<void> {
    const current = attempt();
    const version = props.version?.();
    const artifactId = props.artifactId;
    if (props.mode === "html") {
      const enabled =
        version !== undefined &&
        host.can("artifacts.runtime") &&
        host.can("artifacts.page");
      try {
        const config = enabled
          ? await host.call("artifacts", "runtime", { artifactId, version })
          : undefined;
        if (disposed || current !== attempt() || !mounted()) {
          return;
        }
        if (version !== props.version?.()) {
          resetInstance();
          return;
        }
        configSent = kvEnabled();
        post({
          kind: "config",
          kvEnabled: configSent,
          resources: host.can("artifacts.resource"),
          ...config,
          hotState,
        });
        hotState = undefined;
      } catch {
        if (!disposed && current === attempt()) {
          problem.set(true);
        }
        return;
      }
    }
    clearTimeout(startup);
    problem.set(false);
    ready.set(true);
  }

  async function invoke(
    kind: "page" | "resource",
    reqId: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const version = sent?.version;
    if (version === undefined || !ready() || handoffTimer !== undefined) {
      return;
    }
    const current = attempt();
    const reply = (answer: object): void => {
      if (!disposed && current === attempt() && sent?.version === version) {
        post({ kind: "rpc-result", reqId, ...answer });
      }
    };
    const artifactId = props.artifactId;
    try {
      if (
        kind === "resource" &&
        host.can("artifacts.resource") &&
        typeof payload.path === "string" &&
        typeof payload.offset === "number"
      ) {
        reply({
          value: await host.call("artifacts", "resource", {
            artifactId,
            version,
            path: payload.path,
            offset: payload.offset,
            ...(payload.module === true ? { module: true } : {}),
          }),
        });
      } else if (
        kind === "page" &&
        host.can("artifacts.page") &&
        host.can("artifacts.runtime")
      ) {
        reply({
          value: await host.call("artifacts", "page", {
            artifactId,
            version,
            call: payload.call as ArtifactPageRequest,
          }),
        });
      } else {
        reply({ error: "Unavailable" });
      }
    } catch (error) {
      const code = error instanceof WireError ? error.problem?.code : undefined;
      reply({ error: code ?? "Artifact operation failed", code });
    }
  }

  function receive({ data }: { data: string }): void {
    if (disposed || data.length > 4 * 1024 * 1024) {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const message = parsed as
      | (Record<string, unknown> & {
          token?: unknown;
          kind?: unknown;
          text?: unknown;
          reqId?: unknown;
          op?: unknown;
          key?: unknown;
          value?: unknown;
        })
      | null;
    if (message?.token !== token) {
      return;
    }
    if (message.kind === "ready") {
      void connected();
    } else if (message.kind === "handoff" && handoffTimer !== undefined) {
      if (
        data.length <= 256 * 1024 &&
        message.value &&
        typeof message.value === "object"
      ) {
        hotState = {
          ...message.value,
          from: { ver: String(sent?.version), seq: sent?.version },
        };
      }
      resetInstance();
    } else if (
      message.kind === "anchor" &&
      props.annotating?.() === true &&
      host.can("artifacts.comments") &&
      sent?.version === props.version?.()
    ) {
      props.onAnchor?.(parseArtifactAnchor(message.anchor) ?? null);
    } else if (
      (message.kind === "resource" || message.kind === "page") &&
      typeof message.reqId === "string"
    ) {
      void invoke(message.kind, message.reqId, message);
    } else if (
      message.kind === "draft" &&
      typeof message.text === "string" &&
      message.text.length <= 8192
    ) {
      const text = message.text.trim();
      if (text) {
        props.onDraft?.(text);
      }
    } else if (
      message.kind === "kv" &&
      typeof message.reqId === "string" &&
      typeof message.op === "string"
    ) {
      void handleKv(
        message.reqId,
        message.op,
        typeof message.key === "string" ? message.key : undefined,
        message.value,
      );
    }
  }

  return (
    <View
      testID={`artifact-webview-${props.mode}`}
      style={{ ...grow, minHeight: 0, alignSelf: "stretch" }}
    >
      <If when={problem()}>
        <View
          style={{
            ...row,
            justifyContent: "space-between",
            gap: space[8],
            padding: space[12],
            borderWidth: 1,
            borderColor: c().border,
            backgroundColor: c().surface,
          }}
        >
          <Label variant="small" tone="muted" style={{ flex: 1 }}>
            {uiText("artifactWebViewUnavailable", { title: props.title })}
          </Label>
          <Button
            label={uiText("retry")}
            icon="refresh"
            tone="ghost"
            onPress={resetInstance}
          />
        </View>
      </If>
      <If when={!problem() && mounted()}>
        <Each of={[attempt()]} key={(n) => String(n)}>
          {() => (
            <WebView
              accessibilityLabel={props.title}
              html={html()}
              incognito
              style={{ flex: 1, minHeight: 0, alignSelf: "stretch" }}
              ref={(node) => {
                frame = node;
              }}
              onMessage={receive}
              onError={() => {
                problem.set(true);
              }}
            />
          )}
        </Each>
      </If>
    </View>
  );
}
