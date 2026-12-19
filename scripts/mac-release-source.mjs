// This job checks out main with full history, before the signing job has access
// to the mac-release environment. Never execute a tag's code to validate it.
import { execFileSync } from "node:child_process";
import { stableVersion } from "./mac-release-config.mjs";

const {
  GITHUB_EVENT_NAME: event,
  GITHUB_REF: ref,
  GITHUB_SHA: sha,
} = process.env;
const smoke = event === "workflow_dispatch" && ref === "refs/heads/main";
const prefix = "refs/tags/v";
const version = smoke ? "0.0.0" : ref?.slice(prefix.length);
if (
  (!smoke && (event !== "push" || !ref?.startsWith(prefix))) ||
  !stableVersion.test(version)
) {
  throw new Error(
    "Expected a stable release tag vX.Y.Z or manual smoke build on main",
  );
}

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
// Peel annotated tags. Re-running an old event cannot publish a different commit.
const peel = (revision) =>
  git("rev-parse", "--verify", "--end-of-options", `${revision}^{commit}`);
const commit = peel(sha);
if (!smoke && peel(ref) !== commit) {
  throw new Error("Release tag changed after the push");
}
try {
  git("merge-base", "--is-ancestor", commit, "HEAD");
} catch (error) {
  throw new Error("Cannot verify that the release commit is on main", {
    cause: error,
  });
}
console.log(`version=${version}\ncommit=${commit}`);
