/*
 * The catalog (`src/operations.ts`) against the host's own sources: every action the host
 * registers with `op(wire, target, action, …)` has to be one the catalog names, and every name
 * the catalog has has to be one the host registers. The two are read here as text, because the
 * host does its registration at runtime and a client cannot import it.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { OPERATION_ACTIONS } from "../src/index";

const hostSources = fileURLToPath(
  new URL("../../../apps/host/src", import.meta.url),
);

/** Every TypeScript source under a directory, at any depth. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/** `op(wire, "<target>", "<action>"`, with whatever the wire is called there. */
const registration =
  /(?<![.\w])op\(\s*[\w.#]+\s*,\s*"([^"]+)"\s*,\s*"([^"]+)"/g;

/** Everything the host registers, as `target.action`. */
function registered(): string[] {
  return sources(hostSources).flatMap((file) =>
    [...readFileSync(file, "utf8").matchAll(registration)].map(
      ([, target, action]) => `${target}.${action}`,
    ),
  );
}

/** Everything the catalog declares, as `target.action`. */
const declared = Object.entries(OPERATION_ACTIONS).flatMap(
  ([target, actions]) => actions.map((action) => `${target}.${action}`),
);

describe("the operation catalog", () => {
  const host = registered();

  it("reads the host's registrations", () => {
    expect(
      host.length,
      "no `op(wire, target, action)` was found under apps/host/src",
    ).toBeGreaterThan(0);
  });

  it("has every action the host registers", () => {
    expect(
      host.filter((one) => !declared.includes(one)),
      "registered but not in the catalog",
    ).toEqual([]);
  });

  it("registers every action it has", () => {
    expect(
      declared.filter((one) => !host.includes(one)),
      "in the catalog but not registered",
    ).toEqual([]);
  });

  it("names each action once", () => {
    expect(new Set(declared).size, "an action is declared twice").toBe(
      declared.length,
    );
    expect(new Set(host).size, "an action is registered twice").toBe(
      host.length,
    );
  });
});
