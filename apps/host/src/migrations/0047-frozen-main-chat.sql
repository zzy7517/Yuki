-- A project has no Leader of its own anymore (2026-12-20): its chats keep the agent each was
-- made with, and `main` is history — the mark a chat carries because the Leader version opened
-- a project at it. `0039`'s trigger kept moving that mark to whichever agent the project was
-- configured with, so setting a project's runtime (or changing the home Leader its projects
-- follow) still made and unmade main chats, and a project that never had one grew the mark as
-- soon as its configured agent had a chat. The mark now stays where the Leader version left
-- it: nothing writes it, and what reads it — `isMain`, `mainConversationId`, the cross-machine
-- link of a historical main chat — keeps describing the same chat it did before.
--
-- The trigger is dropped rather than `0039` rewritten: an applied migration's checksum is what
-- a data directory remembers, and one that changed after it was applied is refused.

DROP TRIGGER IF EXISTS project_direct_leader;
