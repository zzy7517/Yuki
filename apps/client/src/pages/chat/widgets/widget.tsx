import { isShowWidgetTool, type RunBlock } from "@yuki/client-contracts";
import type { WebViewRef } from "nsh";
import { cleanup, colorScheme, effect, signal, View, WebView } from "nsh";
import {
  Button,
  colors,
  fontFamily,
  Fonts,
  Label,
  monoFontFamily,
  Revealed,
  row,
  SkeletonBar,
} from "../../../components";
import { space, control, icon } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { showToast } from "../../../components/toast";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import type { OpenArtifactInput } from "../../../services/artifacts";
import { ChatActive } from "../chat-view-memory";
import { widgetDocument } from "./widget-document";

const MAX_CODE = 60_000;
const MAX_HEIGHT = 1_200;
const STREAM_INTERVAL = 120;
const widgetMinHeight = 160;

export function widgetFrom(block: RunBlock) {
  if (
    block.type !== "tool" ||
    !isShowWidgetTool(block.name) ||
    block.status === "failed"
  )
    return undefined;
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
  if (typeof code !== "string" || code.length > MAX_CODE || !code.trim())
    return undefined;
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
}) {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const chatActive = ChatActive();
  const savingArtifact = signal(false);
  const savedArtifact = signal<
    { artifactId: string; title: string; version: number } | undefined
  >(undefined);
  const canSaveArtifact = () =>
    !props.value.streaming &&
    Boolean(props.conversationId && props.messageId) &&
    host.can("artifacts.createFromWidget");

  async function saveAsArtifact(openAfter = false) {
    if (savingArtifact() || !props.conversationId || !props.messageId) return;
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
  const token = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  const html = widgetDocument(token);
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

  function armTimeout() {
    clearTimeout(startup);
    if (!chatActive()) return;
    startup = setTimeout(() => {
      if (!ready() && chatActive()) problem.set(true);
    }, 8_000);
  }
  armTimeout();
  cleanup(() => {
    disposed = true;
    clearTimeout(startup);
    clearTimeout(timer);
  });

  // Freeze and unmount offscreen WebViews when a keep-alive conversation slot is hidden,
  // preserving the measured height placeholder so returning never shifts scroll position.
  let wasChatActive = chatActive();
  effect(() => {
    const active = chatActive();
    if (active === wasChatActive) return;
    wasChatActive = active;
    if (!active) {
      clearTimeout(startup);
      clearTimeout(timer);
      timer = undefined;
      ready.set(false);
      sent = undefined;
      themeSent = undefined;
    } else if (!problem()) {
      armTimeout();
    }
  });

  function retryWidget() {
    problem.set(false);
    ready.set(false);
    height.set(0);
    sent = undefined;
    themeSent = undefined;
    attempt.update((n) => n + 1);
    armTimeout();
  }

  function post(message: object) {
    frame?.postMessage(JSON.stringify({ token, message }));
  }
  function draw() {
    const { code, streaming } = props.value;
    const final = !streaming;
    if (sent?.code === code && sent.final === final) return;
    sent = { code, final };
    post({ kind: "content", html: code, final });
  }
  effect(() => {
    if (!chatActive() || !ready()) return;
    const theme = c();
    // The frame receives family names, not the app's font files. It uses locally installed
    // faces and the same system fallbacks as the app.
    const sans = fontFamily(fonts().interface);
    const mono = monoFontFamily(fonts());
    const themeKey = JSON.stringify([theme, sans, mono]);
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
    const { code, streaming } = props.value;
    if (!code) return;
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

  function receive({ data }: { data: string }) {
    if (disposed || data.length > 50_000) return;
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
    if (message?.token !== token) return;
    if (message.kind === "ready") {
      clearTimeout(startup);
      problem.set(false);
      ready.set(true);
    } else if (
      message.kind === "height" &&
      typeof message.height === "number" &&
      Number.isFinite(message.height)
    ) {
      height.set(Math.min(MAX_HEIGHT, Math.max(0, Math.ceil(message.height))));
    } else if (
      message.kind === "draft" &&
      typeof message.text === "string" &&
      message.text.length <= 8192
    ) {
      const text = message.text.trim();
      if (text) props.onDraft?.(text);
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
      <If when={!problem() && !height()}>
        <View style={{ minHeight: widgetMinHeight }}>
          <Revealed>
            <View
              role="progressbar"
              accessibilityLabel={uiText("drawing", {
                title: props.value.title,
              })}
              accessibilityState={{ busy: true }}
            >
              <SkeletonBar width="100%" height={widgetMinHeight} />
            </View>
          </Revealed>
        </View>
      </If>
      <If when={!problem() && !chatActive() && height() > 0}>
        <View
          testID="widget-offscreen-placeholder"
          style={{
            alignSelf: "stretch",
            height: height(),
          }}
        />
      </If>
      <If when={!problem() && chatActive()}>
        <Each of={[attempt()]} key={(n) => String(n)}>
          {() => (
            <WebView
              accessibilityLabel={props.value.title}
              html={html}
              incognito
              style={{
                alignSelf: "stretch",
                height: Math.max(1, height()),
              }}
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
