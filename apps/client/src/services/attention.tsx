import type {
  BoardTaskView,
  InboxItemView,
  ProjectView,
  SwarmSummaryView,
} from "@yuki/client-contracts";
import { cleanup, effect, lifecycle, Notifications, platform } from "nsh";
import { currentWindow } from "nsh/desktop";
import { PRODUCT } from "../product";
import { uiText } from "../i18n";
import { playChime } from "./chime";
import { useFeatures } from "./features";
import { follow, useHost } from "./host";
import { hostIdentity } from "./host-storage-key";
import { isOpenInboxRow } from "./inbox/order";
import { openInboxRow, inboxOpenUnread } from "./inbox-trail";
import { NotificationPreferences } from "./notification-preferences";
import { compareSwarmsNewest, swarmAlertCopy, swarmPanelFocus } from "./swarms";
import { chatUnreadTotal, formatUnread } from "./unread";

/**
 * What nsh offers the app, checked against its types before this was written:
 *
 * - `Notifications.permission` / `requestPermission` / `show` / `close` / `on("press")` /
 *   `setBadge`. Banners exist on the signed desktop bundles, iOS, Android and the web (a page
 *   has to be granted, and Android's browser only shows them from a service worker, which the
 *   bridge already skips). `setBadge` draws on the macOS Dock, the Windows taskbar, an
 *   installed web app, and the iOS home screen once notifications are allowed. Android has no
 *   count. Elsewhere the call does nothing. Each rejects with `ERR_ACCESS_DENIED` without the
 *   `notifications` capability, and with `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` where the build
 *   shows none (the terminal, an unsigned macOS bundle).
 * - The window title is `WindowRef.set({ title })` from `currentWindow()` on the desktops.
 *   On the web that call throws (there is no window; a `<Window>` is the page itself), so the
 *   document title is set directly. Off the desktops there is no window title, so those are skipped.
 * - A chime is `Sound.load` of a short clip, then `play`. `Sound.available` is false where
 *   nothing plays audio.
 *
 * Anything a platform refuses is ignored. A missing capability or an unsupported call must not
 * surface as an error.
 */

const desktop =
  platform.os === "macos" ||
  platform.os === "windows" ||
  platform.os === "linux";

function quietly(work: () => unknown): void {
  try {
    void Promise.resolve(work()).catch(() => {});
  } catch {
    // This platform has no such call.
  }
}

/** The document or window title: the unread count while the app is not in front. */
export function attentionTitle(active: boolean, total: number): string {
  const badge = formatUnread(total);
  return !active && badge !== undefined && badge !== ""
    ? `(${badge}) ${PRODUCT}`
    : PRODUCT;
}

function raise(id: string, title: string, body: string): void {
  const text = body.trim() || uiText("newReply");
  quietly(() =>
    Notifications.show({
      id,
      title,
      body: text,
      silent: true,
    }),
  );
}

function maxSwarmAskSeq(asks: readonly number[]): number {
  let highest = 0;
  for (const seq of asks) {
    if (seq > highest) {
      highest = seq;
    }
  }
  return highest;
}

function activeProjectIdSet(
  projects?: readonly ProjectView[],
): ReadonlySet<string> | undefined {
  if (projects === undefined) {
    return undefined;
  }
  const ids = new Set<string>();
  for (const project of projects) {
    if (!project.archived) {
      ids.add(project.id);
    }
  }
  return ids;
}

function isAlertableTask(
  task: BoardTaskView,
  activeProjectIds?: ReadonlySet<string>,
): boolean {
  if (
    (task.archivedAt !== undefined &&
      task.archivedAt !== null &&
      task.archivedAt !== 0) ||
    task.status === "cancelled" ||
    task.status === "done" ||
    task.status === "later"
  ) {
    return false;
  }
  if (
    activeProjectIds !== undefined &&
    task.projectId !== undefined &&
    task.projectId !== null &&
    task.projectId !== "" &&
    !activeProjectIds.has(task.projectId)
  ) {
    return false;
  }
  return true;
}

/**
 * Project active Task Swarms with open `@you` asks or `[stall]` alerts into unread task-scoped
 * Island rows so the floating capsule and Dock badge surface Swarm interruptions alongside inbox
 * questions and reviews.
 */
export function swarmAttentionItems(
  swarms: readonly SwarmSummaryView[],
  tasks: readonly BoardTaskView[],
  activeTaskId?: string,
  projects?: readonly ProjectView[],
): InboxItemView[] {
  if (swarms.length === 0) {
    return [];
  }
  const activeProjectIds = activeProjectIdSet(projects);
  const activeTasks = new Map<string, BoardTaskView>();
  for (const task of tasks) {
    if (isAlertableTask(task, activeProjectIds)) {
      activeTasks.set(task.id, task);
    }
  }
  const byTask = new Map<string, SwarmSummaryView>();
  for (const swarm of swarms) {
    const taskId = swarm.taskId;
    if (
      swarm.done !== null ||
      taskId === undefined ||
      taskId === null ||
      taskId === "" ||
      taskId === activeTaskId ||
      (swarm.asks.length === 0 && swarm.stalls === 0) ||
      !activeTasks.has(taskId)
    ) {
      continue;
    }
    const existing = byTask.get(taskId);
    if (existing === undefined || compareSwarmsNewest(swarm, existing) < 0) {
      byTask.set(taskId, swarm);
    }
  }
  const rows: InboxItemView[] = [];
  for (const [taskId, swarm] of byTask) {
    const task = activeTasks.get(taskId);
    if (!task) {
      continue;
    }
    rows.push({
      id: `swarm:${swarm.id}`,
      taskId: task.id,
      kind: swarm.asks.length > 0 ? "question" : "blocked",
      unread: true,
      archived: false,
      snoozeUntil: null,
      held: 0,
      woke: null,
      title: task.title,
      number: task.number,
      detail: swarmAlertCopy(swarm.asks.length, swarm.stalls).body,
      status: task.status,
      actorAgentId: null,
      conversationId:
        swarm.coordinatorConversationId !== ""
          ? swarm.coordinatorConversationId
          : null,
      messageId: null,
      at: swarm.updatedAt,
      surfacedAt: swarm.updatedAt,
    });
  }
  rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
  return rows;
}

export interface SwarmAttentionAlert {
  swarmId: string;
  taskId: string;
  title: string;
  body: string;
}

/**
 * Detect newly arrived `@you` asks or `[stall]` alerts across active Task Swarms, updating
 * dedupe watermarks `(swarmId -> maxAskSeq)` and `(swarmId -> stalls)` in place so repeated
 * snapshots never re-notify. Suppresses alerts while the user is actively viewing that task.
 */
export function detectSwarmAttentionAlerts(input: {
  swarms: readonly SwarmSummaryView[];
  tasks: readonly BoardTaskView[];
  projects?: readonly ProjectView[] | undefined;
  tasksLoaded: boolean;
  appActive: boolean;
  activeTaskId?: string | undefined;
  seenAskSeq: Map<string, number>;
  seenStalls: Map<string, number>;
}): SwarmAttentionAlert[] {
  if (!input.tasksLoaded) {
    return [];
  }
  const activeProjectIds = activeProjectIdSet(input.projects);
  const activeTasks = new Map<string, BoardTaskView>();
  for (const task of input.tasks) {
    if (isAlertableTask(task, activeProjectIds)) {
      activeTasks.set(task.id, task);
    }
  }
  const presentIds = new Set<string>();
  const alerts: SwarmAttentionAlert[] = [];

  for (const swarm of input.swarms) {
    presentIds.add(swarm.id);
    const maxAsk = maxSwarmAskSeq(swarm.asks);
    const prevAsk = input.seenAskSeq.get(swarm.id) ?? 0;
    const prevStalls = input.seenStalls.get(swarm.id) ?? 0;
    input.seenAskSeq.set(swarm.id, maxAsk);
    input.seenStalls.set(swarm.id, swarm.stalls);

    const taskId = swarm.taskId;
    if (
      swarm.done !== null ||
      taskId === undefined ||
      taskId === null ||
      taskId === ""
    ) {
      continue;
    }
    const task = activeTasks.get(taskId);
    if (task === undefined) {
      continue;
    }
    const viewingThisTask = input.appActive && input.activeTaskId === taskId;
    if (viewingThisTask) {
      continue;
    }
    const hasNewAsk = maxAsk > prevAsk;
    const hasNewStall = swarm.stalls > prevStalls;
    if (!hasNewAsk && !hasNewStall) {
      continue;
    }
    const title = `#${String(task.number)} ${task.title}`;
    const body = swarmAlertCopy(
      hasNewAsk ? swarm.asks.length : 0,
      hasNewStall ? swarm.stalls : 0,
    ).body;
    alerts.push({ swarmId: swarm.id, taskId, title, body });
  }

  for (const id of input.seenAskSeq.keys()) {
    if (!presentIds.has(id)) {
      input.seenAskSeq.delete(id);
      input.seenStalls.delete(id);
    }
  }
  return alerts;
}

/**
 * Banners, the chime, the icon badge and the window title for replies that finish while the
 * person is not looking. Mounted once for the workspace. The first snapshot is history, not
 * news. A muted chat still counts, and does not banner or chime.
 */
const inboxAlert = new Set(["question", "failed", "review"]);

export function Attention(props: {
  activeTaskId?: string | undefined;
  onTitle?: (title: string) => void;
  onOpenConversation: (id: string) => void;
  onOpenTask: (id: string) => void;
}): null {
  const host = useHost();
  const features = useFeatures();
  const notes = NotificationPreferences();
  follow(() => (features.swarms() ? "swarms" : undefined));
  const notifiedSwarmTask = new Map<string, string>();
  try {
    cleanup(
      Notifications.on("press", ({ id }) => {
        if (id.startsWith("chat:")) {
          props.onOpenConversation(id.slice("chat:".length));
          return;
        }
        if (id.startsWith("swarm:")) {
          const swarmId = id.slice("swarm:".length);
          const liveSwarm = host
            .list("swarms")
            .find((row) => row.id === swarmId);
          const taskId = liveSwarm?.taskId ?? notifiedSwarmTask.get(swarmId);
          if (taskId !== undefined && taskId !== "") {
            swarmPanelFocus.set({ swarmId, taskId, tab: "board" });
            props.onOpenTask(taskId);
          }
          return;
        }
        if (!id.startsWith("inbox:")) {
          return;
        }
        const item = host
          .list<InboxItemView>("inbox", "items")
          .find((row) => row.id === id.slice("inbox:".length));
        if (!item) {
          return;
        }
        openInboxRow(item, props.onOpenTask, props.onOpenConversation);
      }),
    );
  } catch {
    // No banners on this build.
  }
  let origin = "";
  const seen = new Map<string, number>();
  const seenInbox = new Map<string, string>();
  const seenSwarmAskSeq = new Map<string, number>();
  const seenSwarmStalls = new Map<string, number>();
  let baselined = false;
  let swarmsBaselined = false;
  let lastTitle: string | undefined = undefined;
  let lastBadge: number | undefined = undefined;
  effect(() => {
    const active = lifecycle() === "active";
    const now = Date.now();
    const rows = host.conversations();
    const items = host.list<InboxItemView>("inbox", "items");
    const tasks = host.tasks();
    const tasksLoaded = host.hasTarget("tasks");
    const projects = host.hasTarget("projects") ? host.projects() : undefined;
    const swarmsEnabled = features.swarms();
    const swarms = swarmsEnabled ? host.list("swarms") : [];
    const swarmAlerts =
      swarmsEnabled && tasksLoaded
        ? swarmAttentionItems(
            swarms,
            tasks,
            active ? props.activeTaskId : undefined,
            projects,
          )
        : [];
    const unreadInboxTaskIds = new Set<string>();
    for (const item of items) {
      if (
        item.unread &&
        item.report !== true &&
        item.taskId !== null &&
        item.taskId !== "" &&
        isOpenInboxRow(item, now)
      ) {
        unreadInboxTaskIds.add(item.taskId);
      }
    }
    const extraSwarmAlerts = swarmAlerts.filter(
      (alert) => alert.taskId !== null && !unreadInboxTaskIds.has(alert.taskId),
    ).length;
    const total =
      chatUnreadTotal(rows) + inboxOpenUnread(items, now) + extraSwarmAlerts;
    const title = attentionTitle(active, total);
    if (title !== lastTitle) {
      lastTitle = title;
      props.onTitle?.(title);
      if (platform.os === "web") {
        // DOM typings are not available to the shared native entry point.
        const doc: unknown = Reflect.get(globalThis, "document");
        if (typeof doc === "object" && doc !== null && "title" in doc) {
          Reflect.set(doc, "title", title);
        }
      } else if (desktop) {
        quietly(() => {
          currentWindow().set({ title });
        });
      }
    }
    const badgeCount = notes.badge() ? total : 0;
    if (badgeCount !== lastBadge) {
      lastBadge = badgeCount;
      quietly(async () => {
        await Notifications.setBadge(badgeCount);
      });
    }
    if (host.status() !== "open" || !host.hasTarget("conversations")) {
      return;
    }
    const nextOrigin = hostIdentity(host.address()) ?? "";
    if (nextOrigin !== origin) {
      origin = nextOrigin;
      seen.clear();
      seenInbox.clear();
      seenSwarmAskSeq.clear();
      seenSwarmStalls.clear();
      notifiedSwarmTask.clear();
      baselined = false;
      swarmsBaselined = false;
    }
    if (!baselined) {
      for (const row of rows) {
        seen.set(row.id, row.unread);
      }
      for (const item of items) {
        seenInbox.set(item.id, stamp(item));
      }
      if (swarmsEnabled && host.hasTarget("swarms")) {
        for (const swarm of swarms) {
          seenSwarmAskSeq.set(swarm.id, maxSwarmAskSeq(swarm.asks));
          seenSwarmStalls.set(swarm.id, swarm.stalls);
        }
        swarmsBaselined = true;
      }
      baselined = true;
      return;
    }
    const system = notes.system();
    const sound = notes.sound();
    let chime = false;
    // Record every row, even after one of them has already requested the sound.
    for (const row of rows) {
      const before = seen.get(row.id) ?? 0;
      seen.set(row.id, row.unread);
      if (
        active ||
        row.archived ||
        row.unread <= before ||
        notes.muted(row.id)
      ) {
        continue;
      }
      if (system) {
        raise(`chat:${row.id}`, row.name, row.preview);
      }
      chime = true;
    }
    for (const item of items) {
      const before = seenInbox.get(item.id);
      const next = stamp(item);
      seenInbox.set(item.id, next);
      const waiting =
        item.unread &&
        !item.archived &&
        (item.snoozeUntil === null || item.snoozeUntil <= now);
      if (active || !waiting || before === next || !inboxAlert.has(item.kind)) {
        continue;
      }
      if (system) {
        const inboxTitle =
          typeof item.number === "number"
            ? `#${item.number} ${item.title}`
            : item.title;
        raise(`inbox:${item.id}`, inboxTitle, item.detail);
      }
      chime = true;
    }
    if (swarmsEnabled && host.hasTarget("swarms")) {
      if (!swarmsBaselined) {
        for (const swarm of swarms) {
          seenSwarmAskSeq.set(swarm.id, maxSwarmAskSeq(swarm.asks));
          seenSwarmStalls.set(swarm.id, swarm.stalls);
        }
        swarmsBaselined = true;
      } else {
        const newAlerts = detectSwarmAttentionAlerts({
          swarms,
          tasks,
          projects,
          tasksLoaded,
          appActive: active,
          activeTaskId: props.activeTaskId,
          seenAskSeq: seenSwarmAskSeq,
          seenStalls: seenSwarmStalls,
        });
        for (const alert of newAlerts) {
          notifiedSwarmTask.set(alert.swarmId, alert.taskId);
          if (system) {
            raise(`swarm:${alert.swarmId}`, alert.title, alert.body);
          }
          chime = true;
        }
      }
    }
    if (sound && chime) {
      playChime();
    }
  });
  return null;
}

function stamp(item: InboxItemView): string {
  return `${item.unread ? 1 : 0}:${item.archived ? 1 : 0}:${item.kind}:${item.at}:${item.snoozeUntil ?? ""}`;
}
