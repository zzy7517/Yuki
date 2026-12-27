import {
  AGENT_RUNTIMES,
  hasDistinctPromptName,
  isValidPromptSlug,
  PROMPT_SHORTCUT_LIMITS,
  promptShortcutByteLength,
  slugifyPromptName,
  type MachineView,
  type PromptShortcutAvailability,
  type PromptShortcutView,
} from "@yuki/client-contracts";
import { computed, signal, View, type JSX } from "nsh";

import type { IconName } from "../../ui/icons";
import { EmptyState } from "../../components/empty-state";
import { canHover } from "../../ui/pointer";

import { showToast } from "../../components/toast";

import { uiText, useText } from "../../i18n";
import { useFeatures } from "../../services/features";
import { follow, useHost } from "../../services/host";
import { runtimeName } from "../../services/machine-refusal";
import { problemText } from "../../services/problem-text";
import { promptRefusalCode } from "../../services/prompt-refusal";
import {
  Badge,
  Callout,
  ConfirmDialog,
  createFieldValidation,
  dialogWidth,
  FormField,
  LayoutSelect,
  SearchField,
  SettingCell,
  SettingGroup,
  Button,
  colors,
  Field,
  focusRing,
  Fonts,
  grow,
  Icon,
  Label,
  Modal,
  monoFontFamily,
  row,
  Screen,
  SmoothScroll,
  hoverFade,
  control,
  icon,
  radius,
  space,
  weight,
} from "../../ui";
import { SettingsPageContainer, SettingsPageHeader } from "./layout";
import { emptyStyle } from "./section";

type Host = ReturnType<typeof useHost>;
type ScopeOption = { readonly value: string; readonly label: string };

const SCOPE_ANY = "__any__";
const slugColumnWidth = 224;
const bodyFieldHeight = 160;
const bodyMaxHeight = 280;

function projectLabel(host: Host, id: string, annotate = false): string {
  const project = host.projectDisplay(id);
  if (!project) {
    return id;
  }
  return annotate && "archived" in project && project.archived
    ? uiText("promptsScopeArchivedProject", { name: project.name })
    : project.name;
}

function machineLabel(host: Host, id: string, annotate = false): string {
  const machine = host
    .list<MachineView>("machines")
    .find((entry) => entry.id === id);
  if (!machine) {
    return id;
  }
  return annotate && machine.status !== "online"
    ? uiText("promptsScopeOfflineMachine", { name: machine.name })
    : machine.name;
}

/** Format a localized incompatibility reason when an exact `/slug` cannot run in the active context. */
export function formatPromptUnavailableReason(
  host: Host,
  availability: PromptShortcutAvailability,
): string | undefined {
  if (availability.kind === "available") {
    return undefined;
  }
  if (availability.axis === "project") {
    const project = host.projectDisplay(availability.expected);
    return project
      ? uiText("promptOnlyForProject", { name: project.name })
      : uiText("promptOnlyForOtherProject");
  }
  if (availability.axis === "machine") {
    const machine = host
      .list<MachineView>("machines")
      .find((entry) => entry.id === availability.expected);
    return machine
      ? uiText("promptOnlyForMachine", { name: machine.name })
      : uiText("promptOnlyForOtherMachine");
  }
  const label = runtimeName(availability.expected);
  return label
    ? uiText("promptOnlyForRuntime", { runtime: label })
    : uiText("promptOnlyForOtherRuntime");
}

function scopeOptionsOf(host: Host) {
  const projects: ScopeOption[] = host
    .projects()
    .filter((p) => p.kind !== "agent_home")
    .sort(
      (a, b) =>
        Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name),
    )
    .map((p) => ({
      value: p.id,
      label: p.archived
        ? uiText("promptsScopeArchivedProject", { name: p.name })
        : p.name,
    }));
  const machines: ScopeOption[] = host
    .list<MachineView>("machines")
    .filter((m) => m.status !== "pending")
    .sort(
      (a, b) =>
        Number(b.kind === "primary") - Number(a.kind === "primary") ||
        a.name.localeCompare(b.name),
    )
    .map((m) => ({
      value: m.id,
      label:
        m.status !== "online"
          ? uiText("promptsScopeOfflineMachine", { name: m.name })
          : m.name,
    }));
  const ids = new Set<string>(AGENT_RUNTIMES);
  for (const agent of host.people()) {
    if (agent.runtime) {
      ids.add(agent.runtime);
    }
  }
  const runtimes: ScopeOption[] = [...ids]
    .map((id) => ({ value: id, label: runtimeName(id) }))
    .sort((a, b) => a.label.localeCompare(b.label));
  return { projects, machines, runtimes };
}

/** Filter prompts by `/slug`, display name, or description. */
export function filterPromptShortcuts(
  items: readonly PromptShortcutView[],
  rawQuery: string,
): PromptShortcutView[] {
  const query = rawQuery
    .trim()
    .replace(/^[/、]+/u, "")
    .toLowerCase();
  const sorted = [...items].sort((a, b) => a.slug.localeCompare(b.slug));
  if (query === "") {
    return sorted;
  }
  return sorted.filter(
    (item) =>
      item.slug.toLowerCase().includes(query) ||
      item.name.toLowerCase().includes(query) ||
      (item.description ?? "").toLowerCase().includes(query),
  );
}

function ScopeSelect(props: {
  axisIcon: IconName;
  label: string;
  anyLabel: string;
  value: string | null;
  fallback?: string | undefined;
  options: readonly ScopeOption[];
  disabled?: boolean;
  phone: boolean;
  onChange: (next: string | null) => void;
}): JSX.Element {
  const c = colors();
  const entries = (): ScopeOption[] =>
    props.value !== null &&
    props.value !== "" &&
    !props.options.some((o) => o.value === props.value)
      ? [
          ...props.options,
          { value: props.value, label: props.fallback ?? props.value },
        ]
      : [...props.options];
  const selectedLabel = (): string =>
    props.value === null || props.value === ""
      ? props.anyLabel
      : (entries().find((o) => o.value === props.value)?.label ??
        props.fallback ??
        props.value);
  return (
    <LayoutSelect
      accessibilityLabel={props.label}
      value={props.value ?? SCOPE_ANY}
      items={[
        { value: SCOPE_ANY, title: props.anyLabel },
        ...entries().map((o) => ({ value: o.value, title: o.label })),
      ]}
      disabled={props.disabled}
      onChange={({ value }) => {
        props.onChange(value === SCOPE_ANY ? null : value);
      }}
      trigger={
        <View
          style={{
            ...row,
            height: props.phone ? control.touch : space[32],
            paddingHorizontal: space[8],
            gap: space[8],
            borderWidth: 1,
            borderColor: c().border,
            borderRadius: radius.md,
            backgroundColor: c().input,
            minWidth: 0,
            cursor: props.disabled === true ? undefined : "pointer",
          }}
        >
          <Icon name={props.axisIcon} size={icon.sm} tone="muted" />
          <Label
            variant="small"
            tone={props.value !== null && props.value !== "" ? "ink" : "muted"}
            lines={1}
            style={{ flex: 1, minWidth: 0 }}
          >
            {selectedLabel()}
          </Label>
          <Icon name="down" size={icon.sm} tone="faint" />
        </View>
      }
    />
  );
}

function PromptShortcutDialog(props: {
  initial?: PromptShortcutView | undefined;
  phone: boolean;
  onClose: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const isNew = props.initial === undefined;

  const name = signal(props.initial?.name ?? "");
  const slug = signal(props.initial?.slug ?? "");
  const description = signal(props.initial?.description ?? "");
  const body = signal(props.initial?.prompt ?? "");
  const projectId = signal<string | null>(props.initial?.projectId ?? null);
  const machineId = signal<string | null>(props.initial?.machineId ?? null);
  const runtime = signal<string | null>(props.initial?.runtime ?? null);
  const slugManual = signal(!isNew || (props.initial?.slug.length ?? 0) > 0);
  const saving = signal(false);
  const serverError = signal<string | undefined>();
  const serverSlugError = signal<string | undefined>();

  const nameField = createFieldValidation(() => {
    const trimmed = name().trim();
    if (trimmed === "") {
      return uiText("promptErrorNameRequired");
    }
    return trimmed.length > PROMPT_SHORTCUT_LIMITS.name
      ? uiText("promptErrorNameInvalid")
      : undefined;
  });
  const slugField = createFieldValidation(() =>
    isValidPromptSlug(slug()) ? undefined : uiText("promptErrorSlugInvalid"),
  );
  const bodyField = createFieldValidation(() => {
    if (body().trim() === "") {
      return uiText("promptErrorBodyInvalid");
    }
    return promptShortcutByteLength(body()) > PROMPT_SHORTCUT_LIMITS.promptBytes
      ? uiText("promptErrorBodyTooLarge")
      : undefined;
  });
  const slugError = (): string | undefined =>
    serverSlugError() ?? slugField.error();
  const descriptionError = (): string | undefined =>
    description().trim().length > PROMPT_SHORTCUT_LIMITS.description
      ? uiText("promptErrorDescriptionInvalid")
      : undefined;
  const opts = () => scopeOptionsOf(host);

  async function save(): Promise<void> {
    if (saving()) {
      return;
    }
    slugManual.set(true);
    nameField.reveal();
    slugField.reveal();
    bodyField.reveal();
    serverError.set(undefined);
    serverSlugError.set(undefined);
    if (
      !nameField.valid() ||
      !slugField.valid() ||
      (descriptionError() ?? "") !== "" ||
      !bodyField.valid()
    ) {
      return;
    }
    saving.set(true);
    try {
      const payload = {
        name: name().trim(),
        slug: slug(),
        description: description().trim() || null,
        prompt: body(),
        projectId: projectId(),
        machineId: machineId(),
        runtime: runtime(),
      };
      if (isNew) {
        await host.call("prompts", "create", payload);
      } else {
        await host.call("prompts", "update", {
          id: props.initial!.id,
          ...payload,
        });
      }
      props.onClose();
    } catch (problem) {
      const code = promptRefusalCode(problem);
      const message = problemText(problem, host.names);
      if (code === "prompt_slug_conflict" || code === "prompt_slug_invalid") {
        serverSlugError.set(message);
      } else {
        serverError.set(message);
      }
    } finally {
      saving.set(false);
    }
  }

  const fields = (): JSX.Element => (
    <View style={{ gap: space[16], minWidth: 0 }}>
      <View
        style={{
          flexDirection: props.phone ? "column" : "row",
          alignItems: props.phone ? "stretch" : "flex-start",
          gap: space[12],
          minWidth: 0,
        }}
      >
        <FormField
          label={uiText("promptsFieldName")}
          error={nameField.error()}
          style={{ flex: 1, minWidth: 0 }}
        >
          <Field
            label={uiText("promptsFieldName")}
            placeholder={uiText("promptsFieldNamePlaceholder")}
            value={name()}
            maxLength={PROMPT_SHORTCUT_LIMITS.name}
            autoFocus={!props.phone}
            invalid={Boolean(nameField.error())}
            onBlur={nameField.reveal}
            onChange={(next) => {
              name.set(next);
              serverError.set(undefined);
              if (!slugManual()) {
                slug.set(slugifyPromptName(next));
                serverSlugError.set(undefined);
              }
            }}
          />
        </FormField>
        <FormField
          label={uiText("promptsFieldSlug")}
          hint={uiText("promptsFieldSlugHint")}
          error={slugError()}
          style={{
            width: props.phone ? "100%" : slugColumnWidth,
            flexShrink: 0,
            minWidth: 0,
          }}
        >
          <View style={{ ...row, gap: space[4], minWidth: 0 }}>
            <Label variant="body" mono tone="muted" weight={weight.medium}>
              /
            </Label>
            <Field
              label={uiText("promptsFieldSlug")}
              placeholder={uiText("promptsFieldSlugPlaceholder")}
              value={slug()}
              maxLength={PROMPT_SHORTCUT_LIMITS.slug}
              invalid={Boolean(slugError())}
              style={{
                flex: 1,
                minWidth: 0,
                fontFamily: monoFontFamily(fonts()),
              }}
              onBlur={slugField.reveal}
              onChange={(next) => {
                slugManual.set(true);
                slugField.reveal();
                slug.set(next);
                serverSlugError.set(undefined);
                serverError.set(undefined);
              }}
            />
          </View>
        </FormField>
      </View>

      <FormField
        label={uiText("promptsFieldDescription")}
        error={descriptionError()}
      >
        <Field
          label={uiText("promptsFieldDescription")}
          placeholder={uiText("promptsFieldDescriptionPlaceholder")}
          value={description()}
          maxLength={PROMPT_SHORTCUT_LIMITS.description}
          invalid={Boolean(descriptionError())}
          onChange={(next) => {
            description.set(next);
            serverError.set(undefined);
          }}
        />
      </FormField>

      <FormField
        label={uiText("promptsFieldScope")}
        hint={uiText("promptsFieldScopeHint")}
      >
        <View
          style={{
            flexDirection: props.phone ? "column" : "row",
            gap: space[8],
            minWidth: 0,
          }}
        >
          <View style={{ flex: 1, minWidth: 0 }}>
            <ScopeSelect
              axisIcon="folder"
              label={uiText("promptsScopeProject")}
              anyLabel={uiText("promptsScopeAnyProject")}
              value={projectId()}
              fallback={
                (projectId() ?? "") !== ""
                  ? projectLabel(host, projectId()!, true)
                  : undefined
              }
              options={opts().projects}
              disabled={saving()}
              phone={props.phone}
              onChange={(next) => {
                projectId.set(next);
              }}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <ScopeSelect
              axisIcon="monitor"
              label={uiText("promptsScopeMachine")}
              anyLabel={uiText("promptsScopeAnyMachine")}
              value={machineId()}
              fallback={
                (machineId() ?? "") !== ""
                  ? machineLabel(host, machineId()!, true)
                  : undefined
              }
              options={opts().machines}
              disabled={saving()}
              phone={props.phone}
              onChange={(next) => {
                machineId.set(next);
              }}
            />
          </View>
          <View style={{ flex: 1, minWidth: 0 }}>
            <ScopeSelect
              axisIcon="cpu"
              label={uiText("promptsScopeRuntime")}
              anyLabel={uiText("promptsScopeAnyRuntime")}
              value={runtime()}
              fallback={
                (runtime() ?? "") !== "" ? runtimeName(runtime()!) : undefined
              }
              options={opts().runtimes}
              disabled={saving()}
              phone={props.phone}
              onChange={(next) => {
                runtime.set(next);
              }}
            />
          </View>
        </View>
      </FormField>

      <FormField label={uiText("promptsFieldBody")} error={bodyField.error()}>
        <Field
          label={uiText("promptsFieldBody")}
          placeholder={uiText("promptsFieldBodyPlaceholder")}
          value={body()}
          multiline
          invalid={Boolean(bodyField.error())}
          style={{
            height: bodyFieldHeight,
            maxHeight: bodyMaxHeight,
            paddingVertical: space[8],
          }}
          onBlur={bodyField.reveal}
          onChange={(next) => {
            body.set(next);
            serverError.set(undefined);
          }}
        />
      </FormField>

      <If when={serverError()}>
        {(message) => <Callout tone="danger" title={message()} />}
      </If>
    </View>
  );

  const actionSize = (): 28 | 44 => (props.phone ? control.touch : control.md);
  const actions = (): JSX.Element => (
    <>
      <Button
        label={uiText("cancel")}
        tone="ghost"
        exit
        size={actionSize()}
        disabled={saving()}
        onPress={props.onClose}
      />
      <Button
        label={
          saving()
            ? uiText("promptsSaving")
            : uiText(isNew ? "promptsCreateAction" : "promptsSaveAction")
        }
        tone="primary"
        size={actionSize()}
        busy={saving()}
        onPress={() => void save()}
      />
    </>
  );

  return (
    <Modal
      title={uiText(isNew ? "promptsNew" : "promptsEdit")}
      width={dialogWidth.lg}
      phone={props.phone}
      sheet={props.phone}
      plainSheetHeader={props.phone}
      overPhoneNavigation
      dismissible={!saving()}
      onClose={props.onClose}
    >
      <If
        when={props.phone}
        else={
          <View style={{ padding: space[16], gap: space[16], minWidth: 0 }}>
            {fields()}
            <View
              style={{
                ...row,
                justifyContent: "flex-end",
                gap: space[8],
                paddingTop: space[8],
                borderTopWidth: 1,
                borderColor: c().border,
              }}
            >
              {actions()}
            </View>
          </View>
        }
      >
        <SmoothScroll style={{ flexShrink: 1 }}>
          <View
            style={{
              paddingHorizontal: space[16],
              paddingTop: space[8],
              paddingBottom: space[16],
            }}
          >
            {fields()}
          </View>
        </SmoothScroll>
        <View
          style={{
            padding: space[16],
            gap: space[8],
            borderTopWidth: 1,
            borderColor: c().border,
            flexDirection: "column-reverse",
          }}
        >
          {actions()}
        </View>
      </If>
    </Modal>
  );
}

function PromptShortcutRow(props: {
  item: PromptShortcutView;
  canEdit: boolean;
  canDelete: boolean;
  phone: boolean;
  onEdit: () => void;
  onDelete: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const showName = (): boolean =>
    hasDistinctPromptName(props.item.name, props.item.slug);
  const description = (): string => props.item.description?.trim() ?? "";
  const hasScope = (): boolean =>
    Boolean(
      (props.item.projectId ?? "") ||
        (props.item.machineId ?? "") ||
        props.item.runtime,
    );

  return (
    <View
      testID={`prompt-row-${props.item.slug}`}
      hoverStyle={canHover ? { backgroundColor: c().selectedSoft } : undefined}
      style={{
        ...row,
        alignItems: "center",
        paddingLeft: space[16],
        paddingRight: space[8],
        paddingVertical: space[8],
        gap: space[8],
        minWidth: 0,
        ...hoverFade(),
      }}
    >
      <View
        role="button"
        accessibilityLabel={
          showName()
            ? `/${props.item.slug} · ${props.item.name}`
            : `/${props.item.slug}`
        }
        onPress={props.canEdit ? props.onEdit : undefined}
        focusVisibleStyle={focusRing(c(), "inset")}
        style={{
          flex: 1,
          minWidth: 0,
          gap: space[4],
          paddingVertical: space[2],
          cursor: props.canEdit ? "pointer" : undefined,
        }}
      >
        <View
          style={{
            ...row,
            flexWrap: "wrap",
            alignItems: "baseline",
            gap: space[8],
            minWidth: 0,
          }}
        >
          <Label variant="body" mono weight={weight.strong} lines={1}>
            {`/${props.item.slug}`}
          </Label>
          <If when={showName()}>
            <Label
              variant="small"
              tone="mutedInk"
              lines={1}
              style={{ flexShrink: 1, minWidth: 0 }}
            >
              {props.item.name}
            </Label>
          </If>
        </View>
        <If when={description() !== ""}>
          <Label variant="small" tone="muted" lines={1}>
            {description()}
          </Label>
        </If>
        <If when={hasScope()}>
          <View
            style={{
              ...row,
              flexWrap: "wrap",
              gap: space[8],
              paddingTop: space[2],
              minWidth: 0,
            }}
          >
            <If when={props.item.projectId}>
              {(id) => (
                <Badge
                  size="caption"
                  icon="folder"
                  label={projectLabel(host, id(), true)}
                />
              )}
            </If>
            <If when={props.item.machineId}>
              {(id) => (
                <Badge
                  size="caption"
                  icon="monitor"
                  label={machineLabel(host, id(), true)}
                />
              )}
            </If>
            <If when={props.item.runtime}>
              {(rt) => (
                <Badge size="caption" icon="cpu" label={runtimeName(rt())} />
              )}
            </If>
          </View>
        </If>
      </View>

      <View style={{ ...row, gap: space[4], flexShrink: 0 }}>
        <If when={props.canEdit && !props.phone}>
          <Button
            icon="pencil"
            iconOnly
            iconSize={icon.sm}
            tone="ghost"
            labelTone="muted"
            hoverTone="ink"
            size={control.sm}
            label={uiText("promptsEdit")}
            tooltip={uiText("promptsEdit")}
            onPress={props.onEdit}
          />
        </If>
        <If when={props.canDelete}>
          <Button
            icon="trash"
            iconOnly
            iconSize={icon.sm}
            tone="ghost"
            labelTone="muted"
            hoverTone="ink"
            size={props.phone ? control.touch : control.sm}
            label={uiText("promptsDelete")}
            tooltip={uiText("promptsDelete")}
            onPress={props.onDelete}
          />
        </If>
      </View>
    </View>
  );
}

/**
 * Settings › Prompts: catalog of all workspace prompt shortcuts, including those bound to
 * offline SSH machines or archived projects so they remain inspectable and repairable.
 */
export function PromptShortcutsSettings(
  props: { phone?: boolean } = {},
): JSX.Element {
  const host = useHost();
  const text = useText();
  const features = useFeatures();
  const layout = Screen();
  const phone = (): boolean => props.phone ?? layout() === "phone";
  const tall = (): boolean => phone() || layout() === "tablet";

  const supported = (): boolean => features.prompts();
  follow(() => (supported() ? "prompts" : undefined));

  const query = signal("");
  const editor = signal<"new" | PromptShortcutView | undefined>();
  const removing = signal<PromptShortcutView | undefined>();
  const deleting = signal(false);
  const deleteError = signal<string | undefined>();

  const items = (): PromptShortcutView[] =>
    host.list<PromptShortcutView>("prompts");
  const filtered = computed(() => filterPromptShortcuts(items(), query()));

  async function confirmDelete(): Promise<void> {
    const target = removing();
    if (!target || deleting()) {
      return;
    }
    deleting.set(true);
    deleteError.set(undefined);
    try {
      await host.call("prompts", "delete", { id: target.id });
      removing.set(undefined);
      showToast({
        title: uiText("promptsDeletedToast", { slug: target.slug }),
      });
    } catch (problem) {
      deleteError.set(problemText(problem, host.names));
    } finally {
      deleting.set(false);
    }
  }

  return (
    <SmoothScroll style={grow} scrollbar={false}>
      <SettingsPageContainer phone={phone()}>
        <SettingsPageHeader
          title={text("prompts")}
          count={items().length || undefined}
          description={uiText("promptsSettingsHint")}
          phone={tall()}
          actions={
            <If when={supported() && host.can("prompts.create")}>
              <Button
                tone="primary"
                label={uiText("promptsNew")}
                size={tall() ? control.md : undefined}
                style={
                  tall()
                    ? { paddingHorizontal: space[12], gap: space[4] }
                    : undefined
                }
                icon="plus"
                onPress={() => {
                  editor.set("new");
                }}
              />
            </If>
          }
        />
        <If when={!supported()}>
          <EmptyState
            size="page"
            width="narrow"
            style={emptyStyle}
            status={host.state().ops.length ? "error" : "loading"}
            loading={uiText("loadingEllipsis")}
            error={{
              title: uiText("promptsUnsupported"),
              description: uiText("loadFailedUnsupported"),
            }}
            empty={{ title: uiText("promptsUnsupported") }}
          />
        </If>
        <If when={supported()}>
          <View
            style={{ paddingHorizontal: space[16], paddingBottom: space[12] }}
          >
            <SearchField
              label={uiText("promptsSearchPlaceholder")}
              placeholder={uiText("promptsSearchPlaceholder")}
              value={query()}
              clearLabel={uiText("clearSearch")}
              onChange={(next) => {
                query.set(next);
              }}
            />
          </View>
          <If
            when={filtered().length > 0}
            else={
              <EmptyState
                size="page"
                width="narrow"
                style={emptyStyle}
                status="empty"
                loading={null}
                error={null}
                empty={
                  items().length === 0
                    ? {
                        title: uiText("promptsEmpty"),
                        description: uiText("promptsEmptyHint"),
                        actions: host.can("prompts.create")
                          ? [
                              {
                                label: uiText("promptsNew"),
                                icon: "plus",
                                onPress: () => {
                                  editor.set("new");
                                },
                              },
                            ]
                          : [],
                      }
                    : {
                        title: uiText("promptsSearchEmpty", {
                          query: query().trim(),
                        }),
                        actions: [
                          {
                            label: uiText("clearSearch"),
                            onPress: () => {
                              query.set("");
                            },
                          },
                        ],
                      }
                }
              />
            }
          >
            <SettingGroup>
              <Each of={filtered()} key={(item) => item.id}>
                {(item) => (
                  <SettingCell>
                    <PromptShortcutRow
                      item={item()}
                      canEdit={host.can("prompts.update")}
                      canDelete={host.can("prompts.delete")}
                      phone={phone()}
                      onEdit={() => {
                        editor.set(item());
                      }}
                      onDelete={() => {
                        deleteError.set(undefined);
                        removing.set(item());
                      }}
                    />
                  </SettingCell>
                )}
              </Each>
            </SettingGroup>
          </If>
        </If>
      </SettingsPageContainer>

      <If when={editor()}>
        {(target) => {
          const current = target();
          return (
            <PromptShortcutDialog
              initial={current === "new" ? undefined : current}
              phone={phone()}
              onClose={() => {
                editor.set(undefined);
              }}
            />
          );
        }}
      </If>

      <If when={removing()}>
        {(target) => (
          <ConfirmDialog
            title={uiText("promptsDeleteTitle", { name: target().name })}
            description={uiText("promptsDeleteDescription", {
              slug: target().slug,
            })}
            confirmLabel={
              deleting() ? uiText("promptsDeleting") : uiText("promptsDelete")
            }
            tone="danger"
            phone={phone()}
            busy={deleting()}
            error={deleteError()}
            onConfirm={() => void confirmDelete()}
            onClose={() => {
              deleteError.set(undefined);
              removing.set(undefined);
            }}
          />
        )}
      </If>
    </SmoothScroll>
  );
}
