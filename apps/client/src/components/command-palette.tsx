import {
  Modal,
  dialogWidth,
  SearchField,
  colors,
  focusRing,
  row,
  CommandEmpty,
  Caption,
  CommandRow,
  Icon,
  control,
  icon,
  radius,
  space,
} from "../ui";
import type { IconName } from "../ui/icons";
import {
  type ViewRef,
  computed,
  effect,
  keymap,
  signal,
  View,
  type JSX,
} from "nsh";

import { uiText } from "../i18n";
import { formatUnread } from "../services/unread";

import { bindListKeys, createRovingFocus } from "../ui/behaviors/roving-focus";

/** Something the palette runs: a page to go to, a thing to open, a setting to change. */
export interface PaletteCommand {
  id: string;
  label: string;
  icon?: IconName;
  /** Shortcut keystroke displayed in platform notation (e.g. `shortcuts.zen`). */
  shortcut?: string;
  run: () => void;
}

/** How many of each kind the palette lists at most. */
const perKind = 8;

type Kind = "group" | "task" | "command";
interface Entry {
  key: string;
  kind: Kind;
  label: string;
  /** The part after the label, muted: a task's number. */
  detail?: string;
  icon?: IconName;
  run: () => void;
}

/**
 * The command palette (DESIGN §12): one field to type in, and under it what matches: with
 * nothing typed, the commands; with a query, the groups and tasks whose name, project, or number
 * contains it, then the commands. Up and Down move the chosen row while the field keeps the focus,
 * so the typing goes on; Return runs the chosen row and closes the palette; Escape closes it. A
 * sheet on a phone, a centred dialog elsewhere.
 */
export function CommandPalette(props: {
  open: boolean;
  phone: boolean;
  onClose: () => void;
  groups: () => {
    id: string;
    name: string;
    projects?: string[];
    detail?: string | undefined;
    unread?: number;
  }[];
  tasks: () => {
    id: string;
    number: number;
    title: string;
    projects?: string[];
  }[];
  commands: () => PaletteCommand[];
  onGroup: (id: string) => void;
  onTask: (id: string) => void;
}): JSX.Element {
  const c = colors();
  const query = signal("");
  const chosen = signal(0);
  const composing = signal(false);
  // Every opening starts empty, at the first row.
  effect(() => {
    if (props.open) {
      composing.set(false);
      query.set("");
      chosen.set(0);
    }
  });
  const wanted = (): string => query().trim().toLowerCase();
  const matches = (text: string): boolean =>
    !wanted() || text.toLowerCase().includes(wanted());
  const entries = computed((): Entry[] => {
    const out: Entry[] = [];
    if (wanted()) {
      for (const group of props
        .groups()
        .filter(
          (one) =>
            matches(one.name) ||
            (one.projects?.some(matches) ?? false) ||
            (one.detail !== undefined && one.detail !== ""
              ? matches(one.detail)
              : false),
        )
        .slice(0, perKind)) {
        out.push({
          key: `g:${group.id}`,
          kind: "group",
          label: group.name,
          detail:
            [group.detail, formatUnread(group.unread ?? 0)]
              .filter(Boolean)
              .join(" · ") || undefined,
          run: () => {
            props.onGroup(group.id);
          },
        });
      }
      const taskMatches = createTaskMatcher(wanted());
      for (const task of props
        .tasks()
        .filter((candidate) => taskMatches(candidate))
        .slice(0, perKind)) {
        out.push({
          key: `t:${task.id}`,
          kind: "task",
          label: task.title,
          detail: `#${task.number}`,
          run: () => {
            props.onTask(task.id);
          },
        });
      }
    }
    for (const command of props
      .commands()
      .filter((one) => matches(one.label))) {
      out.push({
        key: `c:${command.id}`,
        kind: "command",
        label: command.label,
        detail:
          command.shortcut !== undefined && command.shortcut !== ""
            ? keymap.label(command.shortcut)
            : undefined,
        icon: command.icon,
        run: command.run,
      });
    }
    return out;
  });
  // The list changes under the chosen row: keep it on a row.
  effect(() => {
    const count = entries().length;
    if (chosen() >= count) {
      chosen.set(Math.max(count - 1, 0));
    }
  });
  const run = (entry: Entry | undefined): void => {
    if (!entry) {
      return;
    }
    props.onClose();
    entry.run();
  };
  // The rows keep no focus of their own: the field does, so the typing goes on, and the row the
  // keys land on is pointed at with aria-activedescendant.
  const rows = new Map<string, ViewRef>();
  const roving = createRovingFocus({
    orientation: "vertical",
    loop: false,
    moveFocus: false,
    activeId: () => entries()[chosen()]?.key,
    items: () => entries().map((one) => ({ id: one.key })),
    onFocusChange: (id) => {
      const at = entries().findIndex((one) => one.key === id);
      if (at !== -1) {
        chosen.set(at);
      }
    },
  });
  const attachRow = (key: string, node: ViewRef | null): void => {
    roving.register(key, node);
    if (node) {
      rows.set(key, node);
    } else {
      rows.delete(key);
    }
  };
  const activeRow = (): ViewRef | null =>
    rows.get(entries()[chosen()]?.key ?? "") ?? null;
  // The field keeps the focus, so typing goes on, and the row the keys land on is pointed at with
  // aria-activedescendant, so the arrows move the list as app shortcuts while the palette is open.
  bindListKeys(roving, { active: () => props.open && !composing() });
  return (
    <If when={props.open}>
      <Modal
        title={uiText("paletteTitle")}
        width={dialogWidth.lg}
        phone={props.phone}
        sheet={props.phone}
        hideHeader
        onClose={props.onClose}
      >
        <View
          testID="command-palette"
          style={{ gap: space[8], padding: space[12] }}
        >
          <SearchField
            label={uiText("paletteSearch")}
            value={query()}
            placeholder={uiText("palettePlaceholder")}
            autoFocus
            clearLabel={uiText("clearSearch")}
            accessibilityActiveDescendant={activeRow()}
            onCompositionChange={(event) => {
              composing.set(event.composing);
            }}
            onBlur={() => {
              composing.set(false);
            }}
            onChange={(value) => {
              query.set(value);
              chosen.set(0);
            }}
            onSubmit={() => {
              run(entries()[chosen()]);
            }}
          />
          <View testID="palette-rows" role="listbox" style={{ gap: space[2] }}>
            <If when={entries().length === 0}>
              <CommandEmpty
                label={uiText("paletteNothing")}
                style={{
                  textAlign: "left",
                  paddingVertical: space[12],
                  paddingHorizontal: space[4],
                }}
              />
            </If>
            <Each of={entries()} key={(entry) => entry.key}>
              {(entry, index) => (
                <>
                  <If
                    when={
                      index() === 0 ||
                      entries()[index() - 1]!.kind !== entry().kind
                    }
                  >
                    <Caption
                      text={uiText(kindName(entry().kind))}
                      style={{
                        paddingTop: space[8],
                        paddingHorizontal: space[4],
                      }}
                    />
                  </If>
                  <View
                    ref={(node) => {
                      attachRow(entry().key, node);
                    }}
                    testID={`palette-row:${index()}`}
                    role="option"
                    accessibilityState={{ selected: index() === chosen() }}
                    onPress={() => {
                      run(entry());
                    }}
                    hoverStyle={{ backgroundColor: c().selected }}
                    focusVisibleStyle={focusRing(c(), "inset")}
                    style={{
                      ...row,
                      minHeight: props.phone ? control.touch : control.lg,
                      paddingHorizontal: space[12],
                      gap: space[8],
                      borderRadius: radius.md,
                      backgroundColor:
                        index() === chosen() ? c().selected : undefined,
                      cursor: "pointer",
                    }}
                  >
                    <If when={entry().icon}>
                      {(name) => (
                        <Icon name={name()} size={icon.md} tone="muted" />
                      )}
                    </If>
                    <CommandRow
                      entry={{
                        id: entry().key,
                        label: entry().label,
                        keywords: [],
                        checked: false,
                        disabled: false,
                      }}
                      note={entry().detail}
                      style={{
                        flex: 1,
                        minWidth: 0,
                        minHeight: 0,
                        paddingHorizontal: 0,
                      }}
                    />
                  </View>
                </>
              )}
            </Each>
          </View>
        </View>
      </Modal>
    </If>
  );
}

/** A standalone #number matches only that task's own number, including when combined with project and title words. */
function createTaskMatcher(query: string) {
  const words = query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
  const exact = words
    .filter((word) => /^#\d+$/u.test(word))
    .map((word) => Number(word.slice(1)));
  const terms = words.filter((word) => !/^#\d+$/u.test(word));
  return (task: {
    number: number;
    title: string;
    projects?: string[];
  }): boolean => {
    if (exact.some((number) => number !== task.number)) {
      return false;
    }
    if (terms.length === 0) {
      return true;
    }
    const text = [task.title, ...(task.projects ?? []), `#${task.number}`]
      .join(" ")
      .toLowerCase();
    return terms.every((word) => text.includes(word));
  };
}

function kindName(
  kind: Kind,
): "paletteGroups" | "paletteTasks" | "paletteCommands" {
  switch (kind) {
    case "group":
      return "paletteGroups";
    case "task":
      return "paletteTasks";
    default:
      return "paletteCommands";
  }
}
