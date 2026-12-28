import { PlaceError } from "@yuki/places";
import { messageOf } from "@yuki/host-core/store";
import { Refusal } from "@yuki/host-core/wire";
import type { Machine } from "./machine-work";
import type { ProjectRecord } from "./projects";
import { folderNameOk } from "./places";
import type { PlaceListing } from "@yuki/client-contracts";
import { createRepository } from "./git";

/** What a new project's name may not be, as "Add project" says it (`folderNameOk`). */
const NAME_INVALID =
  'a project\'s name is one folder\'s name: no separator or control character, not "." or ".." or ".git", and nothing a folder cannot be called';

/**
 * The refusals that are about a machine and not about a place of it: nothing could be asked of it
 * (not connected, no program to ask there, ssh itself refused), or the asking went. A step that
 * fails with one of these never reached the directory, and what it says is the machine's.
 */
const UNASKED = new Set([
  "not_connected",
  "unsupported",
  "offline",
  "unknown_machine",
  "ssh_failed",
]);

/** What a failed step said of itself, for the detail a page shows underneath its own sentence. */
function detailOf(error: unknown): string {
  if (error instanceof PlaceError) {
    return error.failure.detail ?? error.failure.code;
  }
  return messageOf(error);
}

/**
 * A step of a rule that failed, said as the rule's own refusal (`code`) — unless what failed was
 * the machine itself, which is the machine's to say (`UNASKED`), and no directory's.
 */
function stepFailed(
  code: string,
  text: string,
  error: unknown,
  params: Record<string, string>,
): Refusal {
  if (error instanceof Refusal && UNASKED.has(error.problem.code)) {
    return error;
  }
  return new Refusal(code, text, { ...params, detail: detailOf(error) });
}

/**
 * A new project: a directory of `name` under `parent`, made a repository with one empty commit on
 * it (orca's `repos:create`), then added. The rule is written once, of the machine it is on: what
 * the machine does of each step — the folder made, the repository initialised, the project added,
 * and what a failure leaves behind — is the machine's (`machine-work.ts`). The name is one
 * folder's name by the machine's own rules (`folderNameOk`), never git's own `.git`. A target that
 * is there already is refused unless it is an empty directory, which is taken as it is; a target
 * that is a project already, however its parent is spelled (a link), is that project. Only what
 * this call made is taken away on a failure.
 */
export async function freshProject(
  machine: Machine,
  input: { parent: string; name: string },
): Promise<{ record: ProjectRecord; existed: boolean }> {
  const name = input.name;
  const rules = await machine.rules();
  if (!folderNameOk(name, rules)) {
    throw new Refusal("name_invalid", NAME_INVALID, { name });
  }
  const parent = await machine.place({
    op: "resolve",
    path: input.parent,
  });
  if (!parent.exists) {
    throw new Refusal("not_found", "there is nothing at that path", {
      path: parent.path,
    });
  }
  if (!parent.directory) {
    throw new Refusal("not_directory", `${parent.path} is not a directory`, {
      path: parent.path,
    });
  }
  const target = rules.join(parent.path, name);
  const known = await machine.projectAt(target);
  if (known !== undefined) {
    return { record: known, existed: true };
  }
  const there = await machine.place({
    op: "resolve",
    path: target,
  });
  let made = false;
  if (there.exists) {
    if (!there.directory) {
      throw new Refusal("not_directory", `${target} is not a directory`, {
        path: target,
      });
    }
    let entries: PlaceListing["entries"] = [];
    try {
      const listing = await machine.place({
        op: "list",
        path: target,
        files: true,
      });
      entries = listing.entries;
    } catch (error) {
      throw stepFailed(
        "target_inaccessible",
        `${target} could not be read: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    if (entries.length > 0) {
      throw new Refusal(
        "target_not_empty",
        `${name} already exists at this location and is not empty`,
        { name, path: target },
      );
    }
  } else {
    try {
      await machine.place({
        op: "mkdir",
        parent: parent.path,
        name,
      });
    } catch (error) {
      throw stepFailed(
        "create_directory_failed",
        `${target} could not be made: ${detailOf(error)}`,
        error,
        { path: target },
      );
    }
    made = true;
  }
  try {
    await createRepository(target, machine.git);
  } catch (error) {
    // Only what this call made goes: the directory, if it was made here; else the repository it
    // made in the empty directory that was there.
    await machine.discard(made ? target : rules.join(target, ".git"));
    throw error;
  }
  return machine.addProject({ path: target, name });
}
