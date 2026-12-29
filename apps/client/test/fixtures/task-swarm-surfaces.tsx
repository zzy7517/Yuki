import {
  colorScheme,
  computed,
  mount,
  signal,
  Storage,
  Text,
  View,
  type JSX,
} from "nsh";
import { palette } from "../../src/components";
import {
  ConversationPanel,
  type PanelTab,
} from "../../src/pages/chat/conversation-panel";
import { NeedsYou } from "../../src/pages/chat/needs-you";
import type { OverviewFilter } from "../../src/pages/tasks/overview-model";
import { TaskWorkspaceOverview } from "../../src/pages/tasks/workspace-overview";
import { needsYou } from "../../src/services/needs-you";
import { swarmPanelFocus } from "../../src/services/swarms";
import { Fonts, Palette, Screen, type Layout } from "../../src/ui";
import {
  createSurfacesHost,
  Host,
  noop,
  now,
  singleTask,
  swarmTask,
} from "./task-swarm-surfaces-data";

const fixtureColors = () => palette(colorScheme());

async function main(): Promise<void> {
  const [storedScenario, storedLayout] = await Promise.all([
    Storage.getItem("scenario"),
    Storage.getItem("layout"),
  ]);
  const scenario = storedScenario ?? "needs-you";
  const resolvedLayout: Layout =
    storedLayout === "phone" || storedLayout === "tablet"
      ? storedLayout
      : "desktop";
  const fonts = signal({ interface: "", mono: "" });

  function Fixture(): JSX.Element {
    const calls = signal<string[]>([]);
    const lastTask = signal("");
    const lastConv = signal("");
    const panelTab = signal<PanelTab>("Tasks");
    const model = signal("");
    const overviewFilter = signal<OverviewFilter>("all");
    const overviewStats = signal(false);

    swarmPanelFocus.set(null);

    const host = createSurfacesHost({
      onCall: (entry) => {
        calls.update((prev) => [...prev, entry]);
      },
      includeWorkerAsk: scenario === "needs-you",
    });
    const needs = computed(() => needsYou(host, now));
    const names = new Map<string, string>([["p-site", "site"]]);

    return (
      <Palette.Provider value={fixtureColors}>
        <Fonts.Provider value={fonts}>
          <Screen.Provider value={() => resolvedLayout}>
            <Host.Provider value={host}>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: "row", gap: 8, padding: 4 }}>
                  <Text testID="opened-task">{`task:${lastTask()}`}</Text>
                  <Text testID="opened-conv">{`conv:${lastConv()}`}</Text>
                  <Text testID="panel-focus">{`focus:${swarmPanelFocus()?.swarmId ?? ""}:${swarmPanelFocus()?.taskId ?? ""}:${swarmPanelFocus()?.tab ?? ""}`}</Text>
                  <Text testID="wire-calls">{`calls:${calls().join("|")}`}</Text>
                </View>

                <If when={scenario === "needs-you"}>
                  <View style={{ flex: 1, width: 420 }}>
                    <NeedsYou
                      items={needs()}
                      layout={resolvedLayout}
                      onTask={(id) => {
                        lastTask.set(id);
                      }}
                      onConversation={(id) => {
                        lastConv.set(id);
                      }}
                    />
                  </View>
                </If>

                <If when={scenario === "leader-and-overview"}>
                  <View style={{ flex: 1, flexDirection: "row" }}>
                    <View style={{ width: 340, height: "100%" }}>
                      <ConversationPanel
                        id="conv-leader"
                        layout={resolvedLayout}
                        drawer={false}
                        tab={panelTab}
                        global
                        model={model}
                        members={[]}
                        group
                        memberSteps=""
                        onToggleSteps={noop}
                        onInvite={noop}
                        onRemove={noop}
                        onTask={(id) => {
                          lastTask.set(id);
                        }}
                        onRelatedTask={noop}
                        onCloseTask={noop}
                        onCloseDrawer={noop}
                      />
                    </View>
                    <View style={{ flex: 1, height: "100%" }}>
                      <TaskWorkspaceOverview
                        filter={overviewFilter}
                        statistics={overviewStats}
                        hidden={false}
                        items={[swarmTask, singleTask]}
                        archived={[]}
                        names={names}
                        layout={resolvedLayout}
                        filters={() => undefined}
                        activeFilters={[]}
                        clearFilters={noop}
                        query=""
                        onQuery={noop}
                        onOpen={(id) => {
                          lastTask.set(id);
                        }}
                      />
                    </View>
                  </View>
                </If>
              </View>
            </Host.Provider>
          </Screen.Provider>
        </Fonts.Provider>
      </Palette.Provider>
    );
  }

  mount(() => <Fixture />);
}

await main();
