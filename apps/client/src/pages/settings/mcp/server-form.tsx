import type { McpServerView } from "@yuki/client-contracts";
import {
  type JSX,
  type TextStyle,
  computed,
  openUrl,
  signal,
  View,
  windowSize,
} from "nsh";

import { useLibraryEffects } from "../library/controller";

import { uiText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { useHost } from "../../../services/host";
import {
  Button,
  createFieldValidation,
  dialogWidth,
  Field,
  FormField,
  Label,
  Modal,
  Segmented,
  SettingRow,
  ToggleSwitch,
  SmoothScroll,
  colors,
  Fonts,
  monoFontFamily,
  row,
  border,
  icon,
  space,
} from "../../../ui";
import { type ChipAgent, AgentChips } from "../library/agent-chips";

import { SignInBox } from "./sign-in";
import {
  type Draft,
  draftOf,
  emptyDraft,
  nameOk,
  problemOf,
  readServers,
  suggestName,
  type KeyValue,
  line,
} from "./model";
import {
  editorJson,
  formFromLaunch,
  missingValue,
  type ServerEditProblem,
  serverWrites,
} from "./server-edit";

const jsonHeight = 240;
// The hint and actions occupy separate lines on phones.
const footerRoom = 64;
const footerRoomPhone = 96;

/** The host withholds saved secrets. Typing in a blank saved field replaces its value. */
export function ServerForm(props: {
  phone: boolean;
  agents: readonly ChipAgent[];
  primaryId?: string | undefined;
  taken: readonly string[];
  /** Initial values from Discover. */
  start?: Draft;
  existing?: McpServerView;
  onSaved?: (servers: McpServerView[]) => void;
  onClose: () => void;
  onRemove?: () => void;
}): JSX.Element {
  const host = useHost();
  const { notify, online } = useLibraryEffects();
  const existing = props.existing;
  const draft = signal<Draft>(
    props.start ?? (existing ? draftOf(existing) : emptyDraft()),
  );
  const mode = signal<"form" | "json">("form");
  const json = signal("");
  const problem = signal<ServerEditProblem | undefined>();
  const saving = signal(false);
  const hasExplicitName = signal(draft().name.trim() !== "");
  const formHeight = (): number =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2) -
    (props.phone ? footerRoomPhone : footerRoom);
  const stdio = (): boolean => draft().transport === "stdio";
  const fonts = Fonts();
  const c = colors();
  const mono = (): { fontFamily: string } => ({
    fontFamily: monoFontFamily(fonts()),
  });
  const taken = (): string[] =>
    props.taken.filter((name) => name !== existing?.name);
  const missing = (): KeyValue | undefined =>
    problem() === "required" ? missingValue(draft()) : undefined;

  const set = (patch: Partial<Draft>): void => {
    draft.set({ ...draft(), ...patch });
  };
  const setLaunch = (patch: Partial<Draft>): void => {
    const next = { ...draft(), ...patch };
    if (!hasExplicitName()) {
      next.name = suggestName(
        next.transport === "stdio"
          ? [next.command, next.args].join(" ")
          : next.url,
      );
    }
    draft.set(next);
  };
  const setRows = (kind: "env" | "headers", rows: KeyValue[]): void => {
    set({ [kind]: rows });
  };

  const importedServers = computed(() => readServers(json()));
  const switchTo = (next: "form" | "json"): void => {
    if (next === mode()) {
      return;
    }
    if (next === "json") {
      json.set(editorJson(draft(), existing));
    } else {
      const first = importedServers()[0];
      if (!first) {
        problem.set("json");
        return;
      }
      problem.set(undefined);
      draft.set(formFromLaunch(draft(), first, existing));
      hasExplicitName.set(true);
    }
    mode.set(next);
  };

  async function save(): Promise<void> {
    if (!online() || saving()) {
      return;
    }
    const writes = serverWrites(
      draft(),
      taken(),
      existing,
      mode() === "json" ? importedServers() : undefined,
    );
    if (typeof writes === "string") {
      problem.set(writes);
      return;
    }
    problem.set(undefined);
    saving.set(true);
    try {
      const saved: McpServerView[] = [];
      for (const write of writes) {
        const reply = await host.call("mcp", write.action, write.args);
        saved.push(reply.server);
      }
      props.onSaved?.(saved);
      props.onClose();
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      saving.set(false);
    }
  }

  const nameField = createFieldValidation(() => {
    const trimmed = draft().name.trim();
    if (!nameOk(trimmed)) {
      return uiText("mcpNameRule");
    }
    if (taken().includes(trimmed)) {
      return uiText("mcpNameTaken");
    }
    return undefined;
  });
  const urlField = createFieldValidation(() =>
    draft().transport !== "stdio" && problemOf(draft()) === "url"
      ? uiText("mcpUrlRule")
      : undefined,
  );
  const commandField = createFieldValidation(() =>
    draft().transport === "stdio" && problemOf(draft()) === "command"
      ? uiText("mcpCommandNeeded")
      : undefined,
  );

  const form = (): JSX.Element => (
    <View style={{ gap: space[12] }}>
      <FormField
        label={uiText("mcpName")}
        error={
          problem() === "taken"
            ? uiText("mcpNameTaken")
            : problem() === "name"
              ? uiText("mcpNameRule")
              : nameField.error()
        }
      >
        <Field
          label={uiText("mcpName")}
          value={draft().name}
          placeholder={uiText("mcpNamePlaceholder")}
          invalid={
            problem() === "name" ||
            problem() === "taken" ||
            Boolean(nameField.error())
          }
          onBlur={nameField.reveal}
          onChange={(value) => {
            hasExplicitName.set(true);
            set({ name: value });
            problem.set(undefined);
          }}
        />
      </FormField>
      {/* As wide as its three names, not as the form. */}
      <FormField label={uiText("mcpTransport")}>
        <View style={{ alignSelf: "flex-start" }}>
          <Segmented
            options={[
              { value: "stdio", label: uiText("mcpStdio") },
              { value: "http", label: uiText("mcpHttp") },
              { value: "sse", label: uiText("mcpSse") },
            ]}
            value={draft().transport}
            onChange={(value) => {
              setLaunch(
                value === "stdio"
                  ? { transport: value }
                  : { transport: value, direct: false },
              );
            }}
          />
        </View>
      </FormField>
      <If
        when={stdio()}
        else={
          <>
            <FormField
              label={uiText("mcpUrl")}
              error={
                problem() === "url" ? uiText("mcpUrlRule") : urlField.error()
              }
            >
              <Field
                label={uiText("mcpUrl")}
                value={draft().url}
                placeholder="https://mcp.example.com/mcp"
                invalid={problem() === "url" || Boolean(urlField.error())}
                style={mono()}
                onBlur={urlField.reveal}
                onChange={(value) => {
                  setLaunch({ url: value });
                  problem.set(undefined);
                }}
              />
            </FormField>
            <KeyValueEditor
              label={uiText("mcpHeaders")}
              rows={draft().headers}
              onChange={(rows) => {
                setRows("headers", rows);
              }}
            />
            <MissingValue row={missing()} />
          </>
        }
      >
        <>
          <FormField
            label={uiText("mcpCommand")}
            error={
              problem() === "command"
                ? uiText("mcpCommandNeeded")
                : commandField.error()
            }
          >
            <Field
              label={uiText("mcpCommand")}
              value={draft().command}
              placeholder="npx"
              invalid={problem() === "command" || Boolean(commandField.error())}
              style={mono()}
              onBlur={commandField.reveal}
              onChange={(value) => {
                setLaunch({ command: value });
                problem.set(undefined);
              }}
            />
          </FormField>
          <FormField label={uiText("mcpArgs")}>
            <Field
              label={uiText("mcpArgs")}
              value={draft().args}
              placeholder="-y @example/server"
              style={mono()}
              onChange={(value) => {
                setLaunch({ args: value });
              }}
            />
          </FormField>
          <KeyValueEditor
            label={uiText("mcpEnv")}
            rows={draft().env}
            onChange={(rows) => {
              setRows("env", rows);
            }}
          />
          <MissingValue row={missing()} />
          <SettingRow name={uiText("mcpDirect")} hint={uiText("mcpDirectHint")}>
            <ToggleSwitch
              label={uiText("mcpDirect")}
              checked={draft().direct}
              onChange={(value) => {
                set({ direct: value });
              }}
            />
          </SettingRow>
        </>
      </If>
      <SettingRow name={uiText("mcpEnabled")}>
        <ToggleSwitch
          label={uiText("mcpEnabled")}
          checked={draft().enabled}
          onChange={(value) => {
            set({ enabled: value });
          }}
        />
      </SettingRow>
      <If when={props.agents.length > 0}>
        <View style={{ gap: space[8] }}>
          <Label variant="caption">{uiText("mcpAgents")}</Label>
          <AgentChips
            agents={props.agents}
            ticked={draft().agents}
            blocked={(id) => {
              if (
                existing?.diffRuntimes?.length === undefined ||
                !Boolean(existing?.diffRuntimes?.length)
              ) {
                return undefined;
              }
              if (draft().name.trim() !== existing.name) {
                return undefined;
              }
              const target = props.agents.find((agent) => agent.id === id);
              if (!id.startsWith("runtime:")) {
                const person = host.agent(id);
                if (
                  person !== undefined &&
                  person.machineId !== null &&
                  person.machineId !== undefined &&
                  props.primaryId !== undefined &&
                  person.machineId !== props.primaryId
                ) {
                  return undefined;
                }
              }
              const rt = id.startsWith("runtime:")
                ? id.slice(8)
                : (target?.runtime ?? host.agent(id)?.runtime);
              if (
                rt !== undefined &&
                existing.diffRuntimes.some((diff) => diff.runtime === rt)
              ) {
                return uiText("mcpDiffTag");
              }
              return undefined;
            }}
            all
            onChange={(ticked) => {
              set({ agents: ticked });
            }}
          />
        </View>
      </If>
      <FormField label={uiText("mcpAbout")} hint={uiText("mcpAboutHint")}>
        <Field
          label={uiText("mcpAbout")}
          value={draft().about}
          placeholder={uiText("mcpAboutPlaceholder")}
          maxLength={200}
          onChange={(value) => {
            set({ about: value });
          }}
        />
      </FormField>
      <If when={existing !== undefined && existing.transport !== "stdio"}>
        {existing === undefined ? undefined : <SignInBox id={existing.id} />}
      </If>
    </View>
  );

  const hint = (): JSX.Element => (
    <Label
      variant="small"
      tone="muted"
      style={props.phone ? undefined : { flex: 1 }}
    >
      {uiText("mcpSecretsHint")}
    </Label>
  );
  return (
    <Modal
      title={uiText(existing ? "mcpEdit" : "mcpAdd", { name: existing?.name })}
      phone={props.phone}
      width={dialogWidth.lg}
      headerActions={
        <Segmented
          options={[
            { value: "form", label: uiText("mcpModeForm") },
            { value: "json", label: "JSON" },
          ]}
          value={mode()}
          onChange={switchTo}
        />
      }
      dismissible={!saving()}
      onClose={props.onClose}
    >
      <If when={!online()}>
        <Label tone="muted">{uiText("reviewOffline")}</Label>
      </If>
      <SmoothScroll style={{ maxHeight: formHeight() }}>
        <View style={{ gap: space[12], padding: space[16] }}>
          <If when={mode() === "json"} else={form()}>
            <View style={{ gap: space[8] }}>
              <Field
                label={uiText("mcpJsonLabel")}
                value={json()}
                placeholder={uiText("mcpJsonPlaceholder")}
                multiline
                invalid={problem() === "json"}
                style={{ ...mono(), height: jsonHeight, padding: space[8] }}
                onChange={(value) => {
                  json.set(value);
                  problem.set(undefined);
                }}
              />
              <If when={problem() === "json"}>
                <Label variant="small" tone="red">
                  {uiText("mcpJsonProblem")}
                </Label>
              </If>
              <Label variant="small" tone="muted">
                {uiText("mcpJsonHint", { count: importedServers().length })}
              </Label>
            </View>
          </If>
        </View>
      </SmoothScroll>
      <View
        style={{
          borderTopWidth: border.hair,
          borderColor: c().border,
          flexShrink: 0,
          paddingHorizontal: space[16],
          paddingVertical: space[12],
          gap: props.phone ? space[12] : 0,
        }}
      >
        <If when={props.phone}>{hint()}</If>
        <View style={{ ...row, gap: space[8] }}>
          <If when={!props.phone}>{hint()}</If>
          <If when={props.onRemove !== undefined}>
            <Button
              label={uiText("mcpRemove")}
              disabled={!online() || saving()}
              onPress={() => props.onRemove?.()}
            />
          </If>
          <Button
            label={
              mode() === "json" &&
              existing === undefined &&
              importedServers().length > 1
                ? uiText("mcpAddCount", { count: importedServers().length })
                : uiText("mcpSave")
            }
            tone="primary"
            busy={saving()}
            disabled={
              !online() || (mode() === "json" && importedServers().length === 0)
            }
            onPress={() => void save()}
          />
        </View>
      </View>
    </Modal>
  );
}

/** The line a value the server cannot run without is still missing from. */
function MissingValue(props: { row: KeyValue | undefined }): JSX.Element {
  return (
    <If when={props.row}>
      {(row) => (
        <Label variant="small" tone="red">
          {uiText("mcpValueRequired", { name: row().name })}
        </Label>
      )}
    </If>
  );
}

const noLine = (): KeyValue => line({ name: "", value: "", saved: false });

/**
 * The environment or the headers, one line each: a name and its value. A line of a value the
 * host keeps has an empty field where its value is, and what is typed there replaces it. The
 * last line is always an empty one; writing in it makes another.
 */
export function KeyValueEditor(props: {
  label: string;
  rows: readonly KeyValue[];
  onChange: (rows: KeyValue[]) => void;
}): JSX.Element {
  const edit = (at: number, patch: Partial<KeyValue>): void => {
    const next = props.rows.map((one, index) =>
      index === at ? { ...one, ...patch } : { ...one },
    );
    const last = next[next.length - 1];
    if (last === undefined || last.name !== "" || last.value !== "") {
      next.push(noLine());
    }
    props.onChange(next);
  };
  const remove = (at: number): void => {
    const next = props.rows.filter((_, index) => index !== at);
    props.onChange(next.length === 0 ? [noLine()] : next);
  };
  const fonts = Fonts();
  const mono = (): { fontFamily: string } => ({
    fontFamily: monoFontFamily(fonts()),
  });
  return (
    <View style={{ gap: space[4] }}>
      <Label variant="caption">{props.label}</Label>
      <Each of={props.rows} key={(one) => one.id}>
        {(one) => {
          const at = (): number =>
            props.rows.findIndex((other) => other.id === one().id);
          return (
            <View style={{ ...row, gap: space[4], alignItems: "center" }}>
              <Field
                label={`${props.label}: ${uiText("mcpKeyName")}`}
                value={one().name}
                placeholder={uiText("mcpKeyName")}
                style={{ ...mono(), flex: 1 } as TextStyle}
                onChange={(value) => {
                  edit(at(), { name: value });
                }}
              />
              <Field
                label={`${props.label}: ${uiText("mcpKeyValue")}${one().name === "" ? "" : ` ${one().name}`}`}
                value={one().value}
                placeholder={
                  one().saved
                    ? uiText("mcpValueSaved")
                    : (one().hint ?? uiText("mcpKeyValue"))
                }
                invalid={one().required === true && one().value === ""}
                style={{ ...mono(), flex: 2 } as TextStyle}
                onChange={(value) => {
                  edit(at(), { value });
                }}
              />
              <Button
                label={uiText("mcpRemoveLine", { name: one().name })}
                icon="close"
                iconOnly
                tone="ghost"
                size={icon.lg}
                iconSize={icon.md}
                disabled={one().name === "" && one().value === ""}
                onPress={() => {
                  remove(at());
                }}
              />
            </View>
          );
        }}
      </Each>
      <If when={props.rows.some((one) => one.saved)}>
        <Label variant="small" tone="muted">
          {uiText("mcpKeepSaved")}
        </Label>
      </If>
    </View>
  );
}
