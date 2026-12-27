import type {
  CloneProgress,
  MachinePlaceResults,
  PlaceRef,
} from "@yuki/client-contracts";
import { isList, isOneOf, isRecord, isStringArray } from "@yuki/json";
import { PlaceError } from "@yuki/places";

function nullableString(value: unknown): boolean {
  return value === null || typeof value === "string";
}

export function isPlaceRef(
  value: unknown,
): value is PlaceRef & Record<string, unknown> {
  return (
    isRecord(value) &&
    typeof value.path === "string" &&
    typeof value.display === "string"
  );
}

function isMatch(value: unknown): boolean {
  return (
    isPlaceRef(value) &&
    typeof value.name === "string" &&
    typeof value.git === "boolean" &&
    (value.kind === undefined || value.kind === "file") &&
    nullableString(value.projectId)
  );
}

function isEntry(value: unknown): boolean {
  return isRecord(value) && isMatch(value) && typeof value.hidden === "boolean";
}

function isCrumb(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.name === "string" &&
    typeof value.path === "string"
  );
}

function isRepo(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.nameWithOwner === "string" &&
    typeof value.cloneUrl === "string" &&
    (value.protocol === undefined ||
      isOneOf(value.protocol, ["https", "ssh"])) &&
    nullableString(value.description) &&
    nullableString(value.updatedAt)
  );
}

export function isCloneProgress(value: unknown): value is CloneProgress {
  return (
    isRecord(value) &&
    typeof value.phase === "string" &&
    (value.percent === null ||
      (typeof value.percent === "number" &&
        value.percent >= 0 &&
        value.percent <= 100))
  );
}

// A machine can be an older daemon. Validate the fields used by the host and tolerate extensions.
const checks: Record<keyof MachinePlaceResults, (value: unknown) => boolean> = {
  capabilities: (value) =>
    isRecord(value) &&
    isOneOf(value.flavor, ["posix", "win32"]) &&
    typeof value.home === "string" &&
    typeof value.git === "boolean" &&
    isOneOf(value.gh, ["ready", "signed_out", "missing"]) &&
    typeof value.mkdir === "boolean",
  resolve: (value) =>
    isPlaceRef(value) &&
    typeof value.exists === "boolean" &&
    typeof value.directory === "boolean",
  list: (value) =>
    isPlaceRef(value) &&
    (value.parent === null || isPlaceRef(value.parent)) &&
    isList(value.crumbs) &&
    value.crumbs.every(isCrumb) &&
    isList(value.entries) &&
    value.entries.every(isEntry) &&
    typeof value.truncated === "boolean" &&
    isStringArray(value.drives),
  search: (value) =>
    isRecord(value) &&
    typeof value.query === "string" &&
    typeof value.truncated === "boolean" &&
    isList(value.matches) &&
    value.matches.every(isMatch),
  mkdir: isPlaceRef,
  repos: (value) =>
    isRecord(value) &&
    ((value.available === true &&
      isList(value.repos) &&
      value.repos.every(isRepo)) ||
      (value.available === false &&
        isOneOf(value.reason, ["gh_missing", "gh_signed_out"]))),
  clone: isPlaceRef,
};

function matches<K extends keyof MachinePlaceResults>(
  name: K,
  value: unknown,
): value is MachinePlaceResults[K] {
  return checks[name](value);
}

export function placeResult<K extends keyof MachinePlaceResults>(
  name: K,
  value: unknown,
): MachinePlaceResults[K] {
  if (!matches(name, value)) {
    throw new PlaceError("other", `invalid response to places.${name}`);
  }
  return value;
}
