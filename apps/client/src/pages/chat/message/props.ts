import type { MessageView, MemberView } from "@yuki/client-contracts";
import type { OpenReference } from "../workspace-links";
import type { TaskRoleContext } from "../task-role";
import type { JSX, ViewRef } from "nsh";
import type { DeliveryActions } from "../composer-delivery";
import type { OpenArtifactInput } from "../../../services/artifacts";
import type { TextSelection } from "../../../components/editor";

export interface MessageProps {
  item: MessageView;
  previousAuthor?: MessageView["author"];
  taskStartedAt?: number;
  onOpenFile?: OpenReference;
  onOpenFileInCenter?: OpenReference;
  additions: MessageView[];
  /** Inserts that cut this reply, in the order they were sent. Drawn between its processes. */
  inserts?: MessageView[];
  /** Mid-run progress notes posted by this reply's executor, drawn in true chronological order. */
  progress?: MessageView[];
  /** Task role context (executor and leader ids), when rendered inside a task conversation. */
  taskContext?: TaskRoleContext;
  canInsert: boolean;
  onInsert: () => void;
  /** The insert popover under this message or card is open. */
  inserting?: boolean;
  onInsertClose?: () => void;
  /** What the insert popover holds while it is open. */
  insertPanel?: () => JSX.Element;
  /** The next reply of the same member failed the same way: say so, not why. */
  sameFailureAsNext?: boolean;
  /**
   * A message of the reader's still on its way (the host has not taken it): faded while it goes,
   * red with why and what to do once it failed. Its row becomes the host's when that comes.
   */
  delivery?: { failure?: string } & DeliveryActions;
  phone: boolean;
  captain?: boolean;
  /** Pure read-only snapshot (e.g. native subagent timeline): hides interactive mutations & fork. */
  readOnly?: boolean;
  members: MemberView[];
  onWidgetDraft?: (text: string) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
  /** The reader selected part of the reply's text (`""`: nothing); `reply` is
   * the view around that text. */
  onSelectionChange?: (
    event: TextSelection,
    reply: ViewRef | undefined,
  ) => void;
  /** A mention's press: the member it names, by agent id. */
  onMember?: (agentId: string) => void;
  onTask?: (id: string) => void;
  onPending?: () => void;
  /** Re-run from the user message that triggered a failed reply. */
  onRetry?: () => void;
  /** Edit this user message and re-run from it (rewind). */
  onEdit?: () => void;
  onReadDraft: (item: MessageView) => void;
  registerAction: (id: string, focus: () => void) => () => void;
}
