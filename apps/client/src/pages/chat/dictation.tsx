import { Button, Label, row, control, space } from "../../ui";
import {
  MAX_DICTATION_BYTES,
  type DictationReply,
} from "@yuki/client-contracts";
import { Picker, signal, View, effect, type JSX } from "nsh";

import { localizedText as t } from "../../i18n";
import { useHost } from "../../services/host";

type Catalog = Extract<DictationReply, { sources: unknown }>;
/** A mono PCM16 stream at 16 kHz uses 32,000 bytes per second after the WAV header. */
function recordingLimit(options: Catalog): number {
  const payloadBytes =
    Math.min(MAX_DICTATION_BYTES, options.maxAudioBytes) - 44;
  return Math.min(
    options.maxDurationSeconds,
    Math.floor(payloadBytes / 32_000),
  );
}

export function Dictation(props: {
  agentId: string;
  conversationId: string;
  insert: (text: string) => void;
}): JSX.Element {
  const host = useHost();
  const catalog = signal<Catalog | undefined>();
  const busy = signal(false);
  const note = signal("");
  let generation = 0;
  effect(() => {
    const key = props.agentId + props.conversationId;
    generation++;
    catalog.set(undefined);
    busy.set(false);
    note.set("");
    return (): void => {
      if (key) {
        generation++;
      }
    };
  });
  async function run(source?: Catalog["sources"][number]): Promise<void> {
    if (busy()) {
      return;
    }
    const token = generation;
    const target = {
      conversationId: props.conversationId,
      agentId: props.agentId,
    };
    busy.set(true);
    note.set("");
    try {
      let data: string | undefined;
      if (source) {
        const chosen = await Picker.pickFiles({
          filters: [{ name: "WAV", extensions: ["wav"] }],
        });
        const file = chosen[0]?.file;
        if (!file || token !== generation) {
          return;
        }
        if (
          file.size > Math.min(catalog()!.maxAudioBytes, MAX_DICTATION_BYTES)
        ) {
          note.set(t("Recording is too large", "音频超出大小限制"));
          return;
        }
        data = Buffer.from(new Uint8Array(await file.arrayBuffer())).toString(
          "base64",
        );
      }
      if (token !== generation) {
        return;
      }
      const result = await host.call<DictationReply>(
        "conversations",
        "dictation",
        {
          ...target,
          ...(source ? { id: source.id, location: source.location, data } : {}),
        },
        { timeoutMs: 95_000 },
      );
      if (token !== generation) {
        return;
      }
      if (result.kind === "unsupported") {
        note.set(result.reason);
      } else if (result.kind === "unavailable") {
        note.set(t("Cannot transcribe", "转写失败") + " · " + result.code);
      } else if ("text" in result) {
        props.insert(result.text);
        catalog.set(undefined);
      } else {
        catalog.set(result);
        if (result.sources.length === 0) {
          note.set(t("No recognizer available", "没有可用识别器"));
        }
      }
    } catch {
      if (token === generation) {
        note.set(
          t("Could not read recording or recognizer", "无法读取录音或识别器"),
        );
      }
    } finally {
      if (token === generation) {
        busy.set(false);
      }
    }
  }
  return (
    <View style={{ gap: space[4] }}>
      <View style={{ ...row, gap: space[4] }}>
        <Button
          tone="ghost"
          size={control.sm}
          disabled={busy()}
          label={
            busy()
              ? t("Working…", "处理中…")
              : catalog()
                ? t("Hide dictation", "收起听写")
                : t("Dictate from WAV", "WAV 听写")
          }
          onPress={() => {
            if (catalog()) {
              catalog.set(undefined);
              note.set("");
            } else {
              void run();
            }
          }}
        />
        <Label variant="caption" tone="muted" style={{ flex: 1 }}>
          {note()}
        </Label>
      </View>
      <If when={catalog()}>
        {(options) => (
          <View style={{ gap: space[4] }}>
            <Label variant="caption" tone="muted">
              {`${t(
                "Choose a recognizer, then a mono 16 kHz PCM16 WAV. Audio goes to the agent’s machine. Cloud or unknown sources may upload it and incur charges.",
                "选择识别器和 16 kHz 单声道 PCM16 WAV。音频会发往智能体所在机器，云端或未知来源可能上传音频并产生费用。",
              )} ≤ ${recordingLimit(options())} s`}
            </Label>
            <Each of={options().sources}>
              {(source) => (
                <Button
                  tone="plain"
                  size={control.sm}
                  disabled={busy() || source().state !== "ready"}
                  label={[
                    source().displayName,
                    source().location === "cloud"
                      ? t("Cloud", "云端")
                      : source().location === "host-local"
                        ? t("Agent machine", "智能体所在机器")
                        : t("Unknown", "未知"),
                    source().state === "ready"
                      ? t("Choose WAV", "选取 WAV")
                      : source().state,
                  ].join(" · ")}
                  onPress={() => void run(source())}
                />
              )}
            </Each>
          </View>
        )}
      </If>
    </View>
  );
}
