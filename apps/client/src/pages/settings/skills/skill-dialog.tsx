import {
  AgentChip,
  assignedTo,
  preservedTargets,
  withoutTarget,
} from "../library/agent-chips";
import { createLatestRequest } from "../library/controller";
import type {
  AgentRuntimeInfo,
  ProjectView,
  SkillRootsView,
  SkillView,
  SkillPlacementView,
} from "@yuki/client-contracts";
import { effect, signal, untracked, View, type JSX } from "nsh";

import { uiText, useText } from "../../../i18n";
import { runtimeName } from "../../../services/machine-refusal";
import { useHost } from "../../../services/host";
import {
  Button,
  CodeBlock,
  ConfirmDialog,
  Label,
  Selectable,
  SettingCell,
  SettingGroup,
  WarningLine,
  colors,
  row,
  StatusDot,
  control,
  space,
  weight,
} from "../../../ui";
import {
  LibraryAgentRow,
  LibraryDetailHeader,
  type StatusTag,
} from "../library/master-detail";
import {
  isInstalledRuntime,
  reasonText,
  runtimeReason,
} from "../runtimes/status";
import { Failure, skillFailure, type SkillFailure } from "./failure";
import {
  alsoReading,
  commitLike,
  type Given,
  type LibraryTarget,
  marksOf,
  placementLabel,
  sourceParts,
  sourceShort,
  tickBlocked,
  type SkillMark,
} from "./library";
import { SkillMarks } from "./marks";
import { SkillFiles } from "./skill-files";
import { PlacementLine, type PlacementChoice } from "./placement";

/** What is under way in the detail pane: one write/check at a time. */
type At = "" | "agents" | "resolve" | "check" | "update" | "remove";

const SKILL_FILE_NAME = "SKILL.md";

/**
 * Right-hand detail pane for the selected skill:
 * header with glyph, marks, source & enabled summary, top-right Check/Update/Edit/Remove actions;
 * description & source details; SKILL.md preview & folder files; Agents/Runtimes switches with
 * real placement paths & unavailability reasons; placement conflict resolution; and projects.
 */
export function SkillDetail(props: {
  skill: SkillView;
  ticked: readonly string[];
  phone: boolean;
  narrow: boolean;
  agents: readonly LibraryTarget[];
  runtimes?: readonly AgentRuntimeInfo[] | undefined;
  roots: SkillRootsView | undefined;
  primaryId: string | undefined;
  projects: readonly ProjectView[];
  previewRevision: number;
  canWrite: boolean;
  canRemove: boolean;
  onWriteAgents: (agents: string[]) => Promise<boolean>;
  onEdit: () => void;
  onRead: (path: string) => void;
  onRemoved: () => void;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const text = useText();
  const answered = signal<SkillView | undefined>();
  effect(() => {
    props.skill;
    untracked(() => {
      answered.set(undefined);
    });
  });
  const skill = (): SkillView => answered() ?? props.skill;
  const at = signal<At>("");
  const working = (): boolean => at() !== "";
  const failure = signal<SkillFailure | undefined>();
  const confirming = signal<"" | "update" | "remove">("");
  const confirmFailure = signal<SkillFailure | undefined>();

  // Read SKILL.md preview for the selected skill when its folder exists.
  const preview = signal<string | undefined>();
  const previewLoading = signal(false);
  const previewFailure = signal<SkillFailure | undefined>();
  const previewRequest = createLatestRequest();
  let previewSkillId: string | undefined;
  effect(() => {
    const id = skill().id;
    const isMissing = skill().missing;
    void props.previewRevision;
    void skill().update;
    const sameSkill = id === previewSkillId;
    previewSkillId = id;
    if (isMissing || !host.can("skills.read")) {
      previewRequest.cancel();
      untracked(() => {
        preview.set(undefined);
        previewFailure.set(undefined);
        previewLoading.set(false);
      });
      return;
    }
    const token = previewRequest.next();
    untracked(() => {
      if (!sameSkill) {
        preview.set(undefined);
        previewFailure.set(undefined);
      }
      previewLoading.set(true);
    });
    void host.call("skills", "read", { id }).then(
      (result) => {
        if (!previewRequest.isLatest(token)) {
          return;
        }
        preview.set(result.text);
        previewFailure.set(undefined);
        previewLoading.set(false);
      },
      (problem: unknown) => {
        if (!previewRequest.isLatest(token)) {
          return;
        }
        previewFailure.set(skillFailure(problem));
        previewLoading.set(false);
      },
    );
  });

  async function attempt(
    where: typeof failure,
    kind: At,
    work: () => Promise<{ skill?: SkillView }>,
  ): Promise<boolean> {
    if (working()) {
      return false;
    }
    at.set(kind);
    where.set(undefined);
    try {
      const result = await work();
      if (result.skill) {
        answered.set(result.skill);
      }
      return true;
    } catch (problem) {
      where.set(skillFailure(problem));
      return false;
    } finally {
      at.set("");
    }
  }

  const setAgents = async (agents: string[]): Promise<void> => {
    if (working()) {
      return;
    }
    at.set("agents");
    failure.set(undefined);
    try {
      await props.onWriteAgents(agents);
    } catch (problem) {
      failure.set(skillFailure(problem));
    } finally {
      at.set("");
    }
  };

  async function resolve(
    where: string,
    choice: PlacementChoice,
  ): Promise<boolean> {
    const resolved = await attempt(failure, "resolve", async () => {
      const result = await host.call("skills", "resolve", {
        id: skill().id,
        where,
        choice,
      });
      return result;
    });
    return resolved;
  }

  async function check(): Promise<boolean> {
    const checked = await attempt(failure, "check", async () => {
      const result = await host.call("skills", "checkUpdate", {
        id: skill().id,
      });
      return result;
    });
    return checked;
  }

  async function applyUpdate(replaceEdited: boolean): Promise<void> {
    const fromConfirm = confirming() === "update";
    const done = await attempt(
      fromConfirm ? confirmFailure : failure,
      "update",
      () =>
        host.call("skills", "applyUpdate", {
          id: skill().id,
          ...(replaceEdited ? { replaceEdited: true } : {}),
        }),
    );
    if (done && fromConfirm) {
      confirming.set("");
    }
  }

  const pressUpdate = (): void => {
    if (skill().edited) {
      confirmFailure.set(undefined);
      confirming.set("update");
    } else {
      void applyUpdate(false);
    }
  };

  async function remove(): Promise<void> {
    const done = await attempt(confirmFailure, "remove", () =>
      host.call("skills", "remove", { id: skill().id }),
    );
    if (done) {
      props.onRemoved();
    }
  }

  const agentName = (id: string): string =>
    props.agents.find((agent) => assignedTo(agent, [id]))?.name ?? id;
  const also = (): LibraryTarget[] =>
    alsoReading(props.agents, props.ticked, props.roots, props.primaryId);
  const projectSkills = (): Given =>
    host.section<Given>("skills", "projects") ?? {};
  const marks = (): SkillMark[] =>
    marksOf(skill(), projectSkills()).filter((mark) => mark.key !== "missing");
  const userPlacements = (): SkillPlacementView[] =>
    skill().placements.filter((one) => one.scope === "user");
  const inProjects = (): {
    projectId: string;
    placements: SkillPlacementView[];
  }[] =>
    skill().projects.map((projectId) => ({
      projectId,
      placements:
        projectSkills()[projectId]?.find((one) => one.skillId === skill().id)
          ?.placements ?? [],
    }));
  const projectName = (id: string): string =>
    props.projects.find((one) => one.id === id)?.name ?? id;

  const found = (): {
    text: string;
    tone: "muted" | "ink" | "warningInk" | "red";
    note: string | undefined;
  } => {
    const update = skill().update;
    switch (update?.state) {
      case "current":
        return {
          text: uiText("libraryUpdateCurrent"),
          tone: "muted",
          note: undefined,
        };
      case "available":
        return {
          text: uiText("libraryUpdateAvailable"),
          tone: "warningInk",
          note: update.note ?? undefined,
        };
      case "gone":
        return {
          text: uiText("libraryUpdateGone"),
          tone: "warningInk",
          note: update.note ?? undefined,
        };
      case "failed":
        return {
          text: uiText("libraryUpdateFailed"),
          tone: "red",
          note: update.note ?? undefined,
        };
      default:
        return {
          text: uiText("libraryNotChecked"),
          tone: "muted",
          note: undefined,
        };
    }
  };
  const note = (): string | undefined => found().note;

  const isRuntimeMode = (): boolean =>
    props.agents.some((one) => one.id.startsWith("runtime:")) ||
    host.can("agents.library");

  const isNative = (): boolean => skill().origin === "native";

  const isTargetLocked = (runtime: string): "native" | "shared" | undefined => {
    if (skill().nativeRuntimes?.includes(runtime) === true) {
      return "native";
    }
    if (skill().sharedRuntimes?.includes(runtime) === true) {
      return "shared";
    }
    return undefined;
  };

  const isTargetActive = (agent: LibraryTarget): boolean => {
    const rt = agent.id.startsWith("runtime:")
      ? agent.id.slice(8)
      : agent.runtime;
    return isTargetLocked(rt) !== undefined || assignedTo(agent, props.ticked);
  };

  const enabledCount = (): number =>
    props.agents.filter((agent) => isTargetActive(agent)).length;

  const enabledSummary = (): string => {
    const count = enabledCount();
    if (count === 0) {
      return uiText("mcpUnenabled");
    }
    if (isRuntimeMode()) {
      return uiText(
        count === 1 ? "mcpEnabledInRuntimeOne" : "mcpEnabledInRuntimeCount",
        { count },
      );
    }
    return uiText(count === 1 ? "mcpEnabledInOne" : "mcpEnabledInCount", {
      count,
    });
  };

  const ableTargets = (): LibraryTarget[] =>
    props.agents.filter(
      (agent) => tickBlocked(agent, props.roots, props.primaryId) === undefined,
    );

  const editableTargets = (): LibraryTarget[] =>
    ableTargets().filter((agent) => {
      const rt = agent.id.startsWith("runtime:")
        ? agent.id.slice(8)
        : agent.runtime;
      return isTargetLocked(rt) === undefined;
    });

  const everyone = (): boolean =>
    ableTargets().length > 0 &&
    ableTargets().every((agent) => isTargetActive(agent));

  const toggleAll = (): void => {
    if (!props.canWrite || working() || skill().missing) {
      return;
    }
    const managed = ableTargets();
    const preserved = preservedTargets(managed, props.ticked);
    const keptLocked = managed
      .filter((agent) => {
        const rt = agent.id.startsWith("runtime:")
          ? agent.id.slice(8)
          : agent.runtime;
        return isTargetLocked(rt) !== undefined;
      })
      .map((one) => one.id);
    const next = everyone()
      ? [...preserved, ...keptLocked]
      : [...preserved, ...managed.map((one) => one.id)];
    void setAgents(next);
  };

  interface AgentEntry {
    key: string;
    faceId: string;
    name: string;
    tags: StatusTag[];
    detail: string;
    monoDetail: boolean;
    checked: boolean;
    disabled: boolean;
    target?: LibraryTarget | undefined;
  }

  const agentEntries = (): AgentEntry[] => {
    const rootByRuntime = new Map(
      (props.roots?.runtimes ?? []).map((r) => [r.runtime, r.directory]),
    );
    const placementByRuntime = new Map(
      userPlacements()
        .filter((p) => p.runtime !== null)
        .map((p) => [p.runtime as string, p]),
    );

    if (props.runtimes !== undefined) {
      const targetById = new Map(props.agents.map((t) => [t.id, t]));
      return props.runtimes.filter(isInstalledRuntime).map((rt) => {
        const key = `runtime:${rt.id}`;
        const target = targetById.get(key);
        const locked = isTargetLocked(rt.id);
        const checked =
          locked !== undefined ||
          assignedTo(target ?? { id: key, name: rt.label }, props.ticked);
        const blocked =
          locked === undefined && target
            ? tickBlocked(target, props.roots, props.primaryId)
            : undefined;
        const reason = runtimeReason(rt);
        const placement = placementByRuntime.get(rt.id);
        const rootDir = rootByRuntime.get(rt.id);
        const nativePlace = skill().nativePlaces?.find(
          (p) => p.where === rt.id,
        );
        const tags: StatusTag[] = [];
        if (reason !== undefined) {
          tags.push({
            label: uiText(reasonText[reason]),
            tone:
              reason === "timeout" || reason === "failed"
                ? "red"
                : reason === "unauthenticated"
                  ? "warning"
                  : "neutral",
          });
        }
        if (locked === "native") {
          tags.push({ label: uiText("libraryNativeOriginal") });
        } else if (locked === "shared") {
          tags.push({ label: uiText("librarySharedDir") });
        }
        if (blocked !== undefined) {
          tags.push({ label: uiText(blocked) });
        }
        if (placement !== undefined && placement.state !== "linked") {
          tags.push({
            label: placementLabel(placement.state),
            tone:
              placement.state === "conflict"
                ? "warning"
                : placement.state === "error"
                  ? "red"
                  : "neutral",
          });
        }
        const sharedPath =
          locked === "shared" && props.roots?.sharedDirectory !== undefined
            ? `${props.roots.sharedDirectory}/${skill().name}`
            : undefined;
        const path =
          nativePlace?.path ??
          sharedPath ??
          placement?.directory ??
          (rootDir !== undefined ? `${rootDir}/${skill().name}` : undefined);
        const detail =
          path ??
          (blocked !== undefined
            ? uiText(blocked)
            : (rt.detail ?? uiText("mcpUnenabled")));
        return {
          key,
          faceId: key,
          name: rt.label,
          tags,
          detail,
          monoDetail: path !== undefined,
          checked,
          disabled:
            !props.canWrite ||
            working() ||
            skill().missing ||
            target === undefined ||
            blocked !== undefined ||
            locked !== undefined,
          target,
        };
      });
    }

    return props.agents.map((agent) => {
      const locked = isTargetLocked(agent.runtime);
      const checked = locked !== undefined || assignedTo(agent, props.ticked);
      const blocked =
        locked === undefined
          ? tickBlocked(agent, props.roots, props.primaryId)
          : undefined;
      const placement = placementByRuntime.get(agent.runtime);
      const rootDir = rootByRuntime.get(agent.runtime);
      const nativePlace = skill().nativePlaces?.find(
        (p) => p.where === agent.runtime,
      );
      const tags: StatusTag[] = [];
      if (locked === "native") {
        tags.push({ label: uiText("libraryNativeOriginal") });
      } else if (locked === "shared") {
        tags.push({ label: uiText("librarySharedDir") });
      }
      if (blocked !== undefined) {
        tags.push({ label: uiText(blocked) });
      } else if (
        checked &&
        placement !== undefined &&
        placement.state !== "linked"
      ) {
        tags.push({
          label: placementLabel(placement.state),
          tone:
            placement.state === "conflict"
              ? "warning"
              : placement.state === "error"
                ? "red"
                : "neutral",
        });
      }
      const sharedPath =
        locked === "shared" && props.roots?.sharedDirectory !== undefined
          ? `${props.roots.sharedDirectory}/${skill().name}`
          : undefined;
      const path =
        blocked === undefined
          ? (nativePlace?.path ??
            sharedPath ??
            placement?.directory ??
            (rootDir !== undefined ? `${rootDir}/${skill().name}` : undefined))
          : undefined;
      const detail =
        blocked !== undefined
          ? `${runtimeName(agent.runtime)} · ${uiText(blocked)}`
          : path !== undefined
            ? `${runtimeName(agent.runtime)} · ${path}`
            : runtimeName(agent.runtime);
      return {
        key: agent.id,
        faceId: agent.id,
        name: agent.name,
        tags,
        detail,
        monoDetail: false,
        checked,
        disabled:
          !props.canWrite ||
          working() ||
          skill().missing ||
          blocked !== undefined ||
          locked !== undefined,
        target: agent,
      };
    });
  };

  const dotColor = (): string => {
    if (skill().missing) {
      return c().red;
    }
    if (marks().some((m) => m.tone === "warning")) {
      return c().warning;
    }
    return enabledCount() > 0 ? c().green : c().faint;
  };

  const sourceDetail = (): string =>
    sourceParts(skill().source)
      .filter((part) => part !== "")
      .join(" · ");

  return (
    <View style={{ gap: space[8] }}>
      <LibraryDetailHeader
        glyph="book"
        title={skill().name}
        badges={<SkillMarks marks={marks()} />}
        subtitle={
          <View style={{ ...row, flexWrap: "wrap", gap: space[8] }}>
            <Label variant="small" tone="muted">
              {sourceShort(skill().source)}
            </Label>
            <Label variant="small" tone="faint">
              ·
            </Label>
            <View style={{ ...row, gap: space[4] }}>
              <StatusDot color={dotColor()} failed={skill().missing} />
              <Label
                variant="small"
                tone={
                  skill().missing
                    ? "red"
                    : enabledCount() > 0
                      ? "green"
                      : "muted"
                }
              >
                {skill().missing
                  ? uiText("libraryMarkMissing")
                  : enabledSummary()}
              </Label>
            </View>
          </View>
        }
        actions={
          <>
            <If when={skill().source.kind === "git"}>
              <Button
                label={uiText("libraryCheck")}
                icon="refresh"
                size={control.md}
                busy={at() === "check"}
                disabled={working() || skill().missing}
                onPress={() => void check()}
              />
              <If
                when={skill().update?.state === "available" && !skill().missing}
              >
                <Button
                  label={uiText("update")}
                  size={control.md}
                  busy={at() === "update"}
                  disabled={working()}
                  onPress={pressUpdate}
                />
              </If>
            </If>
            <If when={!props.narrow && !isNative() && skill().missing}>
              <Button
                label={uiText("edit")}
                icon="pencil"
                size={control.md}
                disabled
                onPress={props.onEdit}
              />
            </If>
            <If when={!isNative()}>
              <Button
                label={uiText("libraryRemoveEllipsis")}
                accessibilityLabel={uiText("remove2")}
                icon="trash"
                size={control.md}
                disabled={working() || !props.canRemove}
                onPress={() => {
                  confirmFailure.set(undefined);
                  confirming.set("remove");
                }}
              />
            </If>
          </>
        }
      />

      {/* Overview: description, source path/repo, update state, warnings */}
      <View
        style={{
          gap: space[4],
          paddingHorizontal: space[16],
          paddingTop: space[8],
        }}
      >
        <If
          when={skill().description !== ""}
          else={
            <Label variant="small" tone="muted">
              {uiText("libraryNoDescription")}
            </Label>
          }
        >
          <Label variant="small" tone="mutedInk">
            {skill().description}
          </Label>
        </If>
        <If when={sourceDetail() !== ""}>
          <Selectable>
            <Label variant="caption" tone="muted" mono>
              {sourceDetail()}
            </Label>
          </Selectable>
        </If>
        <If when={skill().source.kind === "git"}>
          <View style={{ ...row, flexWrap: "wrap", gap: space[4] }}>
            <Label variant="caption" tone={found().tone}>
              {found().text}
            </Label>
            <If when={note()}>
              {(said) => (
                <Label
                  variant="caption"
                  tone={found().tone}
                  mono={commitLike(said())}
                >
                  {`· ${said()}`}
                </Label>
              )}
            </If>
          </View>
        </If>
        <If when={skill().frontmatter === "unreadable"}>
          <Label variant="small" tone="muted" style={{ paddingTop: space[4] }}>
            {uiText("libraryUnreadableNote")}
          </Label>
        </If>
        <If when={skill().missing}>
          <WarningLine text={uiText("libraryMissingNote")} />
        </If>
        <If when={failure()}>{(why) => <Failure failure={why()} />}</If>
      </View>

      {/* Content preview (SKILL.md) */}
      <If when={!skill().missing && host.can("skills.read")}>
        <SettingGroup
          title={uiText("libraryDefinition")}
          actions={
            !props.narrow && !isNative() ? (
              <Button
                label={uiText("edit")}
                icon="pencil"
                size={control.sm}
                disabled={working() || skill().missing}
                onPress={props.onEdit}
              />
            ) : undefined
          }
        >
          <SettingCell style={{ padding: space[12], gap: space[8] }}>
            <If when={previewFailure()}>
              {(why) => <Failure failure={why()} />}
            </If>
            <If
              when={preview() !== undefined}
              else={
                <If when={!previewFailure() || previewLoading()}>
                  <Label variant="small" tone="muted">
                    {previewLoading()
                      ? uiText("libraryPreviewLoading")
                      : uiText("libraryNoDescription")}
                  </Label>
                </If>
              }
            >
              <CodeBlock
                title={SKILL_FILE_NAME}
                code={preview() ?? ""}
                copyLabel={uiText("libraryCopyContent")}
                tailLines={16}
              />
            </If>
          </SettingCell>
        </SettingGroup>
      </If>

      {/* Folder files */}
      <If when={!skill().missing && host.can("skills.files")}>
        <SettingGroup title={uiText("libraryFiles")}>
          <SkillFiles
            skillId={skill().id}
            onEdit={isNative() ? undefined : props.onEdit}
            onRead={props.onRead}
          />
        </SettingGroup>
      </If>

      {/* Agents / Runtimes */}
      <If when={agentEntries().length > 0}>
        <SettingGroup
          title={text(isRuntimeMode() ? "runtimes" : "agents")}
          actions={
            editableTargets().length > 0 && ableTargets().length > 1 ? (
              <AgentChip
                testID={`skill-chip-${skill().id}-all`}
                label={uiText("libraryEveryAgent")}
                disabled={!props.canWrite || working() || skill().missing}
                selected={everyone()}
                onPress={toggleAll}
              />
            ) : undefined
          }
        >
          <Each of={agentEntries()} key={(entry) => entry.key}>
            {(entry) => (
              <LibraryAgentRow
                faceId={entry().faceId}
                name={entry().name}
                tags={entry().tags}
                detail={entry().detail}
                monoDetail={entry().monoDetail}
                checked={entry().checked}
                disabled={entry().disabled}
                testID={`skill-chip-${skill().id}-${entry().key}`}
                onToggle={(checked) => {
                  const target = entry().target;
                  if (!target) {
                    return;
                  }
                  const next = checked
                    ? assignedTo(target, props.ticked)
                      ? [...props.ticked]
                      : [...props.ticked, target.id]
                    : withoutTarget(target, props.ticked);
                  void setAgents(next);
                }}
              />
            )}
          </Each>
          <SettingCell
            style={{
              paddingHorizontal: space[16],
              paddingVertical: space[8],
              gap: space[4],
            }}
          >
            <If when={also().length > 0}>
              <Label variant="caption" tone="muted">
                {uiText("librarySharedFolderNote", {
                  names: also()
                    .map((agent) => agent.name)
                    .join(", "),
                })}
              </Label>
            </If>
            <Label variant="caption" tone="muted">
              {uiText(
                isRuntimeMode()
                  ? "libraryAgentsHintRuntime"
                  : "libraryAgentsHint",
              )}
            </Label>
          </SettingCell>
        </SettingGroup>
      </If>

      {/* Where it is placed */}
      <SettingGroup title={uiText("libraryWhere")}>
        <If
          when={
            userPlacements().length === 0 &&
            (skill().nativePlaces?.length ?? 0) === 0
          }
        >
          <SettingCell>
            <View style={{ padding: space[16] }}>
              <Label variant="small" tone="muted">
                {uiText(
                  isRuntimeMode()
                    ? "libraryNotPlacedRuntime"
                    : "libraryNotPlaced",
                )}
              </Label>
            </View>
          </SettingCell>
        </If>
        <Each
          of={skill().nativePlaces ?? []}
          key={(one) => `${one.where}:${one.path}`}
        >
          {(one) => (
            <SettingCell>
              <View style={{ padding: space[16], gap: space[2] }}>
                <Label weight={weight.medium} lines={1}>
                  {one().where === "agents"
                    ? uiText("librarySourceShared")
                    : runtimeName(one().where)}
                </Label>
                <Selectable>
                  <Label variant="caption" mono tone="muted">
                    {one().path}
                  </Label>
                </Selectable>
              </View>
            </SettingCell>
          )}
        </Each>
        <Each of={userPlacements()} key={(one) => one.where}>
          {(one) => (
            <SettingCell>
              <View style={{ padding: space[16] }}>
                <PlacementLine
                  placement={one()}
                  agentName={agentName}
                  busy={working()}
                  onResolve={(choice) => void resolve(one().where, choice)}
                />
              </View>
            </SettingCell>
          )}
        </Each>
      </SettingGroup>

      {/* Projects */}
      <If when={inProjects().length > 0}>
        <SettingGroup title={uiText("libraryProjects")}>
          <Each of={inProjects()} key={(one) => one.projectId}>
            {(one) => (
              <SettingCell>
                <View style={{ padding: space[16], gap: space[8] }}>
                  <Label weight={weight.medium} lines={1}>
                    {projectName(one().projectId)}
                  </Label>
                  <Each of={one().placements} key={(place) => place.where}>
                    {(place) => (
                      <PlacementLine
                        placement={place()}
                        busy={working()}
                        onResolve={(choice) =>
                          void resolve(place().where, choice)
                        }
                      />
                    )}
                  </Each>
                </View>
              </SettingCell>
            )}
          </Each>
        </SettingGroup>
      </If>

      <If when={confirming() === "update"}>
        <ConfirmDialog
          title={uiText("libraryUpdateEditedTitle")}
          description={uiText("libraryUpdateEditedBody")}
          confirmLabel={uiText("update")}
          tone="plain"
          phone={props.phone}
          busy={at() === "update"}
          error={confirmFailure()?.text}
          onConfirm={() => void applyUpdate(true)}
          onClose={() => {
            confirming.set("");
          }}
        />
      </If>
      <If when={confirming() === "remove"}>
        <ConfirmDialog
          title={uiText("libraryRemoveTitle", { name: skill().name })}
          description={uiText(
            isRuntimeMode() ? "libraryRemoveBodyRuntime" : "libraryRemoveBody",
          )}
          confirmLabel={uiText("libraryRemove")}
          tone="danger"
          phone={props.phone}
          busy={at() === "remove"}
          error={confirmFailure()?.text}
          onConfirm={() => void remove()}
          onClose={() => {
            confirming.set("");
          }}
        />
      </If>
    </View>
  );
}
