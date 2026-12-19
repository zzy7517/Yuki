import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { machineLibrary } from "../src/daemon/library";

it("isolates same-name servers and skill placements across machines, including after restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "machine-library-"));
  const open = (name: string) =>
    machineLibrary(join(root, name), () => {}, join(root, name), {});
  let a = open("a");
  const b = open("b");
  try {
    for (const [machine, machineId] of [
      [a, "a"],
      [b, "b"],
    ] as const) {
      await machine.request({
        machineId,
        target: "mcp",
        action: "add",
        input: {
          name: "docs",
          transport: "stdio",
          command: machineId,
          direct: true,
          agents: ["runtime:codex"],
        },
      });
      expect(await machine.servers("codex")).toMatchObject([
        { command: machineId },
      ]);
      expect(await machine.servers("claude")).toEqual([]);
    }
    const created = await a.request({
      machineId: "a",
      target: "skills",
      action: "create",
      input: { name: "demo", description: "Example" },
    });
    const { skill } = created.result as { skill: { id: string } };
    await a.request({
      machineId: "a",
      target: "skills",
      action: "setAgents",
      input: { id: skill.id, agents: ["runtime:codex"] },
    });
    expect(existsSync(join(root, "a", ".codex/skills/demo/SKILL.md"))).toBe(
      true,
    );
    expect(
      (await b.request({ machineId: "b", target: "skills" })).sections.list,
    ).toEqual([]);
    await a.stop();
    a = open("a");
    expect(await a.servers("codex")).toMatchObject([{ command: "a" }]);
    expect(
      (await a.request({ machineId: "a", target: "skills" })).sections.list,
    ).toMatchObject([{ agents: ["runtime:codex"] }]);
  } finally {
    await Promise.all([a.stop(), b.stop()]);
    rmSync(root, { recursive: true, force: true });
  }
});
