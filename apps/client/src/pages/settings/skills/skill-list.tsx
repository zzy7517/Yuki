import type {
  AgentView,
  MachineView,
  SkillRootsView,
  SkillView,
} from "@eta/client-contracts";
import type { Layout } from "../../../components";
import { signal, View } from "nsh";
import { SmoothScroll } from "../../../components/smooth-scroll";
import {
  Button,
  colors,
  focusRing,
  grow,
  Header,
  Icon,
  Label,
  row,
} from "../../../components";
import { EmptyState } from "../../../components/empty-state";
import { ListSkeleton } from "../../../components/loading-skeleton";
import { icon, space, weight } from "../../../components/tokens";
import { uiText, useText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { useLoadState } from "../../../services/load-status";
import { SettingCell, SettingGroup } from "../../../ui";
import { emptyStyle, SectionHeader } from "../section";
import { AddSkillDialog } from "./add-skill-dialog";
import { type Given, marksOf, sourceShort } from "./library";
import { SkillMarks } from "./marks";
import { SkillDialog } from "./skill-dialog";
import { SkillEditor } from "./skill-editor";

/**
 * Settings › Skills: the host's library of skills, each a folder with a `SKILL.md`. One is added
 * from a local folder or a git address, and opened to be ticked for agents, seen where it is
 * placed, edited, updated or removed.
 */
export function SkillSettings(props: { layout: Layout; onBack: () => void }) {
  const host = useHost();
  const text = useText();
  const phone = () => props.layout === "phone";
  follow(() => "skills");
  follow(() => "agents");
  // This computer's id, for which agents are on the machine the library is on.
  follow(() => "machines");
  const adding = signal(false);
  const opened = signal<string | undefined>(undefined);
  const editing = signal<string | undefined>(undefined);
  const skills = () => host.list<SkillView>("skills");
  const load = useLoadState({ targets: () => ["skills"] });
  const agents = () => host.people();
  const roots = () => host.section<SkillRootsView>("skills", "roots");
  /** What the projects are given: a skill's marks count a conflict in a project's folder too. */
  const given = () => host.section<Given>("skills", "projects");
  const primaryId = () =>
    host.list<MachineView>("machines").find((one) => one.kind === "primary")
      ?.id;
  /** The skill whose dialog is open, as the library has it now; gone, its dialog goes with it. */
  const skill = () => skills().find((one) => one.id === opened());
  return (
    <View style={grow}>
      <Header
        title={text("skills")}
        onBack={phone() ? props.onBack : undefined}
      />
      <SmoothScroll style={grow}>
        <View style={{ paddingBottom: space[24] }}>
          <SectionHeader
            title={text("skills")}
            count={skills().length || undefined}
            description={uiText("libraryHint")}
          />
          <If
            when={skills().length === 0}
            else={
              <SettingGroup>
                <Each of={skills()} key={(item) => item.id}>
                  {(item) => (
                    <SettingCell>
                      <SkillRow
                        item={item()}
                        given={given()}
                        agents={agents()}
                        onPress={() => opened.set(item().id)}
                      />
                    </SettingCell>
                  )}
                </Each>
              </SettingGroup>
            }
          >
            <View style={emptyStyle}>
              <EmptyState
                size="page"
                width="narrow"
                status={load.shown()}
                loading={<ListSkeleton label={uiText("libraryLoading")} />}
                error={{
                  title: uiText("libraryDidNotLoad"),
                  description: load.why(),
                  retry: load.retry,
                  retrying: load.retrying(),
                }}
                empty={{
                  title: uiText("libraryEmptyTitle"),
                  description: uiText("libraryEmptyHint"),
                }}
              />
            </View>
          </If>
          <View style={{ paddingHorizontal: space[16] }}>
            <Button
              label={uiText("libraryAdd")}
              tone="primary"
              icon="plus"
              disabled={!host.can("skills.add")}
              onPress={() => adding.set(true)}
            />
          </View>
        </View>
      </SmoothScroll>
      <If when={adding()}>
        <AddSkillDialog
          phone={phone()}
          onAdded={(one) => {
            adding.set(false);
            opened.set(one.id);
          }}
          onClose={() => adding.set(false)}
        />
      </If>
      <If when={skill()}>
        {(one) => (
          <SkillDialog
            skill={one()}
            phone={phone()}
            agents={agents()}
            roots={roots()}
            primaryId={primaryId()}
            projects={host.projects()}
            onEdit={() => editing.set(one().id)}
            onRemoved={() => opened.set(undefined)}
            onClose={() => opened.set(undefined)}
          />
        )}
      </If>
      <If when={editing() !== undefined && skill() !== undefined}>
        <SkillEditor
          skillId={skill()!.id}
          phone={phone()}
          onClose={() => editing.set(undefined)}
        />
      </If>
    </View>
  );
}

/** One skill of the list: its name, what it says of itself, where it came from and who is ticked for it, and what asks to be looked at. */
function SkillRow(props: {
  item: SkillView;
  /** What the projects are given, for the marks. */
  given: Given | undefined;
  agents: AgentView[];
  onPress: () => void;
}) {
  const c = colors();
  const item = () => props.item;
  const marks = () => marksOf(item(), props.given);
  const names = () =>
    item()
      .agents.map(
        (id) => props.agents.find((agent) => agent.id === id)?.name ?? id,
      )
      .join(", ");
  return (
    <View
      role="button"
      accessibilityLabel={item().name}
      onPress={props.onPress}
      hoverStyle={{ backgroundColor: c().selected }}
      focusVisibleStyle={focusRing(c(), "inset")}
      style={{
        ...row,
        alignItems: "center",
        gap: space[12],
        paddingLeft: space[16],
        paddingRight: space[12],
        paddingVertical: space[12],
        cursor: "pointer",
      }}
    >
      <View style={{ flex: 1, minWidth: 0, gap: space[2] }}>
        <Label mono weight={weight.medium} lines={1}>
          {item().name}
        </Label>
        <If
          when={item().description}
          else={
            <Label variant="small" tone="muted" lines={1}>
              {uiText("libraryNoDescription")}
            </Label>
          }
        >
          <Label variant="small" tone="mutedInk" lines={2}>
            {item().description}
          </Label>
        </If>
        <Label variant="small" tone="muted" lines={1}>
          {[
            sourceShort(item().source),
            names() || uiText("libraryNoAgents"),
          ].join(" · ")}
        </Label>
        <SkillMarks marks={marks()} top />
      </View>
      <Icon name="right" size={icon.sm} tone="muted" />
    </View>
  );
}
