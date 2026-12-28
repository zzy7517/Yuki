/**
 * How the helper's app layer (`native/computer-use/app/`) uses the macOS SDK. That layer compiles
 * only on a Mac, and nothing in the Commit gate compiles it, so it is read here as text, for the
 * ways it has failed on a Mac while every check on Linux was green:
 *
 * - a constant that is not in the SDK at all (`kAXSearchFieldRole` once): the stub modules a Linux
 *   typecheck runs against were written from this code, so they had it too;
 * - a system constant handed on as it comes: the SDK brings each over as `String` or as `CFString`
 *   by the way its header spells it, and on Linux the two are one type, so a missing cast shows
 *   only when a Mac refuses it;
 * - a package that does not say which systems it runs on: a Mac then builds its tests for one
 *   where `Task` does not exist yet.
 *
 * It says nothing about whether a call is right for the Mac it reaches; only a Mac says that.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HELPER = fileURLToPath(
  new URL("../../../native/computer-use/", import.meta.url),
);
const PACKAGING = fileURLToPath(
  new URL("../../../scripts/mac-computer-use.mjs", import.meta.url),
);

/**
 * Every system constant the app layer names. Each was read in the SDK's own headers (10.15, 11.3
 * and 14.5, 2026-12-27; the two window keys on 2026-12-28, in 11.3); one that is not here is
 * added only after it has been read there.
 */
const READ_IN_THE_SDK = [
  "kAXButtonRole",
  "kAXCheckBoxRole",
  "kAXChildrenAttribute",
  "kAXComboBoxRole",
  "kAXConfirmAction",
  "kAXDescriptionAttribute",
  "kAXDisclosureTriangleRole",
  "kAXEnabledAttribute",
  "kAXFocusedAttribute",
  "kAXFocusedWindowAttribute",
  "kAXIdentifierAttribute",
  "kAXIncrementorRole",
  "kAXMainWindowAttribute",
  "kAXMenuBarAttribute",
  "kAXMenuButtonRole",
  "kAXMenuItemRole",
  "kAXMinimizedAttribute",
  "kAXPickAction",
  "kAXPopUpButtonRole",
  "kAXPositionAttribute",
  "kAXPressAction",
  "kAXRadioButtonRole",
  "kAXRoleAttribute",
  "kAXRowRole",
  "kAXSecureTextFieldSubrole",
  "kAXSelectedAttribute",
  "kAXSelectedTextAttribute",
  "kAXSizeAttribute",
  "kAXSliderRole",
  "kAXSubroleAttribute",
  "kAXTextAreaRole",
  "kAXTextFieldRole",
  "kAXTitleAttribute",
  "kAXValueAttribute",
  "kAXWindowsAttribute",
  "kCFBooleanFalse",
  "kCFBooleanTrue",
  "kCGImageDestinationLossyCompressionQuality",
  "kCGNullWindowID",
  "kCGWindowAlpha",
  "kCGWindowBounds",
  "kCGWindowIsOnscreen",
  "kCGWindowLayer",
  "kCGWindowName",
  "kCGWindowNumber",
  "kCGWindowOwnerPID",
  "kCGWindowSharingState",
  "kSecCodeInfoFlags",
  "kSecCodeInfoTeamIdentifier",
  "kSecCSSigningInformation",
] as const;

/** The ones that are not the name of anything: two booleans, a window id, the bits of a flag. */
const NOT_NAMES: ReadonlySet<string> = new Set([
  "kCFBooleanFalse",
  "kCFBooleanTrue",
  "kCGNullWindowID",
  "kSecCSSigningInformation",
]);

const CONSTANT = /\b(k(?:AX|CG|Sec|CF|UT)[A-Za-z0-9]+)/gu;

/** One use of a system constant: its name, what follows it on its line, and where that is. */
interface Use {
  readonly name: string;
  readonly after: string;
  readonly where: string;
}

/** Every use in the app layer. */
function uses(): Use[] {
  const dir = join(HELPER, "app");
  const out: Use[] = [];
  const files = readdirSync(dir)
    .filter((one) => one.endsWith(".swift"))
    .toSorted();
  expect(files.length, "Swift files of the app layer").toBeGreaterThan(5);
  for (const file of files) {
    const lines = readFileSync(join(dir, file), "utf8").split("\n");
    for (const [index, raw] of lines.entries()) {
      // What a comment says and what a string literal holds are not uses.
      const text = raw.replace(/\/\/.*$/u, "").replaceAll(/"[^"]*"/gu, '""');
      for (const match of text.matchAll(CONSTANT)) {
        out.push({
          name: match[1] ?? "",
          after: text.slice(match.index + match[0].length),
          where: `${file}:${String(index + 1)}`,
        });
      }
    }
  }
  return out;
}

/** The major version of a system, as `14` in `14.0`. */
function major(version: string): string {
  const found = /^(\d+)\./u.exec(version);
  expect(found, `a version with a major part: ${version}`).not.toBeNull();
  return found?.[1] ?? "";
}

describe("the app layer's use of the macOS SDK, as its source spells it", () => {
  it("names only system constants that were read in the SDK's headers", () => {
    const named = [...new Set(uses().map((one) => one.name))].toSorted();
    expect(named).toEqual([...READ_IN_THE_SDK].toSorted());
  });

  it("casts every name where it is used, so it compiles however the SDK brings it over", () => {
    const uncast = uses()
      .filter((one) => !NOT_NAMES.has(one.name))
      .filter((one) => !/^\s*as (CFString|String)\b/u.test(one.after))
      .map((one) => `${one.name} at ${one.where}`);
    expect(uncast).toEqual([]);
  });

  it("builds its tests for the oldest macOS the release compiles it for", () => {
    const manifest = readFileSync(join(HELPER, "Package.swift"), "utf8");
    const platforms = /platforms:\s*\[\.macOS\(\.v(\d+)\)\]/u.exec(manifest);
    expect(platforms?.[1], "the package's platforms").toBeDefined();
    const release = /COMPUTER_USE_MIN_MACOS = "([^"]+)"/u.exec(
      readFileSync(PACKAGING, "utf8"),
    );
    expect(release?.[1], "the release's oldest macOS").toBeDefined();
    expect(platforms?.[1]).toBe(major(release?.[1] ?? ""));
  });
});
