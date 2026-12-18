import { signal } from "nsh";

/** The sidebar's inbox starts open on its two newest rows. Folding is by hand. */
export const inboxSectionFolded = signal(false);
