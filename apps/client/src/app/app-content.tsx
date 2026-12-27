import type { WindowRef } from "nsh/desktop";
import { type JSX } from "nsh";
import { useHost } from "../services/host";
import { type AppearancePreferences } from "./appearance-preferences";
import { type AppConnection } from "./connection";
import { showsWorkspace } from "./workspace-gate";
import { Workspace } from "./workspace";
import { StartupScreen } from "./startup-screen";
import { layout } from "./app-frame";

export function AppContent(props: {
  appearance: AppearancePreferences;
  connection: AppConnection;
  win: WindowRef | undefined;
}): JSX.Element {
  const host = useHost();
  const { workspaceSettled } = props.connection;
  const {
    theme,
    chatWidth,
    chatRail,
    paletteId,
    changeTheme,
    changePalette,
    changeFonts,
    changeChatWidth,
    changeChatRail,
  } = props.appearance;
  return (
    <If
      when={showsWorkspace({
        connected: host.hasConnected(),
        everConnected: host.everConnected(),
        settled: workspaceSettled(),
      })}
      else={<StartupScreen connection={props.connection} win={props.win} />}
    >
      <Workspace
        layout={layout()}
        theme={theme()}
        onTheme={changeTheme}
        paletteId={paletteId()}
        onPalette={changePalette}
        chatWidth={chatWidth()}
        onChatWidth={changeChatWidth}
        chatRail={chatRail()}
        onChatRail={changeChatRail}
        onFonts={changeFonts}
      />
    </If>
  );
}
