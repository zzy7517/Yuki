import { signal } from "nsh";
import type { InboxListView } from "./order";

/**
 * What the inbox is showing, kept wherever its lists are drawn: the page's own list, and the
 * section of an expanded desktop sidebar. It is not the page's own state, so it outlives the
 * page: leaving the inbox for a task and coming back finds the same view, as it did when a task
 * opened over the list, and the section draws the rows that view has.
 */
export const inboxView = signal<InboxListView>("open");
/** The sidebar's inbox section is folded: its header stays, and its rows are the page's list. */
export const inboxSectionFolded = signal(false);
