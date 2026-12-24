import type { JSX } from "nsh";
import { grow, SmoothScroll } from "../../components";
import { uiText } from "../../i18n";
import { useHost } from "../../services/host";
import { SettingCell, SettingGroup } from "../../ui";
import { LayerPanel } from "./layerfs-panel";
import { SettingsPageContainer } from "./layout";
import type { useSettingsOverview } from "./overview";
import { RustAccelerationPanel } from "./rust-acceleration-panel";

/** Probe and manage only the edit target. Remount both panels on a change of ID. */
export function BetaSettings(props: {
  scope: ReturnType<typeof useSettingsOverview>["scope"];
  phone: boolean;
  header?: JSX.Element;
  onTask: (id: string, returnToPage?: boolean) => void;
  onConversation?: (id: string) => void;
}) {
  const host = useHost();

  const hasLayerFs = () => host.can("layerfs.status");
  const hasRustAccel = () => host.can("rustAcceleration.status");
  return (
    <SmoothScroll style={grow} scrollbar={false} testID="beta-settings-scroll">
      <SettingsPageContainer phone={props.phone}>
        {props.header}
        <If when={props.scope.target()}>
          {(selected) => (
            <Each of={[selected()]} key={(machine) => machine.id}>
              {(machine) => (
                <>
                  <If when={hasLayerFs()}>
                    <SettingGroup
                      title={uiText("layerTitle")}
                      testID={`beta-layerfs-group-${machine().id}`}
                    >
                      <SettingCell>
                        <LayerPanel
                          grouped
                          phone={props.phone}
                          onTask={(id) => props.onTask(id, true)}
                          onConversation={props.onConversation}
                          machineName={machine().name}
                          machineId={machine().id}
                          online={props.scope.online()}
                        />
                      </SettingCell>
                    </SettingGroup>
                  </If>
                  <If when={hasRustAccel()}>
                    <SettingGroup
                      title={uiText("rustAccelTitle")}
                      testID={`beta-rust-group-${machine().id}`}
                    >
                      <SettingCell>
                        <RustAccelerationPanel
                          grouped
                          machineId={machine().id}
                          machineName={machine().name}
                          online={props.scope.online()}
                          phone={props.phone}
                        />
                      </SettingCell>
                    </SettingGroup>
                  </If>
                </>
              )}
            </Each>
          )}
        </If>
      </SettingsPageContainer>
    </SmoothScroll>
  );
}
