import type {
  ConversationResults,
  ConversationSummary,
  ProjectView,
} from "@yuki/client-contracts";
import { signal, type JSX } from "nsh";
import { ConfirmDialog } from "../../ui";
import { uiText } from "../../i18n";
import {
  machineRefusalText,
  type RefusalNames,
} from "../../services/machine-refusal";
import { refusalCode } from "../../services/leader-refusal";
import { problemText } from "../../services/problem-text";
import { useHost } from "../../services/host";
import { projectFailure } from "../projects/project-failure";
import { DirectoryPicker } from "../projects/directories";
import { createDirectoryChoice } from "../projects/directory-choice";

/** Whether the host kept an order as it was sent: the same ids, each in its place. */
const keptOrder = (sent: string[], kept: string[] | undefined): boolean =>
  !!kept &&
  sent.length === kept.length &&
  sent.every((id, index) => kept[index] === id);

/** The host's refusals of a chat's folders, as the project pages word them. */
const folderRefusals = new Set([
  "directory_not_in_project",
  "directory_other_machine",
  "directory_not_in_conversation",
  "directories_incomplete",
  "unknown_directory",
  "project_has_no_directory",
]);
/**
 * Why the host would not make or change the topic, in the user's words: with the names the
 * lists have where the refusal names an agent or a machine, as the project's pages word a
 * folder's refusal, else the host's sentence.
 */
const refusalText = (problem: unknown, names: RefusalNames): string => {
  const coded = machineRefusalText(problem, names);
  if (coded !== undefined) {
    return coded;
  }
  const code = refusalCode(problem);
  return code !== undefined && code !== "" && folderRefusals.has(code)
    ? projectFailure(problem).text
    : problemText(problem, names);
};

/**
 * The folders a topic of a project works in, as it is made or afterwards: the project's own
 * folders, ticked in the order the topic works in them (the first is where it starts). A topic
 * that is made opens with them. One that exists is asked of `conversations.update` with them; a
 * host from before `projects.setLeader` does not take them there and keeps the topic's folders,
 * which is said in the dialog rather than shown as done.
 */
export function TopicDirectoriesDialog(props: {
  project: ProjectView;
  /** The topic whose folders are changed; left out, a topic is made with them. */
  topic?: ConversationSummary;
  phone: boolean;
  onClose: () => void;
  /** The topic that was made, to open. */
  onCreated: (conversationId: string) => void;
}): JSX.Element {
  const host = useHost();
  const busy = signal(false);
  const error = signal("");
  const choice = createDirectoryChoice(
    () => props.project,
    // Every folder of the project can be ticked; a topic that exists opens on its own.
    undefined,
    () => props.topic?.directoryIds,
  );
  async function confirm(): Promise<void> {
    if (busy() || !choice.valid()) {
      return;
    }
    busy.set(true);
    error.set("");
    const directoryIds = choice.ids();
    try {
      if (!props.topic) {
        const created = await host.call<ConversationResults["create"]>(
          "conversations",
          "create",
          { projectId: props.project.id, directoryIds },
        );
        const id = created.conversation.id;
        props.onClose();
        props.onCreated(id);
        return;
      }
      const changed = await host.call<ConversationResults["update"]>(
        "conversations",
        "update",
        { conversationId: props.topic.id, directoryIds },
      );
      if (!keptOrder(directoryIds, changed?.conversation?.directoryIds)) {
        error.set(uiText("topicDirectoriesNotTaken"));
        return;
      }
      props.onClose();
    } catch (problem) {
      error.set(refusalText(problem, host.names));
    } finally {
      busy.set(false);
    }
  }
  return (
    <ConfirmDialog
      title={
        props.topic
          ? uiText("topicDirectoriesOf", { name: props.topic.name })
          : uiText("newTopicIn", { project: props.project.name })
      }
      description={uiText("topicDirectoriesBody")}
      confirmLabel={props.topic ? uiText("save") : uiText("topicCreate")}
      disabled={!choice.valid()}
      busy={busy()}
      error={error()}
      phone={props.phone}
      onConfirm={() => void confirm()}
      onClose={props.onClose}
    >
      <DirectoryPicker choice={choice} phone={props.phone} />
    </ConfirmDialog>
  );
}
