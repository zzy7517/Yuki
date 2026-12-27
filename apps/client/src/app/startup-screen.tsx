import type { WindowRef } from "nsh/desktop";
import { type JSX, View } from "nsh";
import { grow, colors } from "../ui";
import { Revealed } from "../components/loading-skeleton";
import { trafficLightHeight, windowCaption } from "../ui/desktop-frame";
import { WindowCaption } from "../ui/window-caption";
import { PRODUCT } from "../product";
import { Connection, WorkspaceSkeleton } from "../pages/connection";
import { type AppConnection } from "./connection";
import { layout } from "./app-frame";

export function StartupScreen(props: {
  connection: AppConnection;
  win: WindowRef | undefined;
}): JSX.Element {
  const {
    mode,
    startingLocal,
    localStartFailure,
    offerError,
    bootLocalHost,
    connect,
    loadingWorkspace,
    workspaceSettled,
  } = props.connection;
  const win = props.win;
  const c = colors();
  return (
    <View style={{ ...grow, backgroundColor: c().canvas }}>
      <If when={layout() !== "phone" ? windowCaption(win) : undefined}>
        {(native) => <WindowCaption win={native()} title={PRODUCT} />}
      </If>
      <If
        when={
          layout() !== "phone" &&
          !windowCaption(win) &&
          trafficLightHeight(win) > 0
        }
      >
        <View
          desktop={{ windowDrag: true }}
          style={{
            height: trafficLightHeight(win),
            flexShrink: 0,
          }}
        />
      </If>
      <If
        when={loadingWorkspace() || !workspaceSettled()}
        else={
          <Connection
            layout={layout()}
            mode={mode}
            resuming={startingLocal()}
            localFailure={localStartFailure()}
            offerError={offerError()}
            onRetryLocal={bootLocalHost}
            onConnect={connect}
          />
        }
      >
        <Revealed>
          <WorkspaceSkeleton layout={layout()} />
        </Revealed>
      </If>
    </View>
  );
}
