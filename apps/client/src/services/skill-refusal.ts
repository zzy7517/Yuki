import { WireError } from "@eta/client-contracts/wire";
import { uiText } from "../i18n";

/**
 * One of the skill library's refusals, for what is asked of the library (`skills`): the code
 * the host sent, each with the names it sent for it, possibly left out.
 */
export type SkillRefusal =
  | { code: "nameTaken"; name?: string }
  | { code: "nameUnusable" }
  | { code: "notAFolder"; path?: string }
  | { code: "noSkill"; path?: string }
  | { code: "gitAddress" }
  | { code: "gitFailed" }
  | { code: "notFound" }
  | { code: "notGit" }
  | { code: "edited" }
  | { code: "remoteProject" }
  | { code: "missing" };

const codes: ReadonlySet<string> = new Set([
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
]);

/** The refusal a failure is, or undefined for any other failure. */
export function skillRefusal(problem: unknown): SkillRefusal | undefined {
  const refused = problem instanceof WireError ? problem.problem : undefined;
  const code = refused?.code;
  if (code === undefined || !codes.has(code)) {
    return undefined;
  }
  const params = refused?.params ?? {};
  const named = (key: string): string | undefined => {
    const value = params[key];
    return typeof value === "string" && value !== "" ? value : undefined;
  };
  switch (code) {
    case "nameTaken":
      return { code, name: named("name") };
    case "notAFolder":
    case "noSkill":
      return { code, path: named("path") };
    default:
      return { code } as SkillRefusal;
  }
}

/**
 * The sentence for one of the skill library's refusals, in the user's words and with the names
 * the host sent; undefined for any other failure, whose own sentence is shown as it is. A name
 * the host left out is said without (`services/machine-refusal.ts` does the same).
 */
export function skillRefusalText(problem: unknown): string | undefined {
  const refused = skillRefusal(problem);
  if (!refused) {
    return undefined;
  }
  switch (refused.code) {
    case "nameTaken":
      return refused.name === undefined
        ? uiText("skillRefusalNameTakenUnnamed")
        : uiText("skillRefusalNameTaken", { name: refused.name });
    case "nameUnusable":
      return uiText("skillRefusalNameUnusable");
    case "notAFolder":
      return refused.path === undefined
        ? uiText("skillRefusalNotAFolderUnnamed")
        : uiText("skillRefusalNotAFolder", { path: refused.path });
    case "noSkill":
      return refused.path === undefined
        ? uiText("skillRefusalNoSkillUnnamed")
        : uiText("skillRefusalNoSkill", { path: refused.path });
    case "gitAddress":
      return uiText("skillRefusalGitAddress");
    case "gitFailed":
      return uiText("skillRefusalGitFailed");
    case "notFound":
      return uiText("skillRefusalNotFound");
    case "notGit":
      return uiText("skillRefusalNotGit");
    case "edited":
      return uiText("skillRefusalEdited");
    case "remoteProject":
      return uiText("skillRefusalRemoteProject");
    case "missing":
      return uiText("skillRefusalMissing");
  }
}
