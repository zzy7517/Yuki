import type {
  AttachmentView,
  BoardTaskStatus,
  BoardTaskView,
  TaskActivityView,
  TaskActor,
  TaskRunView,
} from "@eta/client-contracts";
import {
  conversationEntry,
  dependencyEntry,
  parentEntry,
  statusEntry,
  subtaskEntry,
  titleEntry,
} from "@eta/client-contracts";
import { signal, Text, View } from "nsh";
import {
  Caption,
  colors,
  focusRing,
  fontFamily,
  Fonts,
  Icon,
  Label,
  Markdown,
  row,
  textFaces,
  textStyle,
} from "../../components";
import { AgentFace, UserFace } from "../../components/agent-face";
import type { IconName } from "../../components/icons";
import { dotSize, StatusDot } from "../../components/status-dot";
import { EmptyState } from "../../components/empty-state";
import { chatText, shownFiles } from "../../components/eta-editor";
import { canHover, touchScreen } from "../../components/menu";
import { densityDefaults, inCompact } from "../../components/theme";
import { border, icon, radius, space, weight } from "../../components/tokens";
import { uiText } from "../../i18n";
import { follow, relativeTime, useHost } from "../../services/host";
import { PRODUCT } from "../../product";
import { problemReason } from "../../services/problem-text";
import { taskMoment } from "./facts";
import { isActiveRunStatus } from "./run-log";
import { Button, Card, Disclosure, hint } from "../../ui";
import { pageTimeline } from "./run-fold";
import { QuietRuns, RunTimelineRow } from "./run-row";
import { statusKeys, statusName } from "./status";

/** The kinds said the same way whatever their data. */
const activityKeys: Partial<
  Record<TaskActivityView["kind"], Parameters<typeof uiText>[0]>
> = {
  description: "activityDescription",
  run_queued: "activityRunQueued",
  run_started: "activityStartedWork",
  run_completed: "activityRunCompleted",
  run_failed: "activityRunFailed",
  run_interrupted: "activityRunInterrupted",
  run_nudged: "activityRunNudged",
  archived: "activityArchived",
  unarchived: "activityUnarchived",
};

/** A stopped or failed turn says why in its sentence, one line, not under it. */
function inlineBody(entry: TaskActivityView) {
  return (
    (entry.kind === "run_interrupted" || entry.kind === "run_failed") &&
    !!entry.body?.trim()
  );
}

/**
 * What an entry's sentence names that can be opened: another task (a prerequisite, the parent, a
 * subtask), or the version of an artifact it published. An entry written before the host kept the
 * other task's id names only its number.
 */
type ActivityTarget =
  | { kind: "task"; taskId: string | null; number: number; title: string }
  | {
      kind: "artifact";
      artifactId: string;
      /** The version the entry was written for; absent on an entry that did not say. */
      version: number | undefined;
      title: string;
    };

function activityTarget(entry: TaskActivityView): ActivityTarget | undefined {
  if (entry.kind === "dependency") {
    const edge = dependencyEntry(entry.data);
    if (!edge || edge.number === null || edge.action === "unblocked")
      return undefined;
    return {
      kind: "task",
      taskId: edge.taskId,
      number: edge.number,
      title: edge.title,
    };
  }
  if (entry.kind === "parent") {
    const parent = parentEntry(entry.data);
    const ref = parent?.to ?? parent?.from;
    return ref ? { kind: "task", ...ref } : undefined;
  }
  if (entry.kind === "subtask") {
    const subtask = subtaskEntry(entry.data);
    return subtask && subtask.action !== "all_cancelled"
      ? { kind: "task", ...subtask.task }
      : undefined;
  }
  if (
    entry.kind === "artifact" &&
    typeof entry.data.artifactId === "string" &&
    typeof entry.data.title === "string"
  )
    return {
      kind: "artifact",
      artifactId: entry.data.artifactId,
      version:
        typeof entry.data.version === "number" ? entry.data.version : undefined,
      title: entry.data.title,
    };
  return undefined;
}

/** How a target reads in its sentence: its title, or a task's number when it has none. */
const targetName = (target: ActivityTarget) =>
  target.title || (target.kind === "task" ? `#${target.number}` : "");

/**
 * What an entry says on a desktop task page: a sentence, the task at the other end quoted.
 * `name` stands in for the quoted title, so a caller can find where it goes.
 */
function taskActivitySentence(entry: TaskActivityView, name?: string): string {
  const quoted = (title: string) => name ?? title;
  if (inlineBody(entry)) {
    // A raw code ("returned 529") is not a reason: the line then just says how the turn ended.
    const reason = problemReason(entry.body!.trim().replace(/\s+/g, " "));
    const failed = entry.kind === "run_failed";
    if (!reason)
      return uiText(
        failed ? "activityTurnFailedBare" : "activityTurnStoppedBare",
      );
    return uiText(failed ? "activityTurnFailed" : "activityTurnStopped", {
      reason,
    });
  }
  if (entry.kind === "status") {
    const move = statusEntry(entry.data);
    if (
      move !== undefined &&
      move.from !== null &&
      Object.hasOwn(statusKeys, move.from)
    )
      return uiText("activityStatus", {
        from: statusName(move.from),
        to: statusName(move.to),
      });
  }
  if (entry.kind === "dependency") {
    const edge = dependencyEntry(entry.data);
    if (edge) {
      const title = quoted(edge.title || `#${edge.number}`);
      if (edge.action === "added")
        return uiText("activityPrerequisiteAdded", { title });
      if (edge.action === "removed" || edge.action === "deleted")
        return uiText("activityPrerequisiteRemoved", { title });
      if (edge.action === "blocked")
        return uiText("activityBlocked", { title });
      if (edge.action === "unblocked") return uiText("activityUnblocked");
    }
  }
  if (entry.kind === "parent") {
    const parent = parentEntry(entry.data);
    if (parent?.to)
      return uiText("activityParent", {
        title: quoted(parent.to.title || `#${parent.to.number}`),
      });
    if (parent?.from)
      return uiText("activityParentRemoved", {
        title: quoted(parent.from.title || `#${parent.from.number}`),
      });
  }
  if (entry.kind === "subtask") {
    const subtask = subtaskEntry(entry.data);
    if (subtask?.action === "all_cancelled")
      return uiText("activitySubtasksCancelled");
    if (subtask)
      return uiText(
        subtask.action === "added"
          ? "activitySubtaskAdded"
          : "activitySubtaskRemoved",
        { title: quoted(subtask.task.title || `#${subtask.task.number}`) },
      );
  }
  if (entry.kind === "title") {
    const retitled = titleEntry(entry.data);
    if (retitled !== undefined)
      return uiText("activityRenamed", { title: retitled.to });
  }
  if (entry.kind === "artifact" && typeof entry.data.title === "string")
    return uiText("activityArtifact", { title: quoted(entry.data.title) });
  if (entry.kind === "conversation") {
    const linked = conversationEntry(entry.data);
    if (linked !== undefined)
      return uiText(
        linked.to === null
          ? "activityConversationRemoved"
          : "activityConversation",
      );
  }
  if (entry.kind === "created") return uiText("activityCreated");
  if (entry.kind === "comment") return uiText("activityCommented");
  return uiText(activityKeys[entry.kind] ?? "activityChanged");
}

/** Stands in for a target's title while a sentence is split around it. */
const slot = "\u0000";

/** An entry's sentence in three parts, its target's name in the middle; undefined when it has none. */
function sentenceAround(
  entry: TaskActivityView,
): [string, string, string] | undefined {
  const target = activityTarget(entry);
  if (!target) return undefined;
  const sentence = taskActivitySentence(entry, slot);
  const at = sentence.indexOf(slot);
  if (at < 0) return undefined;
  return [
    sentence.slice(0, at),
    targetName(target),
    sentence.slice(at + slot.length),
  ];
}

// --- the thread -------------------------------------------------------------------------
//
// A task's history reads as a thread: what was said is a
// message under its sender's face, open; what was delivered, what failed and what happened to a
// dependency each keep a line of their own; everything else between two of those folds into one
// "N updates" line, closed until pressed. Nothing is said twice: the first message (the
// description) already says who made the task, and a run still going is said under the thread.

/** What the thread gives a line of its own: what was said, what was delivered, what went wrong. */
const standalone = new Set<TaskActivityView["kind"]>([
  "comment",
  "artifact",
  "run_failed",
  "dependency",
]);

/** Never a line: the description already says who made the task, and a queued run is said below. */
const unlisted = new Set<TaskActivityView["kind"]>(["created", "run_queued"]);

/** How many agents a comment's pictures went to as files only (`data.imagesUnseenBy`). */
const unseenCount = (entry: TaskActivityView) =>
  Array.isArray(entry.data.imagesUnseenBy)
    ? entry.data.imagesUnseenBy.length
    : 0;

/** A sender's comments run together under one face while they follow each other within this. */
const runOn = 5 * 60_000;

/** How long a comment shows before "Expand full text". */
const commentPreview = 600;

type ThreadItem =
  | {
      kind: "message";
      entry: TaskActivityView;
      head: boolean;
      logRun?: TaskRunView;
    }
  | { kind: "line"; entry: TaskActivityView }
  | { kind: "event"; entry: TaskActivityView }
  | { kind: "updates"; entries: TaskActivityView[] }
  | { kind: "run"; run: TaskRunView }
  | { kind: "quiet"; runs: TaskRunView[] };

const sameActor = (a: TaskActor, b: TaskActor) =>
  a.kind === b.kind && (a.agentId ?? null) === (b.agentId ?? null);

/**
 * The entries of a task's timeline as the thread lays them out, oldest first.
 * On the task page (`page`) each comment is its own card, so a run of one
 * author is not folded together, and a system event is a line of its own.
 * The chat panel keeps the shared face and the folded updates.
 */
function pageItems(
  entries: TaskActivityView[],
  runs: TaskRunView[],
  executorAgentId: string | null,
): ThreadItem[] {
  const { pieces, logOn } = pageTimeline(entries, runs, executorAgentId);
  return pieces.map((piece): ThreadItem => {
    if (piece.kind === "quiet") return { kind: "quiet", runs: piece.runs };
    if (piece.kind === "run") return { kind: "run", run: piece.run };
    const entry = piece.entry;
    if (entry.kind === "comment")
      return {
        kind: "message",
        entry,
        head: true,
        logRun: logOn.get(entry.id),
      };
    return { kind: "event", entry };
  });
}

function taskThread(
  entries: TaskActivityView[],
  runs: TaskRunView[],
  page: boolean,
  executorAgentId: string | null = null,
): ThreadItem[] {
  if (page) return pageItems(entries, runs, executorAgentId);
  const going = new Set(
    runs.filter((run) => isActiveRunStatus(run.status)).map((run) => run.id),
  );
  const out: ThreadItem[] = [];
  for (const entry of entries) {
    if (unlisted.has(entry.kind)) continue;
    if (entry.kind === "run_started" && entry.runId && going.has(entry.runId))
      continue;
    const last = out.at(-1);
    if (entry.kind === "comment") {
      const head =
        page ||
        !(
          last?.kind === "message" &&
          sameActor(last.entry.actor, entry.actor) &&
          entry.createdAt - last.entry.createdAt < runOn
        );
      out.push({ kind: "message", entry, head });
    } else if (
      page &&
      (entry.kind === "run_failed" || !entry.kind.startsWith("run_"))
    )
      out.push({ kind: "event", entry });
    else if (standalone.has(entry.kind)) out.push({ kind: "line", entry });
    else if (last?.kind === "updates") last.entries.push(entry);
    else out.push({ kind: "updates", entries: [entry] });
  }
  return out;
}

/** The mark in front of a system event on the task page. */
function eventMark(entry: TaskActivityView): {
  name: IconName;
  tone: "muted" | "red";
} {
  if (entry.kind === "dependency")
    return dependencyIcon(entry) ?? { name: "link", tone: "muted" };
  if (entry.kind === "run_failed") return { name: "warning", tone: "red" };
  if (entry.kind === "artifact") return { name: "artifact", tone: "muted" };
  if (entry.kind === "status") return { name: "arrowRight", tone: "muted" };
  if (entry.kind === "title" || entry.kind === "description")
    return { name: "pencil", tone: "muted" };
  if (entry.kind === "archived" || entry.kind === "unarchived")
    return { name: "archive", tone: "muted" };
  if (entry.kind === "conversation") return { name: "chat", tone: "muted" };
  if (entry.kind === "parent" || entry.kind === "subtask")
    return { name: "link", tone: "muted" };
  return { name: "info", tone: "muted" };
}

/** A dependency line's mark: linked, unlinked, broken, or back. */
function dependencyIcon(entry: TaskActivityView) {
  const edge = dependencyEntry(entry.data);
  if (!edge) return undefined;
  if (edge.action === "blocked")
    return { name: "warning" as const, tone: "red" as const };
  if (edge.action === "unblocked")
    return { name: "refresh" as const, tone: "muted" as const };
  if (edge.action === "removed" || edge.action === "deleted")
    return { name: "linkBreak" as const, tone: "muted" as const };
  return { name: "link" as const, tone: "muted" as const };
}

export function TaskActivity(props: {
  entries: TaskActivityView[];
  runs: TaskRunView[];
  /** Who a run's events read as when the host wrote them: the task's maker, as on the web. */
  createdBy: TaskActor;
  /**
   * The heading over the thread; the chat panel has its own "N replies" rule instead. `bare` is
   * the page's: the thread is one card under a title of its own, so the heading is drawn there,
   * and the empty state is still this one's.
   */
  heading?: "desktop" | "tablet" | "phone" | "bare";
  /** The space between a face and its text; a line's text starts at 20 + this. */
  gap?: number;
  onLog?: (run: TaskRunView) => void;
  /** Go to another task the timeline names, the way its task links go there. */
  onTask?: (id: string) => void;
  /** The task, so a run row can stop or retry. The chat panel does not pass it. */
  taskId?: string;
  /** Who an executor run (agentId null) belongs to, for matching its published reply. */
  executorId?: string | null;
}) {
  const host = useHost();
  const c = colors();
  const fonts = Fonts();
  const type = textFaces();
  // What a named task or artifact is now: one gone, or out of this board's reach, cannot be opened.
  follow(() => (props.onTask ? "tasks" : undefined));
  /** An author's face: the density's (24 in a task's page, 16 in the side panel). */
  const face = densityDefaults();
  const compact = inCompact();
  const gap = () => props.gap ?? 8;
  const indent = () => face().avatar + gap();
  /** An author's name: an agent's, the user's own, or the app's for what the host wrote itself. */
  const name = (actor: TaskActor) =>
    host.agent(actor.agentId)?.name ??
    (actor.kind === "user" ? uiText("taskMe") : PRODUCT);
  const lineActor = (entry: TaskActivityView) =>
    entry.kind.startsWith("run_") && entry.actor.kind !== "agent"
      ? props.createdBy
      : entry.actor;
  const runOf = (entry: TaskActivityView) =>
    entry.runId ? props.runs.find((run) => run.id === entry.runId) : undefined;
  /** The task page draws cards. The chat panel keeps the shared thread. */
  const page = () => props.heading === "bare";
  const executorId = () =>
    props.executorId !== undefined ? props.executorId : props.createdBy.agentId;
  const items = () =>
    taskThread(props.entries, props.runs, page(), executorId());
  /** A new run is refused while one has not ended, so Retry stays off those rows. */
  const canRetry = () =>
    !props.runs.some((run) => isActiveRunStatus(run.status));
  const nextRunAt = (run: TaskRunView) => {
    const index = props.runs.findIndex((other) => other.id === run.id);
    return (
      props.runs
        .slice(index + 1)
        .find((other) => other.sessionId && other.sessionId === run.sessionId)
        ?.startedAt ?? undefined
    );
  };
  /** What a target is now: open it, it is gone, or nothing is known yet (the lists are loading). */
  const resolve = (
    target: ActivityTarget,
  ): { open: () => void } | "gone" | undefined => {
    // Nothing publishes artifacts here: one a sentence names reads as plain text.
    if (target.kind === "artifact") return undefined;
    const open = props.onTask;
    const list = host.section<BoardTaskView[]>("tasks", "list");
    if (!open || !list) return undefined;
    const tasks = [...list, ...host.list<BoardTaskView>("tasks", "archived")];
    const task =
      target.taskId === null
        ? tasks.find((item) => item.number === target.number)
        : tasks.find((item) => item.id === target.taskId);
    return task ? { open: () => open(task.id) } : "gone";
  };
  /**
   * A sentence around a named target, rendered as one inline paragraph so quotes and trailing
   * words wrap continuously with the title. While the target can be opened, the paragraph carries
   * the link role, label and keyboard focus ring, and the title span highlights on hover or focus.
   */
  const TargetSentence = (sentence: {
    target: ActivityTarget;
    parts: [string, string, string];
  }) => {
    const focused = signal(false);
    const state = () => resolve(sentence.target);
    const label = () => {
      const target = sentence.target;
      return target.kind === "artifact"
        ? sentence.parts[1]
        : uiText("activityOpenTask", {
            number: target.number,
            title: target.title || `#${target.number}`,
          });
    };
    return (
      <If
        when={typeof state() === "object" ? state() : undefined}
        else={
          <Label
            variant="caption"
            tone="muted"
            style={{ flexShrink: 1, minWidth: 0 }}
          >
            {`${sentence.parts[0]}${sentence.parts[1]}${sentence.parts[2]}`}
          </Label>
        }
      >
        {(target) => {
          const open = () => (target() as { open: () => void }).open();
          return (
            <Text
              role="link"
              accessibilityLabel={label()}
              onPress={open}
              onFocus={() => focused.set(true)}
              onBlur={() => focused.set(false)}
              focusVisibleStyle={focusRing(c())}
              hitSlop={
                touchScreen
                  ? { top: 12, bottom: 12, left: 6, right: 6 }
                  : undefined
              }
              style={{
                fontFamily: fontFamily(fonts().interface),
                ...textStyle(type("caption")),
                fontWeight: weight.regular,
                color: c().muted,
                flexShrink: 1,
                minWidth: 0,
              }}
            >
              {sentence.parts[0]}
              <Text
                focusable={false}
                onPress={open}
                hoverStyle={
                  canHover
                    ? { color: c().blue, textDecorationLine: "underline" }
                    : undefined
                }
                style={{
                  color: focused() ? c().blue : c().ink,
                  textDecorationLine: focused() ? "underline" : "none",
                  textDecorationThickness: 1,
                  cursor: "pointer",
                }}
              >
                {sentence.parts[1]}
              </Text>
              {sentence.parts[2]}
            </Text>
          );
        }}
      </If>
    );
  };
  const Line = (line: { entry: TaskActivityView }) => {
    const mark = () =>
      line.entry.kind === "dependency"
        ? dependencyIcon(line.entry)
        : line.entry.kind === "artifact"
          ? { name: "appWindow" as const, tone: "muted" as const }
          : undefined;
    const run = () => runOf(line.entry);
    const parts = () => sentenceAround(line.entry);
    return (
      <View style={{ ...row, alignItems: "flex-start", gap: space[4] }}>
        <View
          style={{
            ...row,
            gap: space[4],
            flexShrink: 0,
            minHeight: type("caption").line,
          }}
        >
          <Label variant="caption" tone="muted">
            {name(lineActor(line.entry))}
          </Label>
          <If when={mark()}>
            {(glyph) => (
              <Icon name={glyph().name} size={icon.sm} tone={glyph().tone} />
            )}
          </If>
        </View>
        <View
          style={{
            ...row,
            gap: space[4],
            flexWrap: "wrap",
            flex: 1,
            minWidth: 0,
          }}
        >
          <If
            when={parts()}
            else={
              <Label
                variant="caption"
                tone={line.entry.kind === "run_failed" ? "red" : "muted"}
                style={{ flexShrink: 1, minWidth: 0 }}
              >
                {taskActivitySentence(line.entry)}
              </Label>
            }
          >
            {(part) => (
              <TargetSentence
                target={activityTarget(line.entry)!}
                parts={part()}
              />
            )}
          </If>
          <Label variant="caption" tone="muted">
            {taskMoment(line.entry.createdAt)}
          </Label>
          <If when={props.onLog && run()}>
            {(item) => (
              <View
                role="button"
                accessibilityLabel={uiText("executionLog")}
                onPress={() => props.onLog?.(item())}
                style={{ cursor: "pointer" }}
              >
                <Label variant="caption">{uiText("executionLog")}</Label>
              </View>
            )}
          </If>
        </View>
      </View>
    );
  };
  const Updates = (fold: { entries: TaskActivityView[] }) => {
    const open = signal(false);
    const label = () =>
      uiText(fold.entries.length === 1 ? "oneTaskUpdate" : "taskUpdates", {
        count: fold.entries.length,
      });
    return (
      <View
        style={{ gap: space[4], paddingTop: space[8], paddingLeft: indent() }}
      >
        <Disclosure.Root open={open} onOpenChange={open.set}>
          <Disclosure.Trigger
            label={label()}
            style={{ alignSelf: "flex-start" }}
          >
            <Label variant="caption" tone={open() ? "ink" : "muted"}>
              {label()}
            </Label>
          </Disclosure.Trigger>
          <Disclosure.Content>
            <Each of={fold.entries} key={(entry) => entry.id}>
              {(entry) => <Line entry={entry()} />}
            </Each>
          </Disclosure.Content>
        </Disclosure.Root>
      </View>
    );
  };
  // A comment's files as a chat message shows them: a file saves, a picture opens large, and
  // pictures are chips or cards as Settings › Appearance › Images in messages says.
  const shown = [shownFiles()];
  /** The first comment of the thread: the ones after it are set apart by a rule above them. */
  const firstComment = () =>
    items().find((one) => one.kind === "message")?.entry.id;
  /** When this author was last heard from, as a short span, with the clock time on hover. */
  const When = (when: { at: number }) => (
    <View tooltip={hint(taskMoment(when.at), c)} style={{ flexShrink: 0 }}>
      <Label variant="caption" tone="muted">
        {relativeTime(when.at)}
      </Label>
    </View>
  );
  /** Whether this agent's run on the task is still going, for the dot on its face. */
  const actorLive = (actor: TaskActor) =>
    actor.kind === "agent" &&
    props.runs.some(
      (run) => isActiveRunStatus(run.status) && run.agentId === actor.agentId,
    );
  const CommentBody = (message: { entry: TaskActivityView }) => {
    const full = signal(false);
    const body = () => message.entry.body ?? "";
    const long = () => body().length > commentPreview;
    const files = () =>
      Array.isArray(message.entry.data.attachments)
        ? (message.entry.data.attachments as AttachmentView[])
        : [];
    /** The agents its pictures went to as files only: their models take no images. */
    const unseenBy = () =>
      Array.isArray(message.entry.data.imagesUnseenBy)
        ? (message.entry.data.imagesUnseenBy as string[])
        : [];
    return (
      <>
        <If when={body()}>
          <Markdown
            value={
              full() || !long() ? body() : `${body().slice(0, commentPreview)}…`
            }
            variant={compact() ? "small" : "body"}
          />
        </If>
        <If when={files().length > 0}>
          <chatText.View
            text={{ text: "", files: files() }}
            plugins={shown}
            variant="small"
            label={uiText("commentFiles")}
          />
        </If>
        <If when={unseenBy().length > 0}>
          <Label variant="caption" tone="muted">
            {uiText("commentImagesUnseen", {
              names: unseenBy()
                .map((id) => host.agent(id)?.name ?? id)
                .join(", "),
            })}
          </Label>
        </If>
        <If when={long()}>
          <View
            role="button"
            onPress={() => full.set(!full())}
            style={{ alignSelf: "flex-start", cursor: "pointer" }}
          >
            <Label variant="caption" tone="muted">
              {full() ? uiText("collapseFullText") : uiText("expandFullText")}
            </Label>
          </View>
        </If>
      </>
    );
  };
  /**
   * One top-level comment on the task page: its own card, even when the last
   * card was the same person. The author line does not stick. `position: sticky`
   * is accepted, and a `top` of 0 is the inset it asks for, but on a long
   * comment the line stays above the scrollport instead of pinning to it.
   */
  const CommentCard = (message: {
    entry: TaskActivityView;
    logRun?: TaskRunView;
  }) => {
    const actor = message.entry.actor;
    const live = () => actorLive(actor);
    return (
      <Card
        testID="comment-card"
        surface="surface"
        padding={space[16]}
        gap={space[8]}
      >
        <View
          testID="comment-author"
          style={{
            ...row,
            alignItems: "center",
            gap: space[8],
          }}
        >
          <View
            style={{
              width: face().avatar,
              height: face().avatar,
              flexShrink: 0,
            }}
          >
            <If
              when={actor.kind === "agent"}
              else={<UserFace size={face().avatar} />}
            >
              <AgentFace id={actor.agentId} size={face().avatar} />
            </If>
            <View
              style={{
                position: "absolute",
                right: 0,
                bottom: 0,
                borderRadius: radius.pill,
                borderWidth: border.thick,
                borderColor: c().surface,
                backgroundColor: c().surface,
              }}
            >
              <StatusDot
                color={live() ? c().green : c().muted}
                running={live()}
                size={dotSize}
              />
            </View>
          </View>
          <Label variant="small" weight={weight.strong}>
            {name(actor)}
          </Label>
          <When at={message.entry.createdAt} />
          <View style={{ flex: 1 }} />
          <If when={props.onLog && message.logRun?.sessionId}>
            <Button
              icon="scroll"
              iconOnly
              tone="ghost"
              label={uiText("executionLog")}
              tooltip={uiText("executionLog")}
              onPress={() => props.onLog?.(message.logRun!)}
            />
          </If>
        </View>
        <CommentBody entry={message.entry} />
      </Card>
    );
  };
  /** A system event on the task page: one grey line, an icon, the time at the end. */
  const EventLine = (line: { entry: TaskActivityView }) => {
    const mark = () => eventMark(line.entry);
    const parts = () => sentenceAround(line.entry);
    return (
      <View
        testID="system-event"
        style={{ ...row, alignItems: "center", gap: space[8] }}
      >
        <Icon name={mark().name} size={icon.md} tone={mark().tone} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <If
            when={parts()}
            else={
              <Label variant="caption" tone="muted">
                {taskActivitySentence(line.entry)}
              </Label>
            }
          >
            {(part) => (
              <TargetSentence
                target={activityTarget(line.entry)!}
                parts={part()}
              />
            )}
          </If>
        </View>
        <When at={line.entry.createdAt} />
      </View>
    );
  };
  const Message = (message: { entry: TaskActivityView; head: boolean }) => {
    /** On a headed thread a comment that opens a new author's is set apart by a rule; the side panel has not the room. */
    const ruled = () =>
      message.head &&
      message.entry.id !== firstComment() &&
      !compact() &&
      props.heading !== undefined;
    return (
      <View
        style={{
          ...row,
          alignItems: "flex-start",
          gap: gap(),
          paddingTop: message.head ? space[12] : space[4],
          ...(ruled()
            ? {
                marginTop: space[12],
                borderTopWidth: 1,
                borderColor: c().border,
              }
            : {}),
        }}
      >
        <View style={{ width: face().avatar, flexShrink: 0 }}>
          <If when={message.head}>
            <If
              when={message.entry.actor.kind === "agent"}
              else={<UserFace size={face().avatar} />}
            >
              <AgentFace
                id={message.entry.actor.agentId}
                size={face().avatar}
              />
            </If>
          </If>
        </View>
        <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
          <If when={message.head}>
            <View style={{ ...row, gap: space[8], alignItems: "baseline" }}>
              <Label variant="small" weight={weight.strong}>
                {name(message.entry.actor)}
              </Label>
              <Label variant="caption" tone="muted">
                {taskMoment(message.entry.createdAt)}
              </Label>
            </View>
          </If>
          <CommentBody entry={message.entry} />
        </View>
      </View>
    );
  };
  return (
    <View>
      <If when={props.heading === "phone"}>
        <Caption text={uiText("activity")} />
      </If>
      <If when={props.heading === "desktop" || props.heading === "tablet"}>
        <Label weight={weight.strong} style={{ paddingBottom: space[4] }}>
          {uiText("activity")}
        </Label>
      </If>
      <View style={page() ? { gap: space[12] } : undefined}>
        <Each
          of={items()}
          key={(item) =>
            item.kind === "updates"
              ? `u-${item.entries[0]!.id}`
              : item.kind === "run"
                ? `run-${item.run.id}`
                : item.kind === "quiet"
                  ? `quiet-${item.runs[0]!.id}`
                  : // A row is drawn once per key: a comment the host later says more about (its
                    // pictures were not shown to an agent) is drawn again.
                    `${item.entry.id}:${unseenCount(item.entry)}`
          }
        >
          {(item) => {
            const at = item();
            if (at.kind === "updates") return <Updates entries={at.entries} />;
            if (at.kind === "event") return <EventLine entry={at.entry} />;
            if (at.kind === "run")
              return (
                <RunTimelineRow
                  run={at.run}
                  taskId={props.taskId}
                  nextRunAt={nextRunAt(at.run)}
                  onLog={props.onLog}
                  canRetry={canRetry()}
                />
              );
            if (at.kind === "quiet")
              return (
                <QuietRuns
                  runs={at.runs}
                  taskId={props.taskId}
                  canRetry={canRetry()}
                />
              );
            if (at.kind === "message")
              return page() ? (
                <CommentCard entry={at.entry} logRun={at.logRun} />
              ) : (
                <Message entry={at.entry} head={at.head} />
              );
            return (
              <View style={{ paddingTop: space[8], paddingLeft: indent() }}>
                <Line entry={at.entry} />
              </View>
            );
          }}
        </Each>
      </View>
      <If when={props.heading && !items().length}>
        <EmptyState
          size="row"
          status="empty"
          loading={null}
          error={null}
          empty={{
            title: uiText("noActivityYet"),
            description: uiText("noActivityYetHint"),
          }}
          style={{ paddingHorizontal: 0 }}
        />
      </If>
    </View>
  );
}
