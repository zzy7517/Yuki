import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

const { loaded, prune } = vi.hoisted(() => ({
  loaded: vi.fn(),
  prune: vi.fn(),
}));

vi.mock("../src/layerfs/workspace", async (load) => {
  loaded();
  return {
    ...(await load<typeof import("../src/layerfs/workspace")>()),
    pruneLayerProjects: prune,
  };
});

it("loads the dependency cache without LayerFS and lets the periodic tidy prune both stores", async () => {
  const { depsRoot } = await import("../src/deps");
  expect(loaded).not.toHaveBeenCalled();
  const { DepsTidy } = await import("../src");
  const worktrees = mkdtempSync(join(tmpdir(), "yuki-cache-tidy-"));
  try {
    const warn = vi.fn();
    const root = depsRoot(worktrees);
    const unfinished = join(root, "project", "unfinished");
    mkdirSync(unfinished, { recursive: true });
    const tidy = new DepsTidy({ root, warn });
    const now = 1_800_000_000_000;
    await tidy.evict(now);
    expect(existsSync(unfinished)).toBe(false);
    expect(prune).toHaveBeenCalledExactlyOnceWith(worktrees, {
      maxAgeMs: 30 * 24 * 60 * 60 * 1000,
      now,
    });
    expect(warn).not.toHaveBeenCalled();
  } finally {
    rmSync(worktrees, { recursive: true, force: true });
  }
});
