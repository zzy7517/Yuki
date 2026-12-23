/**
 * Full-height dual-layer sandbox WebView host for HTML and read-only SVG artifacts.
 *
 * - Bridges theme tokens, 120ms streaming DOM patches, `window.yuki.sendPrompt`, and V2
 *   per-artifact `window.yuki.kv` operations (`artifacts.kvGet/kvSet/kvDelete/kvList`).
 * - Applies an LRU eviction cap to inactive HTML WebViews so keeping many tabs open does not
 *   accumulate unbounded OS WebView processes.
 */
import type { WebViewRef } from "nsh";
import { cleanup, colorScheme, effect, signal, View, WebView } from "nsh";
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
} from "../../../components";
import { space } from "../../../components/tokens";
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
const STARTUP_TIMEOUT_MS = 8_000;
const MAX_ACTIVE_HTML_WEBVIEWS_DESKTOP = 3;
const MAX_ACTIVE_HTML_WEBVIEWS_PHONE = 1;

/** Shared LRU registry tracking mounted HTML artifact WebViews so inactive ones unmount cleanly. */
const htmlLruOrder: string[] = [];
const htmlLruVersion = signal(0);

function touchHtmlLru(instanceId: string, cap: number) {
  const index = htmlLruOrder.indexOf(instanceId);
  if (index >= 0) htmlLruOrder.splice(index, 1);
  htmlLruOrder.push(instanceId);
  while (htmlLruOrder.length > cap) {
    htmlLruOrder.shift();
  }
  htmlLruVersion.update((n) => n + 1);
}

function releaseHtmlLru(instanceId: string) {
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

export function ArtifactWebViewFrame(props: {
  artifactId: string;
  title: string;
  mode: ArtifactWebViewMode;
  code: () => string;
  streaming?: () => boolean;
  svgBackground?: () => SvgBackgroundMode;
  active?: () => boolean;
  reloadKey?: () => number;
  onDraft?: (text: string) => void;
}) {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const screen = useScreen();
  const instanceId = `${props.mode}:${props.artifactId}:${crypto.randomUUID()}`;
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const html =
    props.mode === "svg"
      ? artifactSvgDocument(token)
      : artifactHtmlDocument(token);

  const ready = signal(false);
  const problem = signal(false);
  const attempt = signal(0);
  let frame: WebViewRef | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let sent:
    | { code: string; final: boolean; bg?: SvgBackgroundMode }
    | undefined;
  let themeSent: string | undefined;
  let configSent: boolean | undefined;
  let lastReloadKey = props.reloadKey?.() ?? 0;
  let disposed = false;

  // Keep this HTML WebView in the LRU while active (desktop: 3, phone: 1).
  effect(() => {
    if (props.mode !== "html") return;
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
    clearTimeout(startup);
    clearTimeout(timer);
    if (props.mode === "html") releaseHtmlLru(instanceId);
  });

  const mounted = () =>
    props.mode !== "html" ||
    props.active === undefined ||
    props.active() ||
    isInHtmlLru(instanceId);

  function armTimeout() {
    clearTimeout(startup);
    startup = setTimeout(() => {
      if (!ready() && mounted()) problem.set(true);
    }, STARTUP_TIMEOUT_MS);
  }

  function resetInstance() {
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
      resetInstance();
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
      clearTimeout(startup);
      clearTimeout(timer);
      timer = undefined;
      ready.set(false);
      frame = undefined;
    }
  });

  function post(message: object) {
    frame?.postMessage(JSON.stringify({ token, message }));
  }

  const kvEnabled = () =>
    props.mode === "html" &&
    host.can("artifacts.kvGet") &&
    host.can("artifacts.kvSet") &&
    host.can("artifacts.kvList") &&
    (host.can("artifacts.kvClear") || host.can("artifacts.kvDelete"));

  function draw(reset = false) {
    const code = props.code();
    if (props.mode === "svg") {
      const bg = props.svgBackground?.() ?? "light";
      if (!reset && sent?.code === code && sent.bg === bg) return;
      sent = { code, final: true, bg };
      post({ kind: "svg", svg: code, bg });
      return;
    }
    const final = !(props.streaming?.() ?? false);
    if (!reset && sent?.code === code && sent.final === final) return;
    // Remount the WebView on finalized version switches so scripts run in a clean JS realm
    // without const/let redeclaration errors or leaked timers from the previous version.
    if (!reset && sent !== undefined && sent.final && sent.code !== code) {
      resetInstance();
      return;
    }
    sent = { code, final };
    post({ kind: "content", html: code, final, reset });
  }

  effect(() => {
    if (!ready() || !mounted()) return;
    if (props.mode === "html") {
      const canKv = kvEnabled();
      if (configSent !== canKv) {
        configSent = canKv;
        post({ kind: "config", kvEnabled: canKv });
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
    if (!code) return;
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

  async function handleKv(
    reqId: string,
    op: string,
    key?: string,
    value?: unknown,
  ) {
    const myAttempt = attempt();
    const reply = (payload: object) => {
      if (disposed || attempt() !== myAttempt) return;
      post(payload);
    };
    try {
      if (!kvEnabled()) throw new Error("KV storage is unavailable");
      if (op === "get") {
        if (typeof key !== "string") throw new Error("Invalid key");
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
        if (typeof key !== "string") throw new Error("Invalid key");
        await host.call("artifacts", "kvSet", {
          artifactId: props.artifactId,
          key,
          value,
        });
        reply({ kind: "kv-result", reqId, value: true });
      } else if (op === "delete") {
        if (typeof key !== "string") throw new Error("Invalid key");
        if (!host.can("artifacts.kvDelete")) {
          throw new Error("KV delete is unavailable");
        }
        await host.call("artifacts", "kvDelete", {
          artifactId: props.artifactId,
          key,
        });
        reply({ kind: "kv-result", reqId, value: true });
      } else if (op === "keys") {
        const res = await host.call("artifacts", "kvList", {
          artifactId: props.artifactId,
        });
        reply({ kind: "kv-result", reqId, value: Object.keys(res.entries) });
      } else if (op === "clear") {
        await clearArtifactKv(host, props.artifactId);
        reply({ kind: "kv-result", reqId, value: true });
      } else {
        throw new Error(`Unsupported KV op: ${op}`);
      }
    } catch (error) {
      reply({ kind: "kv-result", reqId, error: problemText(error) });
    }
  }

  function receive({ data }: { data: string }) {
    if (disposed || data.length > 100_000) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const message = parsed as {
      token?: unknown;
      kind?: unknown;
      text?: unknown;
      reqId?: unknown;
      op?: unknown;
      key?: unknown;
      value?: unknown;
    } | null;
    if (message?.token !== token) return;
    if (message.kind === "ready") {
      clearTimeout(startup);
      problem.set(false);
      ready.set(true);
    } else if (
      message.kind === "draft" &&
      typeof message.text === "string" &&
      message.text.length <= 8192
    ) {
      const text = message.text.trim();
      if (text) props.onDraft?.(text);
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
              html={html}
              incognito
              style={{ flex: 1, minHeight: 0, alignSelf: "stretch" }}
              ref={(node) => {
                frame = node;
              }}
              onMessage={receive}
              onError={() => problem.set(true)}
            />
          )}
        </Each>
      </If>
    </View>
  );
}
