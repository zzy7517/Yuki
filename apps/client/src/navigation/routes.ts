import type { IconName } from "../components/icons";
import type { Message } from "../i18n";
import type { Features } from "../services/features";

export type Page =
  | "chat"
  | "projects"
  | "tasks"
  | "schedules"
  | "settings"
  | "pending"
  | "more"
  | "onboard";

export type Destination = readonly [Page, Message, IconName];

export const sections: Destination[] = [
  ["chat", "chat", "chat"],
  ["projects", "projects", "folder"],
  ["schedules", "schedules", "routines"],
  ["pending", "pending", "bell"],
  ["tasks", "tasks", "tasks"],
];

/**
 * The sections a host has, given what it serves (`services/features`): the chat always, the rest
 * only where the host has what fills them.
 */
export const sectionsOf = (
  features: Pick<Features, "projects" | "schedules" | "pending" | "tasks">,
): Destination[] =>
  sections.filter(
    ([page]) =>
      page === "chat" ||
      (page === "projects" && features.projects()) ||
      (page === "schedules" && features.schedules()) ||
      (page === "pending" && features.pending()) ||
      (page === "tasks" && features.tasks()),
  );

export interface Navigation {
  page: Page;
  onNavigate: (page: Page) => void;
}
