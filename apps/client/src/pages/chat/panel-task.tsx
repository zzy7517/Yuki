import type { Layout } from "../../ui";
import type { JSX } from "nsh";

import type { OpenArtifactInput } from "../../services/artifacts";
import { noWindowChrome, WindowChrome } from "../../ui/desktop-frame";
import { TaskDetail } from "../tasks/task-detail";

/**
 * A task opened in the conversation panel: under the tabs of the chat's side panel, compact, with
 * the panel's own way back. The same page as everywhere else, docked.
 */
export function PanelTask(props: {
  id: string;
  layout: Layout;
  onClose: () => void;
  onTask: (id: string) => void;
  onOpenArtifact?: ((input: OpenArtifactInput) => void) | undefined;
}): JSX.Element {
  return (
    <WindowChrome.Provider value={() => noWindowChrome}>
      <TaskDetail
        id={props.id}
        layout={props.layout}
        docked
        onClose={props.onClose}
        onTask={props.onTask}
        onOpenArtifact={props.onOpenArtifact}
      />
    </WindowChrome.Provider>
  );
}
