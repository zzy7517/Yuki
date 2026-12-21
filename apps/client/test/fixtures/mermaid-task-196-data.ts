/**
 * Exact Mermaid sequence diagrams captured verbatim from Task #196
 * ("对照 Orca 与 Loomr 的 Leader 和 Worker 交互流程，从派工到验收") via `get_task`.
 */
export const TASK_196_ORCA_MERMAID = `sequenceDiagram
    actor User as 用户 [人工]
    participant Coord as Coordinator / Bot [模型]
    participant RT as Orca Runtime + SQLite [代码]
    participant W as Worker (Chat或PTY) [模型]

    User->>Coord: 1. 要求修复 bug（Chat / Slack / Linear）
    Coord->>RT: 2. [模型] 拆任务并调 worker-start --spec ... --worktree new-child
    RT->>RT: 3. [代码] 建 Run/Task/Dispatch，建隔离 git worktree 与独立会话
    RT->>W: 4. [代码] 注入 buildDispatchPreamble + TASK（Chat用 delivery:'now'）
    RT-->>Coord: 5. [代码] 返回含 dispatchId/taskId 的 receipt；Coord 结束本轮等待

    Note over W: 6. Worker 排查代码，遇到歧义需澄清
    W->>RT: 7. [模型] orca orchestration ask --question "..."（默认 wait=false 立刻返回）
    RT->>RT: 8. [代码] db.createQuestion 写入 run:<runId> 邮箱，触发 notifyMessageArrived
    RT-->>Coord: 9. [代码] 唤醒 Coordinator（Chat推整卡 / PTY写pointer）
    alt Coordinator 可直接判断 [模型]
        Coord->>RT: 10a. orca orchestration reply --id <qid> --body "<答复>"
    else 需问用户 [模型+人工]
        Coord->>RT: 10b. send --to dispatch:<id> --thread-id <qid> 稳住 Worker
        Coord->>User: 询问用户（Bot 可设 Item 为 needs-you 等用户点选）
        User->>Coord: 给出答复
        Coord->>RT: 10c. orca orchestration reply --id <qid> --body "<答复>"
    end
    RT->>W: 11. [代码] deliverQuestionAnswer 写 answer 并唤醒 dispatch:<id>

    Note over W: 12. Worker 修改代码、运行测试验证
    opt 可选被动进度
        W->>RT: [模型] task-update --note "..."（或无 --item 的 status，被拦截为被动笔记，不唤醒 Coord）
    end
    opt 可选运行期插话
        Coord->>RT: [模型] send --to dispatch:<id> [--interrupt] --body "..."
        RT->>W: [代码] 排队投递（或 --interrupt 先停当前 turn 再推送）
    end

    W->>RT: 13. [模型] send --type worker_done --task-id T --dispatch-id D --outcome succeeded --body "<3句证据>"
    RT->>RT: 14. [代码] commitWorkerDoneMessageMutation 事务内即时 reconcileLifecycleMessage -> settleWorkerReport（结算 Dispatch+Task、解锁下游、挂 auto_release）
    RT->>Coord: 15. [代码] notifyMessageArrived -> 空闲直推 / 忙碌排队折叠
    Coord->>Coord: 16. [模型] 阅读报告与证据（仅缺口或矛盾时复跑检查），决定验收或发 send 续跑返工
    Coord->>User: 17. [模型] 向用户汇报结果、证据与遗留项（Bot 同步关 Item / watch-pr）`;

export const TASK_196_LOOMR_MERMAID = `sequenceDiagram
    actor User as 用户 [人工]
    participant Lead as Guarded Lead [模型]
    participant Ledger as feed-v2.jsonl + serve/guard [代码]
    participant Rec as Reconciler + Kernel [代码]
    participant W as Worker (hc/rex 终端) [模型]

    User->>Lead: 1. 在 Quiet Lead Chat 让 Lead 修一个 bug
    alt 路径 A：Lead 手动派工 (post --launch)
        Lead->>Ledger: 2a. [模型] loomr post --repo R --title "..." --launch --body -
        Ledger->>W: 3a. [代码] ensureWorktree(wt/<slug>) + hc run 注入 firstPrompt + armWatchdog
    else 路径 B：自主流水线 (post --auto --tier L0/L1 --owns ...)
        Lead->>Ledger: 2b. [模型] 写带 tier + owns 的 intent（或 loomr apply 原子 DAG）
        Rec->>Ledger: 3b. [代码] 10s tick 折叠账本 -> planReconcile(launch)
        Rec->>W: 3c. [代码] ensureClone(--no-hardlinks) + sandbox-exec/bwrap + LOOMR_OUTBOX 启动 Worker
    end

    W->>Ledger: 4. [模型] loomr show <T> 读取完整需求、关联线程与 dead_ends（Tabu List）

    Note over W: 5. 遇到需澄清/不可逆决策或需求冲突
    W->>Ledger: 6. [模型] loomr reply <T> --kind blocked --blocked-kind awaiting_approval --option A --option B ...
    Note right of W: （若在沙箱内，先写 LOOMR_OUTBOX，10s tick drainOutboxes 以可信身份入账）
    Ledger->>Lead: 7a. [代码] classifyInterrupt='interrupt' -> noticeToLead（空闲直发 / 忙碌入 notify-queue）
    Ledger-->>User: 7b. [代码] 同步出现在 Web/Herdr Inbox 决策卡（带 expected_event_id/head 版本锁）
    alt Lead 可自决（非 awaiting_approval）[模型]
        Lead->>Ledger: 8a. loomr reply <T> --kind decision --role lead "<裁决>"
    else 需人工拍板 [人工]
        User->>Ledger: 8b. Inbox 一键点选 -> POST /api/reply -> executeReply(role='human')
    end
    Ledger->>W: 9. [代码] executeReply 写账本后单次 hc send 通知 Worker + armWatchdog（若 Worker 已死则改中断 Lead）

    Note over W: 10. Worker 实现修复、提交 commit、跑 contract.check / harness.sh check
    W->>Ledger: 11. [模型] loomr submit -m "..." --summary "..."（或 reply --kind evidence --cmd ... --exit 0 --head <sha>）

    alt 路径 A：手动线程验收
        Ledger->>Lead: 12a. [代码] classifyInterrupt(auto=false)='interrupt' -> 空闲立即 hc send / 忙碌入 notify-queue（2s刷）
        Lead->>Ledger: 13a. [模型] loomr show <T> 核对证据；若未处理就停，guard.js L1 Stop门禁拦截
        Lead->>Ledger: 14a. [模型] loomr verify --thread <T> --cmd ... --exit 0 --retire（HEAD绑定 + Auto-Ratchet + 回收worktree）
        Lead->>User: 15a. [模型] 在 Chat 向用户汇报
    else 路径 B：--auto 线程（L0/L1 零打断自主验收）
        Ledger-->>Lead: 12b. [代码] classifyInterrupt(auto=true)='piggyback' -> 0 唤醒 Lead！
        Rec->>Rec: 13b. [代码] 10s tick: verify_proof（merge-tree 集成 + Kernel 5门禁 + contract.check 含1次flaky重试）
        alt 门禁拒绝且可修复且 bounces<1
            Rec->>W: 13c. [代码] attempt_bounce 打回活着的 Worker 限改 1 次
        else 通过并签发 proof
            Rec->>Ledger: 14b. [代码] ship（按最新 main 重判 + contract.deliver 合并 + 写 verify & auto_ship_ok + 回收克隆）
            Ledger-->>Lead: 15b. [代码] 下次 Lead 收到任何消息时，deliverToLead 头部自动拼 [since last turn: T shipped <sha>]
        end
    end`;

export const TASK_196_REPORT_MARKDOWN = `### 2.1 Orca 完整流程（编排模式；Bot 派工走同一编排内核）

\`\`\`mermaid
${TASK_196_ORCA_MERMAID}
\`\`\`

### 2.2 Loomr 完整流程（同时涵盖：手动/Lead 驱动路径 vs \`--auto\` 自主 Reconciler 路径）

\`\`\`mermaid
${TASK_196_LOOMR_MERMAID}
\`\`\`

| 维度 | Orca | Loomr |
| --- | --- | --- |
| 架构 | 邮箱驱动 | 纯代码控制面 |

\`\`\`ts
const keepNormalCode = true;
\`\`\``;
