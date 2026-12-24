import type { McpServerView } from "@yuki/client-contracts";
import type { JSX, TextStyle } from "nsh";
import { openUrl, signal, View, windowSize } from "nsh";
import { SmoothScroll } from "../../../components/smooth-scroll";
import { useLibraryEffects } from "../library/controller";
import { colors, Fonts, monoFontFamily, row } from "../../../components/theme";
import { border, icon, space } from "../../../components/tokens";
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
} from "../../../ui";
import type { ChipAgent } from "../library/agent-chips";
import { AgentChips } from "../library/agent-chips";
import { SignInBox } from "./sign-in";
import {
  addOf,
  type Draft,
  draftOf,
  draftOfLaunch,
  emptyDraft,
  jsonOf,
  keeping,
  launchOf,
  nameOk,
  problemOf,
  readServers,
  suggestName,
  type KeyValue,
  type Launch,
  line,
} from "./model";

/** Whether nothing was written of a draft yet. */
const untouched = (draft: Draft): boolean =>
  draft.name === "" &&
  draft.command === "" &&
  draft.url === "" &&
  draft.args === "" &&
  [...draft.env, ...draft.headers].every(
    (row) => row.name === "" && row.value === "",
  );

/** How tall the JSON is while it is written in: about nine lines of it. */
const jsonHeight = 240;
/** What the dialog has under its form, over what it offers to press: on a computer, and on a
 *  phone, where the hint of where the saved values stay takes a line of its own. */
const footerRoom = 64;
const footerRoomPhone = 96;

/** What is wrong with what was written, as the editor says it under its field. */
type Problem = "name" | "taken" | "command" | "url" | "json" | "required";

/** A line the server cannot run without, and whose field is still empty. */
const needed = (draft: Draft): KeyValue | undefined =>
  [...draft.env, ...draft.headers].find(
    (row) =>
      row.required === true &&
      !row.saved &&
      row.name.trim() !== "" &&
      row.value.trim() === "",
  );

/**
 * The editor of a server: a form, or the JSON it is in a `.mcp.json`, whichever is being
 * looked at. Values the host keeps are never sent back, so a saved one is a line whose field is
 * empty; what is typed in its place replaces it.
 */
export function ServerForm(props: {
  phone: boolean;
  agents: readonly ChipAgent[];
  primaryId?: string | undefined;
  /** Names other servers have. */
  taken: readonly string[];
  /** The draft it opens on: a server from Discover, or an empty one. */
  start?: Draft;
  existing?: McpServerView;
  onSaved?: (servers: McpServerView[]) => void;
  onClose: () => void;
  onRemove?: () => void;
}) {
  const host = useHost();
  const { notify, online } = useLibraryEffects();
  const existing = props.existing;
  const draft = signal<Draft>(
    props.start ?? (existing ? draftOf(existing) : emptyDraft()),
  );
  const mode = signal<"form" | "json">("form");
  const json = signal("");
  const problem = signal<Problem | undefined>(undefined);
  const saving = signal(false);
  /** The name was typed, and no longer follows what starts the server. */
  const named = signal(draft().name.trim() !== "");
  const formHeight = () =>
    Math.min(dialogWidth.lg, windowSize().height - space[64] * 2) -
    (props.phone ? footerRoomPhone : footerRoom);
  const stdio = () => draft().transport === "stdio";
  const fonts = Fonts();
  const c = colors();
  const mono = () => ({ fontFamily: monoFontFamily(fonts()) });
  const taken = () => props.taken.filter((name) => name !== existing?.name);
  /** The line a required value is missing from, while the editor says so. */
  const missing = (): KeyValue | undefined =>
    problem() === "required" ? needed(draft()) : undefined;

  const set = (patch: Partial<Draft>): void => {
    draft.set({ ...draft(), ...patch });
  };
  /** What starts the server was written: a name nobody typed follows it. */
  const setLaunch = (patch: Partial<Draft>): void => {
    const next = { ...draft(), ...patch };
    if (!named())
      next.name = suggestName(
        next.transport === "stdio"
          ? [next.command, next.args].join(" ")
          : next.url,
      );
    draft.set(next);
  };
  const setRows = (kind: "env" | "headers", rows: KeyValue[]): void => {
    set({ [kind]: rows } as Partial<Draft>);
  };

  /** What is in the JSON, and whether it is anything. */
  const read = (): Launch[] => readServers(json());
  const checkJson = (): Launch[] | undefined => {
    const ones = read();
    problem.set(ones.length === 0 ? "json" : undefined);
    return ones.length === 0 ? undefined : ones;
  };
  const switchTo = (next: "form" | "json"): void => {
    if (next === mode()) return;
    // A new server nothing was written of yet starts blank, for what is pasted into it.
    if (next === "json")
      json.set(
        existing === undefined && untouched(draft()) ? "" : jsonOf(draft()),
      );
    else {
      const ones = checkJson();
      if (ones === undefined) return;
      // What the JSON does not hold is as the form had it: who it is given to, whether it is
      // on, what it is for.
      const before = draft();
      const next = draftOfLaunch(ones[0] as Launch);
      draft.set({
        ...next,
        ...keeping(next, existing),
        direct: before.direct,
        enabled: before.enabled,
        agents: before.agents,
        about: before.about,
      });
      named.set(true);
    }
    mode.set(next);
  };

  /** The servers to add, each with a name of its own: said where two would have one. */
  const toAdd = (): { name: string; draft: Draft }[] | undefined => {
    const ones = read();
    if (ones.length === 0) {
      problem.set("json");
      return undefined;
    }
    const out: { name: string; draft: Draft }[] = [];
    for (const one of ones) {
      const next = draftOfLaunch(one);
      const name =
        one.name.trim() === ""
          ? suggestName(
              one.transport === "stdio"
                ? [one.command ?? "", ...one.args].join(" ")
                : (one.url ?? ""),
            )
          : one.name.trim();
      out.push({ name, draft: next });
    }
    const names = out.map((one) => one.name);
    const bad = names.find((name) => !nameOk(name));
    const clash = names.find(
      (name, at) => taken().includes(name) || names.indexOf(name) !== at,
    );
    if (bad !== undefined || clash !== undefined) {
      problem.set(bad !== undefined ? "name" : "taken");
      return undefined;
    }
    return out;
  };

  const updatePayload = (
    id: string,
    fields: Record<string, unknown>,
  ): { id: string } & Record<string, unknown> => ({ id, ...fields });

  async function save(): Promise<void> {
    if (!online() || saving()) return;
    if (mode() === "json") {
      const ones = toAdd();
      if (ones === undefined) return;
      saving.set(true);
      try {
        const saved: McpServerView[] = [];
        for (const [at, one] of ones.entries()) {
          if (existing !== undefined && at === 0) {
            // How the server is started, as the JSON says it, and nothing else: who it is
            // given to, whether it is on and what it is for are not in the JSON, and stay.
            const launch = launchOf(keeping(one.draft, existing));
            const reply = await host.call(
              "mcp",
              "update",
              updatePayload(existing.id, {
                name: one.name,
                ...launch,
                // The JSON is all it says of the values: a name it leaves out is gone.
                ...(launch.transport === "stdio"
                  ? { env: launch.env ?? {}, direct: draft().direct }
                  : { headers: launch.headers ?? {} }),
              }),
            );
            saved.push(reply.server);
            continue;
          }

          const reply = await host.call("mcp", "add", {
            ...addOf(one.draft),
            name: one.name,
          });
          saved.push(reply.server);
        }
        props.onSaved?.(saved);
        props.onClose();
      } catch (error) {
        notify({ title: problemDetail(error) });
      } finally {
        saving.set(false);
      }
      return;
    }
    const now = draft();
    const found = problemOf(now);
    const clash = found === undefined && taken().includes(now.name.trim());
    problem.set(
      found ??
        (clash ? "taken" : needed(now) === undefined ? undefined : "required"),
    );
    if (problem() !== undefined) return;
    saving.set(true);
    try {
      const body = addOf(now);
      const reply = existing
        ? await host.call("mcp", "update", updatePayload(existing.id, body))
        : await host.call("mcp", "add", body);
      props.onSaved?.([reply.server]);
      props.onClose();
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      saving.set(false);
    }
  }

  const nameField = createFieldValidation(() => {
    const trimmed = draft().name.trim();
    if (!nameOk(trimmed)) return uiText("mcpNameRule");
    if (taken().includes(trimmed)) return uiText("mcpNameTaken");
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

  /** The form: what starts the server, the values it needs, who it is given to, and what it is for. */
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
          value={one().name}
          placeholder={uiText("mcpNamePlaceholder")}
          invalid={
            problem() === "name" ||
            problem() === "taken" ||
            Boolean(nameField.error())
          }
          onBlur={nameField.reveal}
          onChange={(value) => {
            named.set(true);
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
            value={one().transport}
            onChange={(value) =>
              setLaunch(
                value === "stdio"
                  ? { transport: value }
                  : { transport: value, direct: false },
              )
            }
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
                value={one().url}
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
              rows={one().headers}
              onChange={(rows) => setRows("headers", rows)}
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
              value={one().command}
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
              value={one().args}
              placeholder="-y @example/server"
              style={mono()}
              onChange={(value) => setLaunch({ args: value })}
            />
          </FormField>
          <KeyValueEditor
            label={uiText("mcpEnv")}
            rows={one().env}
            onChange={(rows) => setRows("env", rows)}
          />
          <MissingValue row={missing()} />
          <SettingRow name={uiText("mcpDirect")} hint={uiText("mcpDirectHint")}>
            <ToggleSwitch
              label={uiText("mcpDirect")}
              checked={one().direct}
              onChange={(value) => set({ direct: value })}
            />
          </SettingRow>
        </>
      </If>
      <SettingRow name={uiText("mcpEnabled")}>
        <ToggleSwitch
          label={uiText("mcpEnabled")}
          checked={one().enabled}
          onChange={(value) => set({ enabled: value })}
        />
      </SettingRow>
      <If when={props.agents.length > 0}>
        <View style={{ gap: space[8] }}>
          <Label variant="caption">{uiText("mcpAgents")}</Label>
          <AgentChips
            agents={props.agents}
            ticked={one().agents}
            blocked={(id) => {
              if (!existing?.diffRuntimes?.length) return undefined;
              if (one().name.trim() !== existing.name) return undefined;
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
            onChange={(ticked) => set({ agents: ticked })}
          />
        </View>
      </If>
      <FormField label={uiText("mcpAbout")} hint={uiText("mcpAboutHint")}>
        <Field
          label={uiText("mcpAbout")}
          value={one().about}
          placeholder={uiText("mcpAboutPlaceholder")}
          maxLength={200}
          onChange={(value) => set({ about: value })}
        />
      </FormField>
      <If when={existing !== undefined && existing.transport !== "stdio"}>
        {existing === undefined ? undefined : <SignInBox id={existing.id} />}
      </If>
    </View>
  );

  const counts = () => read().length;
  const one = () => draft();
  /** Where the saved values stay, said under the form; off a phone, beside what it presses. */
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
                {uiText("mcpJsonHint", { count: counts() })}
              </Label>
            </View>
          </If>
        </View>
      </SmoothScroll>
      {/* Under the form, never scrolled out of the dialog: what it offers to press. */}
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
              mode() === "json" && existing === undefined && counts() > 1
                ? uiText("mcpAddCount", { count: counts() })
                : uiText("mcpSave")
            }
            tone="primary"
            busy={saving()}
            disabled={!online() || (mode() === "json" && counts() === 0)}
            onPress={() => void save()}
          />
        </View>
      </View>
    </Modal>
  );
}

/** The line a value the server cannot run without is still missing from. */
function MissingValue(props: { row: KeyValue | undefined }) {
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
}) {
  const edit = (at: number, patch: Partial<KeyValue>): void => {
    const next = props.rows.map((one, index) =>
      index === at ? { ...one, ...patch } : { ...one },
    );
    const last = next[next.length - 1];
    if (last === undefined || last.name !== "" || last.value !== "")
      next.push(noLine());
    props.onChange(next);
  };
  const remove = (at: number): void => {
    const next = props.rows.filter((_, index) => index !== at);
    props.onChange(next.length === 0 ? [noLine()] : next);
  };
  const fonts = Fonts();
  const mono = () => ({ fontFamily: monoFontFamily(fonts()) });
  return (
    <View style={{ gap: space[4] }}>
      <Label variant="caption">{props.label}</Label>
      <Each of={props.rows} key={(one) => one.id}>
        {(one) => {
          const at = () =>
            props.rows.findIndex((other) => other.id === one().id);
          return (
            <View style={{ ...row, gap: space[4], alignItems: "center" }}>
              <Field
                label={`${props.label}: ${uiText("mcpKeyName")}`}
                value={one().name}
                placeholder={uiText("mcpKeyName")}
                style={{ ...mono(), flex: 1 } as TextStyle}
                onChange={(value) => edit(at(), { name: value })}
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
                onChange={(value) => edit(at(), { value })}
              />
              <Button
                label={uiText("mcpRemoveLine", { name: one().name })}
                icon="close"
                iconOnly
                tone="ghost"
                size={icon.lg}
                iconSize={icon.md}
                disabled={one().name === "" && one().value === ""}
                onPress={() => remove(at())}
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
