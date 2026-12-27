import {
  Button,
  colors,
  fontFamily,
  Fonts,
  Label,
  monoFontFamily,
  row,
  Screen as useScreen,
  space,
  control,
  icon,
} from "../../../ui";
import { isShowWidgetTool, type RunBlock } from "@yuki/client-contracts";
import {
  type WebViewRef,
  cleanup,
  colorScheme,
  computed,
  effect,
  signal,
  untracked,
  View,
  WebView,
  type JSX,
} from "nsh";

import { Revealed, SkeletonBar } from "../../../components";

import { uiText } from "../../../i18n";
import { showToast } from "../../../components/toast";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import type { OpenArtifactInput } from "../../../services/artifacts";
import { TimelineRowVisibility } from "../timeline-visibility";
import { widgetDocument, type WidgetInitialPayload } from "./widget-document";

const MAX_CODE = 60_000;
const MAX_HEIGHT = 1200;
const STREAM_INTERVAL = 120;
const widgetMinHeight = 160;
const MAX_ACTIVE_WIDGET_WEBVIEWS_DESKTOP = 4;
const MAX_ACTIVE_WIDGET_WEBVIEWS_PHONE = 2;
const MAX_REMEMBERED_HEIGHTS = 256;

/** Bounded LRU tracking live timeline widget WebViews so offscreen widgets do not pile up OS processes. */
const widgetLruOrder: string[] = [];
const widgetLruVersion = signal(0);

function touchWidgetLru(instanceId: string, cap: number): void {
  const index = widgetLruOrder.indexOf(instanceId);
  if (index !== -1) {
    widgetLruOrder.splice(index, 1);
  }
  widgetLruOrder.push(instanceId);
  while (widgetLruOrder.length > cap) {
    widgetLruOrder.shift();
  }
  widgetLruVersion.update((n) => n + 1);
}

function releaseWidgetLru(instanceId: string): void {
  const index = widgetLruOrder.indexOf(instanceId);
  if (index >= 0) {
    widgetLruOrder.splice(index, 1);
    widgetLruVersion.update((n) => n + 1);
  }
}

function isInWidgetLru(instanceId: string): boolean {
  widgetLruVersion();
  return widgetLruOrder.includes(instanceId);
}

/** Bounded LRU remembering measured final heights across conversation reopenings to avoid layout jumps. */
const rememberedHeights = new Map<string, number>();

function readRememberedHeight(key: string): number | undefined {
  const cached = rememberedHeights.get(key);
  if (cached === undefined) {
    return undefined;
  }
  rememberedHeights.delete(key);
  rememberedHeights.set(key, cached);
  return cached;
}

function rememberWidgetHeight(key: string, value: number): void {
  if (value <= 0) {
    return;
  }
  rememberedHeights.delete(key);
  rememberedHeights.set(key, value);
  while (rememberedHeights.size > MAX_REMEMBERED_HEIGHTS) {
    const oldest = rememberedHeights.keys().next().value;
    if (oldest === undefined) {
      break;
    }
    rememberedHeights.delete(oldest);
  }
}

function newBridgeToken(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

export function widgetFrom(
  block: RunBlock,
): { id: string; title: string; code: string; streaming: boolean } | undefined {
  if (
    block.type !== "tool" ||
    !isShowWidgetTool(block.name) ||
    block.status === "failed"
  ) {
    return undefined;
  }
  const details = block.details as
    | { widget_code?: unknown; title?: unknown }
    | undefined;
  const input = block.input as
    | { widget_code?: unknown; title?: unknown }
    | undefined;
  const source =
    block.status === "completed" && typeof details?.widget_code === "string"
      ? details
      : input;
  const code = source?.widget_code;
  if (typeof code !== "string" || code.length > MAX_CODE || !code.trim()) {
    return undefined;
  }
  const title =
    typeof source?.title === "string" && source.title.trim()
      ? source.title
      : typeof input?.title === "string" && input.title.trim()
        ? input.title
        : uiText("defaultWidgetTitle");
  return {
    id: block.id,
    title,
    code,
    streaming: block.status === "running",
  };
}

export function Widget(props: {
  value: NonNullable<ReturnType<typeof widgetFrom>>;
  conversationId?: string | undefined;
  messageId?: string | undefined;
  onDraft?: (text: string) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const screen = useScreen();
  const visibility = TimelineRowVisibility();
  const instanceId = `widget:${props.value.id}:${crypto.randomUUID()}`;
  const heightKey = (): string =>
    `${props.value.id}\0${String(props.value.code.length)}`;
  const placeholderHeight = (): number =>
    Math.max(widgetMinHeight, readRememberedHeight(heightKey()) ?? 0);
  const nearViewport = computed(() => {
    if (
      props.value.streaming ||
      props.messageId === undefined ||
      props.messageId === ""
    ) {
      return true;
    }
    return visibility.isNearViewport(props.messageId);
  });
  const savingArtifact = signal(false);
  const savedArtifact = signal<
    { artifactId: string; title: string; version: number } | undefined
  >();
  const canSaveArtifact = (): boolean =>
    !props.value.streaming &&
    Boolean(props.conversationId && props.messageId) &&
    host.can("artifacts.createFromWidget");

  async function saveAsArtifact(openAfter = false): Promise<void> {
    if (
      savingArtifact() ||
      props.conversationId === undefined ||
      props.conversationId === "" ||
      props.messageId === undefined ||
      props.messageId === ""
    ) {
      return;
    }
    const existing = savedArtifact();
    if (existing) {
      props.onOpenArtifact?.({
        artifactId: existing.artifactId,
        title: existing.title,
        kind: "html",
        version: existing.version,
        mode: "preview",
      });
      return;
    }
    savingArtifact.set(true);
    try {
      const result = await host.call("artifacts", "createFromWidget", {
        conversationId: props.conversationId,
        messageId: props.messageId,
        blockId: props.value.id,
        title: props.value.title,
        fallbackCode: props.value.code,
      });
      const created = {
        artifactId: result.artifact.id,
        title: result.artifact.title,
        version: result.version.version,
      };
      savedArtifact.set(created);
      showToast({ title: uiText("artifactSavedFromWidget") });
      if (openAfter) {
        props.onOpenArtifact?.({
          artifactId: created.artifactId,
          title: created.title,
          kind: "html",
          version: created.version,
          mode: "preview",
        });
      }
    } catch (error) {
      showToast({
        title: uiText("artifactSaveFailed"),
        body: problemText(error),
        tone: "red",
      });
    } finally {
      savingArtifact.set(false);
    }
  }
  let token = newBridgeToken();
  let mountHtml = widgetDocument(token);
  const ready = signal(false);
  const height = signal(0);
  const problem = signal(false);
  const attempt = signal(0);
  let frame: WebViewRef | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let startup: ReturnType<typeof setTimeout> | undefined;
  let sent: { code: string; final: boolean } | undefined;
  let themeSent: string | undefined;
  let disposed = false;

  function currentThemeSnapshot(): {
    payload: WidgetInitialPayload["theme"];
    key: string;
  } {
    const theme = c();
    const mode = colorScheme();
    // The frame receives family names, not the app's font files. It uses locally installed
    // faces and the same system fallbacks as the app.
    const sans = fontFamily(fonts().interface);
    const mono = monoFontFamily(fonts());
    return {
      key: JSON.stringify([theme, sans, mono, mode]),
      payload: {
        mode,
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
      },
    };
  }

  function prepareMountDocument(): void {
    token = newBridgeToken();
    const { payload: themePayload, key: themeKey } = untracked(() =>
      currentThemeSnapshot(),
    );
    const value = untracked(() => props.value);
    const inlineContent =
      !value.streaming && value.code
        ? { html: value.code, final: true }
        : undefined;
    mountHtml = widgetDocument(token, {
      theme: themePayload,
      ...(inlineContent ? { content: inlineContent } : {}),
    });
    themeSent = themeKey;
    sent = inlineContent ? { code: value.code, final: true } : undefined;
  }

  function armTimeout(): void {
    clearTimeout(startup);
    startup = setTimeout(() => {
      if (!ready() && mounted()) {
        problem.set(true);
      }
    }, 8000);
  }

  // Keep visible timeline widgets in the bounded LRU (desktop: 4, phone: 2).
  effect(() => {
    const cap =
      screen() === "phone"
        ? MAX_ACTIVE_WIDGET_WEBVIEWS_PHONE
        : MAX_ACTIVE_WIDGET_WEBVIEWS_DESKTOP;
    if (nearViewport()) {
      untracked(() => {
        touchWidgetLru(instanceId, cap);
      });
    }
  });

  const mounted = (): boolean => nearViewport() || isInWidgetLru(instanceId);

  cleanup(() => {
    disposed = true;
    clearTimeout(startup);
    clearTimeout(timer);
    releaseWidgetLru(instanceId);
  });

  let wasMounted = false;
  effect(() => {
    const now = mounted();
    untracked(() => {
      if (now && !wasMounted) {
        wasMounted = true;
        frame = undefined;
        problem.set(false);
        ready.set(false);
        height.set(0);
        prepareMountDocument();
        attempt.update((n) => n + 1);
        armTimeout();
      } else if (!now && wasMounted) {
        wasMounted = false;
        clearTimeout(startup);
        clearTimeout(timer);
        timer = undefined;
        frame = undefined;
        ready.set(false);
        sent = undefined;
        themeSent = undefined;
      }
    });
  });

  function retryWidget(): void {
    clearTimeout(timer);
    timer = undefined;
    frame = undefined;
    problem.set(false);
    ready.set(false);
    height.set(0);
    prepareMountDocument();
    attempt.update((n) => n + 1);
    armTimeout();
  }

  function post(message: object): void {
    frame?.postMessage(JSON.stringify({ token, message }));
  }
  function draw(): void {
    const { code, streaming } = props.value;
    const final = !streaming;
    if (sent?.code === code && sent.final === final) {
      return;
    }
    sent = { code, final };
    post({ kind: "content", html: code, final });
  }
  effect(() => {
    if (!ready() || !mounted()) {
      return;
    }
    const { payload: themePayload, key: themeKey } = currentThemeSnapshot();
    if (themeKey !== themeSent) {
      themeSent = themeKey;
      post({ kind: "theme", ...themePayload });
    }
    const { code, streaming } = props.value;
    if (!code) {
      return;
    }
    if (!streaming) {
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

  function receive({ data }: { data: string }): void {
    if (disposed || data.length > 50_000) {
      return;
    }
    let result: unknown;
    try {
      result = JSON.parse(data);
    } catch {
      return;
    }
    const message = result as {
      token?: unknown;
      kind?: unknown;
      height?: unknown;
      text?: unknown;
    } | null;
    if (message?.token !== token) {
      return;
    }
    if (message.kind === "ready") {
      clearTimeout(startup);
      problem.set(false);
      ready.set(true);
    } else if (
      message.kind === "height" &&
      typeof message.height === "number" &&
      Number.isFinite(message.height)
    ) {
      const nextHeight = Math.min(
        MAX_HEIGHT,
        Math.max(0, Math.ceil(message.height)),
      );
      height.set(nextHeight);
      if (nextHeight > 0 && !props.value.streaming) {
        rememberWidgetHeight(heightKey(), nextHeight);
      }
    } else if (
      message.kind === "draft" &&
      typeof message.text === "string" &&
      message.text.length <= 8192
    ) {
      const text = message.text.trim();
      if (text) {
        props.onDraft?.(text);
      }
    }
  }

  return (
    <View style={{ alignSelf: "stretch", minWidth: 0, gap: space[4] }}>
      <If when={canSaveArtifact()}>
        <View
          testID="widget-artifact-bar"
          style={{
            ...row,
            justifyContent: "flex-end",
            gap: space[4],
          }}
        >
          <If
            when={savedArtifact()}
            else={
              <>
                <Button
                  label={
                    savingArtifact()
                      ? uiText("artifactSavingFromWidget")
                      : uiText("artifactSaveFromWidget")
                  }
                  icon="artifact"
                  tone="ghost"
                  size={control.sm}
                  iconSize={icon.sm}
                  labelVariant="caption"
                  busy={savingArtifact()}
                  disabled={savingArtifact()}
                  onPress={() => void saveAsArtifact(false)}
                />
                <If when={Boolean(props.onOpenArtifact)}>
                  <Button
                    label={uiText("artifactExpandInTab")}
                    icon="external"
                    tone="ghost"
                    size={control.sm}
                    iconSize={icon.sm}
                    labelVariant="caption"
                    disabled={savingArtifact()}
                    onPress={() => void saveAsArtifact(true)}
                  />
                </If>
              </>
            }
          >
            {(saved) => (
              <Button
                label={uiText("artifactOpenInTab")}
                icon="artifact"
                tone="ghost"
                size={control.sm}
                iconSize={icon.sm}
                labelVariant="caption"
                onPress={() =>
                  props.onOpenArtifact?.({
                    artifactId: saved().artifactId,
                    title: saved().title,
                    kind: "html",
                    version: saved().version,
                    mode: "preview",
                  })
                }
              />
            )}
          </If>
        </View>
      </If>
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
            {uiText("unavailable", { title: props.value.title })}
          </Label>
          <Button
            label={uiText("retry")}
            icon="refresh"
            onPress={retryWidget}
          />
        </View>
      </If>
      <If when={!problem() && (!mounted() || !height())}>
        <View style={{ minHeight: placeholderHeight() }}>
          <If when={mounted()}>
            <Revealed>
              <View
                role="progressbar"
                accessibilityLabel={uiText("drawing", {
                  title: props.value.title,
                })}
                accessibilityState={{ busy: true }}
              >
                <SkeletonBar width="100%" height={placeholderHeight()} />
              </View>
            </Revealed>
          </If>
        </View>
      </If>
      <If when={!problem() && mounted()}>
        <Each of={[attempt()]} key={(n) => String(n)}>
          {() => (
            <WebView
              accessibilityLabel={props.value.title}
              html={mountHtml}
              incognito
              style={{
                alignSelf: "stretch",
                height: Math.max(1, height()),
              }}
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
