import type { AgentResults } from "@eta/client-contracts";
import {
  AnimatedValue,
  effect,
  Picker,
  reduceMotion,
  signal,
  untracked,
  View,
} from "nsh";
import { Button, Label, row } from "../../../components";
import { AgentFace } from "../../../components/agent-face";
import {
  avatarOf,
  imageSeed,
  pictureDataUrl,
  runtimeSeed,
} from "../../../components/avatar-custom";
import { motion } from "../../../components/motion";
import { showToast } from "../../../components/toast";
import { avatar, control, space } from "../../../components/tokens";
import { localizedText } from "../../../i18n";
import { useHost } from "../../../services/host";
import { problemText } from "../../../services/problem-text";
import { EditorRow } from "./editor-row";

/** The side a picture is scaled down to: four times the largest avatar, for a sharp circle. */
const pictureSide = 160;

/** The avatar row's picker beside its label. */
const avatarFieldWidth = 300;

/** Preview an explicit change immediately. The host keeps the saved avatar and its history. */
export function createAvatarDraw(agentId: string) {
  const host = useHost();
  const saved = (): string => host.agent(agentId)?.avatarSeed ?? "";
  /** The avatar being saved; null once the host's agent wears it, or could not take it. */
  const pending = signal<string | null>(null);
  /** The last avatar the host said it saved. */
  const confirmed = signal<string | null>(null);
  const failure = signal("");
  const opacity = new AnimatedValue(1);

  const worn = (): string => pending() ?? saved();
  // Saved, and the host's agent has it: the host's answer is the avatar from then on.
  effect(() => {
    const next = pending();
    if (next !== null && confirmed() === next && saved() === next) {
      pending.set(null);
    }
  });

  function wear(next: string): void {
    if (next === worn()) {
      return;
    }
    failure.set("");
    pending.set(next);
    if (!reduceMotion()) {
      opacity.set(0);
      void opacity.timing(1, {
        duration: motion.avatarFade,
        easing: motion.open,
      });
    }
    host
      .call<AgentResults["update"]>("agents", "update", {
        agentId,
        avatarSeed: next,
      })
      .then(
        () => confirmed.set(next),
        (problem: unknown) => {
          // A later avatar has taken its place: that one's answer settles it.
          if (untracked(pending) !== next) {
            return;
          }
          pending.set(null);
          failure.set(problemText(problem));
        },
      );
  }

  return { agentId, worn, failure, opacity, wear };
}

type AvatarDraw = ReturnType<typeof createAvatarDraw>;

export function AvatarRow(props: {
  draw: AvatarDraw;
  stacked: boolean;
  phone: boolean;
}) {
  const draw = props.draw;
  const kind = ():
    | "default"
    | "initial"
    | "image"
    | "runtime"
    | "char"
    | "pattern" => avatarOf(draw.worn()).kind;
  const buttonSize = props.phone ? control.touch : control.sm;

  /** A picture of the user's own, scaled down by the picker to what an avatar needs. */
  async function choosePicture(): Promise<void> {
    const unreadable = localizedText(
      "The picture could not be read",
      "没能读取这张图片",
    );
    try {
      const picked = await Picker.pickImages({
        maxDimension: pictureSide,
        quality: 0.85,
      });
      const image = picked[0];
      if (!image) {
        return;
      }
      // The web picker can return undecodable bytes with zero dimensions.
      if (!image.size.width || !image.size.height) {
        showToast({ title: unreadable, tone: "red" });
        return;
      }
      draw.wear(imageSeed(await pictureDataUrl(image.file)));
    } catch (problem) {
      showToast({
        title: unreadable,
        body: problemText(problem),
        tone: "red",
      });
    }
  }
  return (
    <EditorRow
      label={localizedText("Avatar", "头像")}
      stack={props.stacked}
      phone={props.phone}
      width={avatarFieldWidth}
      hint={
        <If when={draw.failure()}>
          <Label variant="small" tone="red">
            {localizedText(
              `The avatar was not saved: ${draw.failure()}`,
              `头像未保存：${draw.failure()}`,
            )}
          </Label>
        </If>
      }
    >
      <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
        <View
          testID={`avatar:${kind()}`}
          style={{ opacity: draw.opacity, flexShrink: 0 }}
        >
          <AgentFace
            id={draw.agentId}
            seed={draw.worn()}
            size={props.phone ? avatar.xl : avatar.lg}
          />
        </View>
        <Button
          label={
            kind() === "image"
              ? localizedText("Change picture", "更换图片")
              : localizedText("Choose picture", "选择图片")
          }
          size={buttonSize}
          onPress={() => void choosePicture()}
        />
        <Button
          label={localizedText("Restore default", "恢复默认头像")}
          tone="ghost"
          size={buttonSize}
          disabled={kind() === "default" || kind() === "runtime"}
          onPress={() => draw.wear(runtimeSeed)}
        />
      </View>
    </EditorRow>
  );
}
