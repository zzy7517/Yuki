import { expectPresent } from "../../../test/expect-present";
import type {
  SkillPlacementState,
  SkillPlacementView,
  SkillView,
} from "@yuki/client-contracts";
import { WireError } from "@yuki/client-transport";
import { expect, test } from "nsh/test";
import {
  alsoReading,
  type Given,
  marksOf,
  projectPlacementsOf,
  shortGit,
  tickBlocked,
} from "../src/pages/settings/skills/library";
import { skillFailure } from "../src/pages/settings/skills/failure";
import { hostSentence, problemText } from "../src/services/problem-text";
import { skillRefusal, skillRefusalText } from "../src/services/skill-refusal";

// What the library's refusals are called in the user's words (by their code, with the names the
// host sent and without where it sent none), what is shown under them, and the sums the pane
// draws from the library's own lists: a git address as owner/repo, the marks of a skill, who
// cannot be ticked and who reads a skill all the same.

type Agent = Parameters<typeof tickBlocked>[0];

/** A refusal as the wire brings it: the host's own sentence, and under it its code. */
const refusal = (
  code: string,
  message = code,
  params?: Record<string, string>,
) => new WireError("server", message, { code, ...(params ? { params } : {}) });

const agent = (id: string, runtime: string, machineId: string | null): Agent =>
  ({ id, name: id.toUpperCase(), runtime, machineId }) as Agent;

const roots = {
  machineId: "m1",
  runtimes: [
    { runtime: "claude", directory: "/home/dev/.claude/skills" },
    { runtime: "codex", directory: "/home/dev/.codex/skills" },
  ],
};

test("each of the library's refusals is said by its code, with the name the host sent and without where it sent none", () => {
  const said = (code: string, params?: Record<string, string>) =>
    skillRefusalText(refusal(code, "the host's own sentence", params));
  expect(said("nameTaken", { name: "deploy" })).toBe(
    "A skill named deploy already exists",
  );
  // A name the host left out is said without, not as a placeholder.
  expect(said("nameTaken")).toBe("A skill of that name already exists");
  expect(said("nameTaken", { name: "" })).toBe(
    "A skill of that name already exists",
  );
  expect(said("notAFolder", { path: "~/notes.md" })).toBe(
    "~/notes.md is not a folder",
  );
  expect(said("notAFolder")).toBe("That is not a folder");
  expect(said("noSkill", { path: "~/notes" })).toBe("~/notes has no SKILL.md");
  expect(said("noSkill")).toBe("It has no SKILL.md");
  expect(said("nameUnusable")).toBe(
    "That name cannot be the name of a skill's folder",
  );
  expect(said("gitAddress")).toBe("That is not a git address");
  expect(said("gitFailed")).toBe("Git could not fetch it");
  expect(said("notFound")).toBe("That skill is no longer available");
  expect(said("notGit")).toBe("It did not come from git");
  expect(said("edited")).toBe(
    "It was changed locally. Look at it again, then update. The changed copy goes to backups",
  );
  expect(said("remoteProject")).toBe(
    "That project is on another machine. Its skills are given there",
  );
  expect(said("missing")).toBe("The skill's folder is gone from disk");
  // Every code there is has its sentence.
  for (const code of [
    "nameTaken",
    "nameUnusable",
    "notAFolder",
    "noSkill",
    "gitAddress",
    "gitFailed",
    "notFound",
    "notGit",
    "edited",
    "remoteProject",
    "missing",
  ]) {
    expect(skillRefusal(refusal(code))).toMatchObject({ code });
    expect(said(code)).not.toContain("{{");
  }
});

test("a failure that is not one of the library's refusals is said as every failure is", () => {
  // A code of nobody's (not the third phase's either): the host's sentence, as it reads.
  const other = refusal("disk_full", "the disk is full");
  expect(skillRefusal(other)).toBeUndefined();
  expect(skillRefusalText(other)).toBeUndefined();
  expect(problemText(other)).toBe("the disk is full");
  expect(skillRefusal(new Error("EACCES"))).toBeUndefined();
});

test("what the host wrote under its code is shown where that is the reason, and only there", () => {
  // Why an address is not one, and what git said: the host's own sentence, under the sentence.
  expect(
    skillFailure(
      refusal(
        "gitFailed",
        "git could not fetch it: fatal: not a git repository",
      ),
    ),
  ).toEqual({
    text: "Git could not fetch it",
    detail: "git could not fetch it: fatal: not a git repository",
  });
  expect(skillFailure(refusal("gitAddress", "the address is empty"))).toEqual({
    text: "That is not a git address",
    detail: "the address is empty",
  });
  // A name that is taken is said in full by its code: the host's sentence would repeat it.
  expect(
    skillFailure(
      refusal("nameTaken", "a skill named deploy is already", {
        name: "deploy",
      }),
    ),
  ).toEqual({
    text: "A skill named deploy already exists",
  });
  // What the host wrote is no sentence (a dump, a stack): nothing of it is shown.
  const dump = refusal(
    "gitFailed",
    "fatal: repository not found\nwarning: 2 lines\nEACCES",
  );
  expect(skillFailure(dump)).toEqual({ text: "Git could not fetch it" });
  expect(hostSentence(dump)).toBeUndefined();
});

test("a git address is said as owner/repo, whichever way it was written", () => {
  for (const [address, short] of [
    ["https://github.com/acme/deploy-skill.git", "acme/deploy-skill"],
    ["git@github.com:acme/tidy.git", "acme/tidy"],
    ["ssh://git@github.com/acme/kit", "acme/kit"],
    // A page of the repository someone pasted.
    ["https://github.com/acme/kit/tree/main/skills/kit", "acme/kit"],
    ["https://github.com/acme/kit/blob/main/README.md#skills", "acme/kit"],
    ["  https://github.com/acme/kit/  ", "acme/kit"],
    ["acme/kit", "acme/kit"],
    ["kit", "kit"],
    // A local path as an address keeps its last two.
    ["/srv/git/acme/kit", "acme/kit"],
  ] as const) {
    expect(shortGit(address)).toBe(short);
  }
});

test("who cannot be ticked for a skill, and who reads it all the same", () => {
  const agents = [
    agent("ada", "claude", null),
    agent("lin", "claude", null),
    agent("bob", "codex", null),
    agent("rex", "vibe", null),
    agent("zoe", "claude", "m-lab"),
  ];
  // An agent that says no machine is on this one; one pinned elsewhere is not.
  expect(tickBlocked(expectPresent(agents[0]), roots, "m1")).toBeUndefined();
  expect(tickBlocked(expectPresent(agents[3]), roots, "m1")).toBe(
    "libraryAgentNoFolder",
  );
  expect(tickBlocked(expectPresent(agents[4]), roots, "m1")).toBe(
    "libraryAgentOtherMachine",
  );
  // Until the roots arrive nobody is held back.
  expect(
    tickBlocked(expectPresent(agents[4]), undefined, "m1"),
  ).toBeUndefined();
  // Ticked for Ada: Lin, of the same runtime on the same machine, reads it too; the others do not.
  const also = alsoReading(agents, ["ada"], roots, "m1").map((one) => one.id);
  expect(also).toEqual(["lin"]);
  // Ticked for Bob too: nothing new, Codex has nobody else here.
  expect(
    alsoReading(agents, ["ada", "bob"], roots, "m1").map((one) => one.id),
  ).toEqual(["lin"]);
  // Ticked for nobody, nobody else reads it.
  expect(alsoReading(agents, [], roots, "m1")).toEqual([]);
});

test("the marks of a skill count what stands in a project's folder, though that is not in the skill's own list", () => {
  const placement = (state: SkillPlacementState): SkillPlacementView => ({
    where: "where",
    scope: "project",
    runtime: "claude",
    directory: "/home/dev/notes/.yuki/skills/s",
    agents: [],
    state,
    conflict: null,
    detail: null,
  });
  const skill: SkillView = {
    id: "s",
    name: "s",
    description: "",
    source: { kind: "folder", path: "/s" },
    agents: [],
    edited: false,
    missing: false,
    frontmatter: "ok",
    update: null,
    placements: [],
    projects: ["p"],
  };
  // A skill that is fine says nothing.
  expect(marksOf(skill)).toEqual([]);
  const given: Given = {
    p: [{ skillId: "s", placements: [placement("conflict")] }],
    other: [{ skillId: "another", placements: [placement("copied")] }],
  };
  // Only this skill's own placements, in whichever project.
  expect(projectPlacementsOf("s", given).map((one) => one.state)).toEqual([
    "conflict",
  ]);
  expect(projectPlacementsOf("another", given).map((one) => one.state)).toEqual(
    ["copied"],
  );
  expect(projectPlacementsOf("nobody", given)).toEqual([]);
  expect(marksOf(skill, given).map((mark) => [mark.key, mark.tone])).toEqual([
    ["conflict", "warning"],
  ]);
  // Everything to say, in its order: red for what failed, amber for what waits, grey for the facts.
  expect(
    marksOf(
      {
        ...skill,
        missing: true,
        edited: true,
        update: { state: "available", note: null },
        placements: [placement("copied")],
      },
      given,
    ).map((mark) => [mark.key, mark.tone]),
  ).toEqual([
    ["missing", "red"],
    ["edited", "neutral"],
    ["update", "warning"],
    ["conflict", "warning"],
    ["copy", "neutral"],
  ]);
  // Up to date is no mark.
  expect(
    marksOf({ ...skill, update: { state: "current", note: null } }),
  ).toEqual([]);
});
