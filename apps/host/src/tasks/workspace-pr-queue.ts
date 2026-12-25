import { taskMessageMeta } from "@yuki/client-contracts";
import type { Engine } from "../conversations/engine";
import { sanitizeSecretText } from "../redact";
import { Refusal } from "../wire";
import type { TaskWorkspace } from "./task-workspace";

type Request = NonNullable<Parameters<Engine["send"]>[0]["reviewRequest"]>;

/** The message queue and its active reply already track delivery, including across reconnects. */
export class ReviewQueue {
  constructor(
    private engine: Engine,
    private workspace: TaskWorkspace,
  ) {}

  #request(chat: string, id: string) {
    const row = this.engine.timeline.get(id);
    if (
      row?.conversationId !== chat ||
      row.author !== "user" ||
      row.data.reviewCompleted
    )
      return;
    const request = row.data.reviewRequest as Request | undefined;
    if (!request?.previewVersion || !request.base || !request.branch) return;
    return request;
  }

  pending(
    taskId: string,
    directoryId: string | undefined,
    branch: string | undefined,
  ) {
    const chat = this.engine.conversations.taskChatId(taskId);
    if (!chat || !branch) return;
    const matches = (id: string) => {
      const request = this.#request(chat, id);
      return request?.branch === branch && request.directoryId === directoryId;
    };
    for (const reply of this.engine.timeline.active(chat))
      if (taskMessageMeta(reply.data).inputIds.some(matches))
        return { stage: "generating" as const };
    for (const input of this.engine.queue.inputs(chat, null))
      if (input.message_id && matches(input.message_id))
        return { stage: "queued" as const };
    return undefined;
  }

  async enqueue(
    taskId: string,
    directoryId: string | undefined,
    branch: string,
    executor: string,
    draft: boolean,
    version?: string,
    locale?: string,
  ) {
    if (!branch.trim()) throw new Refusal("bad_args", "A branch is required.");
    const preview = await this.workspace.previewPullRequest(
      taskId,
      directoryId,
      { branch },
      true,
    );
    if (
      (preview.changeCount && !version) ||
      (version !== undefined && preview.version !== version)
    )
      throw new Refusal(
        "branch_changed",
        "Preview the changes before queuing a commit.",
      );
    const chat = this.engine.conversations.taskChatId(taskId);
    if (!chat)
      throw new Refusal("task_unavailable", "No execution conversation.");
    if (this.pending(taskId, directoryId, branch))
      throw new Refusal(
        "pr_pending",
        "A request for this branch is already in the conversation.",
      );
    const target = `${preview.repo} · ${branch} → ${preview.base}`;
    const autoCommit = preview.changeCount > 0;
    const { message } = await this.engine.send({
      conversationId: chat,
      expectedAgentId: executor,
      mode: "queue",
      reviewRequest: {
        branch,
        base: preview.base,
        directoryId,
        executor,
        previewVersion: preview.version,
        draft,
        autoCommit,
      },
      text:
        locale === "zh-CN"
          ? `请${autoCommit ? "提交并推送已确认的更改" : "推送当前分支"}，创建${draft ? "草稿 " : " "}PR 并回复链接。\n${target}`
          : `Please ${autoCommit ? "commit and push the confirmed changes" : "push this branch"}, open a ${draft ? "draft " : ""}PR and share the link.\n${target}`,
    });
    return { messageId: message.id };
  }

  async execute(
    taskId: string,
    executor: string,
    runId: string,
    id: string,
    title?: string,
    body?: string,
  ) {
    const chat = this.engine.conversations.taskChatId(taskId);
    const request = chat && this.#request(chat, id);
    if (
      !chat ||
      !request ||
      request.executor !== executor ||
      this.engine.conversations.get(chat)?.stewardId !== executor ||
      !this.engine.timeline.active(chat).some((reply) => {
        const meta = taskMessageMeta(reply.data);
        return (
          reply.agentId === executor &&
          meta.taskRunId === runId &&
          meta.inputIds.includes(id)
        );
      })
    )
      throw new Refusal(
        "pr_not_requested",
        "No matching workspace request in this turn.",
      );
    const { directoryId } = request;
    if (title === undefined && body === undefined)
      return this.workspace.pullRequestMaterial(taskId, directoryId, request);
    if (!title?.trim() || !body?.trim())
      throw new Refusal("bad_args", "Supply both the title and body.");
    // Claim before the first await. A lost tool response must never authorize another write.
    const timeline = this.engine.timeline;
    const row = timeline.get(id);
    if (!row || row.data.reviewStarted)
      throw new Refusal("pr_not_requested", "This request was already used.");
    timeline.setData(id, { ...row.data, reviewStarted: true });
    try {
      const result = await this.workspace.createPullRequest(
        taskId,
        directoryId,
        {
          ...request,
          title: sanitizeSecretText(title.trim()),
          body: sanitizeSecretText(body),
        },
      );
      return JSON.stringify(result);
    } finally {
      const latest = timeline.get(id);
      if (latest)
        timeline.setData(id, { ...latest.data, reviewCompleted: true });
    }
  }
}
