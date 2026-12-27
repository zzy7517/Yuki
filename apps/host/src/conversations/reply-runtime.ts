import type { ConversationState, ScheduleReply } from "./conversation-state";
import type { ConversationAccess } from "./conversation-access";
import { ReplyTurns } from "./reply-turns";
import { TurnContext } from "./turn-context";
import { ReplyBriefing } from "./reply-briefing";

export class ReplyRuntime {
  readonly state: ConversationState;
  readonly api: Pick<ConversationAccess, "memoryNote">;
  readonly turns: ReplyTurns;
  readonly context: TurnContext;
  readonly briefing: ReplyBriefing;
  constructor(
    state: ConversationState,
    schedule: ScheduleReply,
    api: ReplyRuntime["api"],
  ) {
    this.state = state;
    this.api = api;
    this.context = new TurnContext(state);
    this.briefing = new ReplyBriefing(state);
    this.turns = new ReplyTurns(state, schedule);
  }
}
