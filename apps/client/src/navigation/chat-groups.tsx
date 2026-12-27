import { type JSX } from "nsh";
import { type GroupSectionName } from "./group-sections";
import { uiText } from "../i18n";
import {
  Disclosure,
  type Layout,
  Caption,
  colors,
  grow,
  Label,
  space,
} from "../ui";
import { GroupRow } from "./chat-list-rows";
import { restoreGroup } from "./group-actions";
import { sectionFolded, setSectionFolded } from "./group-fold";
import type { ChatListState } from "./chat-list-state";
import type { ChatRows } from "./chat-rows";
import { ChatWorkTree } from "./chat-work-tree";

/** A phone's section heading over the list ("Groups"), and a section's own heading there. */
const sectionHeight = 36;
/** A section's heading in the sidebar and the tablet's list. */
const headingHeight = space[32];
const sectionLabels: Record<GroupSectionName, Parameters<typeof uiText>[0]> = {
  working: "groupSectionWorking",
  archived: "groupSectionArchived",
};

/**
 * A section's heading: the arrow before its name (pointing down while it is open, right while
 * it is folded), its name, and how many groups stand under it. The whole row folds the section.
 */
function SectionHeading(props: {
  section: GroupSectionName;
  count: number;
  layout: Layout;
}): JSX.Element {
  const c = colors();
  const label = uiText(sectionLabels[props.section]);
  return (
    <Disclosure.Root
      open={() => !sectionFolded(props.section)}
      onOpenChange={(open) => {
        setSectionFolded(props.section, !open);
      }}
    >
      <Disclosure.Trigger
        label={`${label} ${props.count}`}
        style={{
          height: props.layout === "phone" ? sectionHeight : headingHeight,
          marginTop: props.layout === "phone" ? 0 : space[4],
          paddingHorizontal: space[16],
          flexShrink: 0,
          borderBottomWidth: props.layout === "phone" ? 1 : 0,
          borderColor: c().border,
        }}
      >
        <Caption text={label} style={grow} />
        <Label variant="caption" tone="muted">
          {props.count}
        </Label>
      </Disclosure.Trigger>
    </Disclosure.Root>
  );
}
export function ChatGroups(input: {
  state: ChatListState;
  rows: ChatRows;
}): JSX.Element {
  const { props, catalog, tasks, sections } = input.state;
  const { phone, direct, host, historical } = catalog;
  const { work } = tasks;
  const { working, shownWorking, rest, archivedCount, archived } = sections;
  const { rowOf } = input.rows;
  return (
    <>
      <If
        when={phone() && !direct()}
        else={<ChatWorkTree state={input.state} rows={input.rows} />}
      >
        <If when={working().length}>
          <SectionHeading
            section="working"
            count={working().length}
            layout={props.layout}
          />
          <Each of={shownWorking()} key={(group) => group.id}>
            {(group) => rowOf(group, false, true)}
          </Each>
        </If>
        <Each of={rest()} key={(group) => group.id}>
          {(group) => rowOf(group, true)}
        </Each>
      </If>
      <If when={!work.byTask() && archivedCount()}>
        <SectionHeading
          section="archived"
          count={archivedCount()}
          layout={props.layout}
        />
        <If when={!sectionFolded("archived")}>
          <Each of={archived()} key={(group) => group.id}>
            {(group) => (
              <GroupRow
                group={group()}
                history={historical(group())}
                layout={props.layout}
                branch
                selected={false}
                onPress={() => {}}
                restore={{
                  label: uiText("restoreGroup"),
                  onPress: () => {
                    restoreGroup(host, group());
                  },
                }}
              />
            )}
          </Each>
        </If>
      </If>
    </>
  );
}
