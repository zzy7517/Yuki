import type { ProjectView } from "@yuki/client-contracts";
import { expect, it } from "vitest";
import { TaskStore } from "../src/tasks/store";
import { connect, section } from "./client";
import { registryOf, World } from "./world";

it.each(["unarchived", "archived"])(
  "sends project counts in hello alongside an %s task without a project",
  async (state) => {
    const world = await World.start({
      runtimes: registryOf(),
      timer: false,
      taskRuns: false,
    });
    try {
      const { project } = await world.project();
      const tasks = new TaskStore(world.host.store);
      tasks.create({
        title: "In project",
        projectId: project.id,
        status: "done",
      });
      const unbound = tasks.create({
        title: "Without a project",
        status: "done",
      });
      if (state === "archived") {
        tasks.archive(unbound.id, "user", { kind: "user", agentId: null }, {});
      }

      // A new client reads the persisted rows without relying on a previous good snapshot.
      const client = connect(`${world.host.url.replace("http:", "ws:")}/ws`);
      try {
        await client.greeted;
        expect(section(client, "projects", "error")).toBeUndefined();
        const list = section<ProjectView[]>(client, "projects", "list");
        expect(list?.find((item) => item.id === project.id)?.tasks).toEqual({
          total: 1,
          done: 1,
        });
        expect(tasks.get(unbound.id)?.projectId).toBeNull();
      } finally {
        client.close();
      }
    } finally {
      await world.stop();
    }
  },
);
