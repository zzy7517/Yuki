import type { OperationResults } from "@eta/client-contracts";
import { effect, signal, View } from "nsh";
import { Button, Field, Label, row } from "../../components";
import { control, space } from "../../components/tokens";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { problemText } from "../../services/problem-text";

type Actions = OperationResults["sessions"]["nativeActions"];
type Mode = keyof Actions;

const example = JSON.stringify(
  {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  },
  null,
  2,
);
const schemaHeight = 144;

/** Every operation is explicit. Reading the member list alone never starts a CLI. */
export function NativeActions(props: {
  session: string;
  busy: boolean;
  title: string;
}) {
  const host = useHost();
  const expanded = signal(false);
  const available = signal<Actions | undefined>(undefined);
  const mode = signal<Mode | undefined>(undefined);
  const confirming = signal(false);
  const canExport = () =>
    host.can("sessions.exportVoyage") &&
    !!host.section("sessions." + props.session, "liveFacts");
  const working = signal(false);
  const branch = signal("");
  const question = signal("");
  const prompt = signal("");
  const schema = signal(example);
  const answer = signal("");
  const failed = signal("");
  let generation = 0;
  effect(() => {
    const session = props.session;
    generation++;
    expanded.set(false);
    confirming.set(false);
    available.set(undefined);
    mode.set(undefined);
    working.set(false);
    branch.set("");
    question.set("");
    prompt.set("");
    schema.set(example);
    answer.set("");
    failed.set("");
    return () => {
      if (session === props.session) generation++;
    };
  });

  function run(task: () => Promise<string>) {
    const token = generation;
    working.set(true);
    failed.set("");
    answer.set("");
    void task()
      .then((text) => {
        if (generation === token) answer.set(text);
      })
      .catch((error) => {
        if (generation === token) failed.set(problemText(error));
      })
      .finally(() => {
        if (generation === token) working.set(false);
      });
  }

  function toggle() {
    confirming.set(false);
    expanded.set(!expanded());
    if (!expanded() || working() || available()) return;
    const session = props.session;
    const token = generation;
    run(async () => {
      const reply = await host.call(
        "sessions",
        "nativeActions",
        { session },
        { timeoutMs: 60_000 },
      );
      if (generation === token) available.set(reply);
      return "";
    });
  }

  function choose(next: Mode) {
    confirming.set(false);
    mode.set(next);
    answer.set("");
    failed.set("");
    if (next === "fork" && !branch())
      branch.set(uiText("branchChatName", { name: props.title }).slice(0, 160));
  }
  const value = () =>
    mode() === "fork"
      ? branch()
      : mode() === "sideQuestion"
        ? question()
        : prompt();
  const locked = () =>
    working() ||
    !value().trim() ||
    (mode() === "structuredOutput" && !schema().trim()) ||
    (mode() === "fork" && props.busy);
  function submit() {
    const session = props.session;
    if (locked()) return;
    run(async () => {
      if (mode() === "fork") {
        const fork = await host.call(
          "sessions",
          "fork",
          { session, name: branch() },
          { timeoutMs: 240_000 },
        );
        return uiText("branchCreated", { name: fork.name });
      }
      if (mode() === "sideQuestion") {
        const result = await host.call(
          "sessions",
          "sideQuestion",
          { session, question: question() },
          { timeoutMs: 120_000 },
        );
        const usage = result.usage;
        return (
          result.answer +
          (usage
            ? "\n" +
              uiText("runtimeUsage", {
                input: String(usage.input),
                output: String(usage.output),
              })
            : "")
        );
      }
      const result = await host.call(
        "sessions",
        "structuredOutput",
        {
          session,
          prompt: prompt(),
          schema: schema(),
        },
        { timeoutMs: 150_000 },
      );
      return result.json;
    });
  }

  function save() {
    if (working()) return;
    if (!confirming()) {
      mode.set(undefined);
      answer.set("");
      failed.set("");
      confirming.set(true);
      return;
    }
    confirming.set(false);
    const session = props.session;
    run(async () => {
      const result = await host.call(
        "sessions",
        "exportVoyage",
        { session, confirmed: true },
        { timeoutMs: 120_000 },
      );
      return (
        uiText("voyageSaved", { count: String(result.count) }) +
        "\n" +
        result.path
      );
    });
  }

  const names = {
    fork: "branchChat",
    sideQuestion: "sideQuestion",
    structuredOutput: "structuredOutput",
  } as const;
  const modes: Mode[] = ["fork", "sideQuestion", "structuredOutput"];
  return (
    <If when={host.can("sessions.nativeActions")}>
      <View style={{ gap: space[4] }}>
        <Button
          label={uiText("sessionActions")}
          size={control.sm}
          tone="ghost"
          labelVariant="caption"
          onPress={toggle}
        />
        <If when={expanded()}>
          <If when={available()}>
            <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
              <Each of={modes.filter((key) => available()?.[key])}>
                {(item) => (
                  <Button
                    label={uiText(names[item()])}
                    size={control.sm}
                    tone={mode() === item() ? "primary" : "ghost"}
                    disabled={working()}
                    onPress={() => choose(item())}
                  />
                )}
              </Each>
            </View>
            <If when={!canExport() && !modes.some((key) => available()?.[key])}>
              <Label tone="muted" variant="caption">
                {uiText("noSessionActions")}
              </Label>
            </If>
          </If>
          <If when={mode()}>
            {(current) => (
              <View style={{ gap: space[4] }}>
                <Label tone="muted" variant="caption">
                  {uiText(
                    current() === "fork"
                      ? "branchHint"
                      : current() === "sideQuestion"
                        ? "sideHint"
                        : "structuredHint",
                  )}
                </Label>
                <Field
                  label={uiText(
                    current() === "fork"
                      ? "branchNameField"
                      : current() === "sideQuestion"
                        ? "sideQuestionField"
                        : "jsonPromptField",
                  )}
                  value={value()}
                  multiline={current() !== "fork"}
                  maxLength={current() === "fork" ? 160 : 64_000}
                  readonly={working()}
                  onChange={(text) =>
                    current() === "fork"
                      ? branch.set(text)
                      : current() === "sideQuestion"
                        ? question.set(text)
                        : prompt.set(text)
                  }
                  style={{
                    height: current() === "fork" ? control.lg : space[64],
                  }}
                />
                <If when={current() === "structuredOutput"}>
                  <Label variant="caption" tone="muted">
                    {uiText("jsonSchemaLabel")}
                  </Label>
                  <Field
                    label={uiText("jsonSchemaLabel")}
                    multiline
                    readonly={working()}
                    value={schema()}
                    maxLength={16_384}
                    onChange={schema.set}
                    style={{ height: schemaHeight }}
                  />
                </If>
                <Button
                  label={uiText(
                    current() === "fork" ? "createBranchChat" : "askSeparately",
                  )}
                  size={control.md}
                  disabled={locked()}
                  onPress={submit}
                />
              </View>
            )}
          </If>
          <If when={canExport()}>
            <If when={confirming()}>
              <Label variant="caption" tone="warning">
                {uiText("voyageHint")}
              </Label>
            </If>
            <Button
              size={control.sm}
              tone="ghost"
              disabled={working()}
              label={uiText(confirming() ? "confirmVoyage" : "exportVoyage")}
              onPress={save}
            />
          </If>
          <If when={working()}>
            <Label variant="caption" tone="muted">
              {uiText("sessionActionBusy")}
            </Label>
          </If>
          <If when={failed()}>
            <Label variant="caption" tone="warning">
              {failed()}
            </Label>
          </If>
          <If when={answer()}>
            <View selectable>
              <Label variant="small" mono={mode() === "structuredOutput"}>
                {answer()}
              </Label>
            </View>
          </If>
        </If>
      </View>
    </If>
  );
}
