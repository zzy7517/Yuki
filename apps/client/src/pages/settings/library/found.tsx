import { effect, signal, untracked, View, type JSX } from "nsh";

import { uiText } from "../../../i18n";
import {
  ActionItem,
  ActionMenu,
  CheckControl,
  FloatingBar,
  Label,
  control,
  space,
  weight,
} from "../../../ui";
import { type ChipAgent, TargetFace } from "./agent-chips";

/** The agent filter's popup: a name, and how many rows are the agent's. */
const filterWidth = 208;
/** The agent filter's trigger, so a long name does not push the search away. */
const filterMaxWidth = 176;

/**
 * Multi-select state for batch cross-runtime sharing in the unified MCP / Skills list.
 */
export function createBatchSelection<T extends { id: string }>(
  all: () => readonly T[],
  shown: () => readonly T[],
) {
  const picking = signal(false);
  const picked = signal(new Set<string>());
  const busy = signal(false);

  const toggle = (id: string): void => {
    picked.update((now) => {
      const next = new Set(now);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const allShownPicked = (): boolean => {
    const list = shown();
    return list.length > 0 && list.every((one) => picked().has(one.id));
  };

  const pickAll = (on: boolean): void => {
    const next = new Set(picked());
    for (const one of shown()) {
      if (on) {
        next.add(one.id);
      } else {
        next.delete(one.id);
      }
    }
    picked.set(next);
  };

  const endPicking = (): void => {
    picking.set(false);
    picked.set(new Set());
  };

  const selectedItems = (): T[] => all().filter((one) => picked().has(one.id));

  effect(() => {
    const ids = new Set(all().map((one) => one.id));
    const now = picked();
    const left = [...now].filter((id) => ids.has(id));
    if (left.length !== now.size) {
      untracked(() => {
        picked.set(new Set(left));
      });
    }
    if (picking() && shown().length === 0) {
      untracked(endPicking);
    }
  });

  return {
    picking,
    picked,
    busy,
    toggle,
    pickAll,
    endPicking,
    allShownPicked,
    selectedItems,
  };
}

/**
 * Inline batch action bar for sharing or unsharing multiple selected items with a chosen runtime.
 */
export function BatchShareBar(props: {
  picked: number;
  allShownPicked: boolean;
  agents: readonly ChipAgent[];
  blocked?: ((id: string) => string | undefined) | undefined;
  busy?: boolean;
  disabled?: boolean;
  onAll: (on: boolean) => void;
  onShare: (target: ChipAgent, on: boolean) => void;
}): JSX.Element {
  const all = uiText("libraryPickAll");
  const usable = (): ChipAgent[] =>
    props.agents.filter((one) => props.blocked?.(one.id) === undefined);
  return (
    <FloatingBar
      inline
      count={props.picked}
      label={uiText("libraryPicked", { count: props.picked })}
      leading={
        <>
          <CheckControl
            label={all}
            checked={props.allShownPicked}
            size={control.md}
            onChange={props.onAll}
          />
          <Label
            variant="small"
            weight={props.allShownPicked ? weight.strong : weight.regular}
          >
            {all}
          </Label>
        </>
      }
    >
      <View style={{ flexDirection: "row", gap: space[4], flexWrap: "wrap" }}>
        <ActionMenu
          label={uiText("libraryBatchShareTo")}
          value={uiText("libraryBatchShareTo")}
          disabled={
            (props.disabled ?? false) ||
            (props.busy ?? false) ||
            props.picked === 0 ||
            usable().length === 0
          }
          popupWidth={filterWidth}
          triggerStyle={{
            height: control.sm,
            paddingHorizontal: space[8],
            gap: space[4],
          }}
        >
          <Each of={usable()} key={(one) => one.id}>
            {(one) => (
              <ActionItem
                label={one().name}
                onSelect={() => {
                  props.onShare(one(), true);
                }}
              />
            )}
          </Each>
        </ActionMenu>
        <ActionMenu
          label={uiText("libraryBatchUnshareFrom")}
          value={uiText("libraryBatchUnshareFrom")}
          disabled={
            (props.disabled ?? false) ||
            (props.busy ?? false) ||
            props.picked === 0 ||
            usable().length === 0
          }
          popupWidth={filterWidth}
          triggerStyle={{
            height: control.sm,
            paddingHorizontal: space[8],
            gap: space[4],
          }}
        >
          <Each of={usable()} key={(one) => one.id}>
            {(one) => (
              <ActionItem
                label={one().name}
                onSelect={() => {
                  props.onShare(one(), false);
                }}
              />
            )}
          </Each>
        </ActionMenu>
      </View>
    </FloatingBar>
  );
}

/**
 * Which runtime's or agent's rows a library page shows: every target's, or one target's.
 * Each choice says how many rows are active for that target.
 */
export function AgentFilter(props: {
  agents: readonly ChipAgent[];
  /** How many rows the page has for a target, or for every target (`undefined`). */
  count: (id: string | undefined) => number;
  value: () => string | undefined;
  onChange: (id: string | undefined) => void;
}): JSX.Element {
  const chosen = (): ChipAgent | undefined =>
    props.agents.find((one) => one.id === props.value());
  const every = uiText(
    props.agents.some((one) => one.id.startsWith("runtime:"))
      ? "libraryAgentFilterRuntime"
      : "libraryAgentFilter",
  );
  return (
    <ActionMenu
      label={uiText(
        props.agents.some((one) => one.id.startsWith("runtime:"))
          ? "libraryAgentFilterMenuRuntime"
          : "libraryAgentFilterMenu",
      )}
      value={chosen() === undefined ? every : chosen()!.name}
      leading={
        chosen() === undefined ? undefined : <TargetFace id={chosen()!.id} />
      }
      valueTone="ink"
      truncateValue
      popupWidth={filterWidth}
      triggerStyle={{
        height: control.md,
        maxWidth: filterMaxWidth,
        paddingHorizontal: space[8],
        gap: space[4],
      }}
    >
      <ActionItem
        label={every}
        detail={String(props.count(undefined))}
        checked={chosen() === undefined}
        onSelect={() => {
          props.onChange(undefined);
        }}
      />
      <Each of={props.agents} key={(one) => one.id}>
        {(one) => (
          <ActionItem
            label={one().name}
            detail={String(props.count(one().id))}
            checked={chosen()?.id === one().id}
            onSelect={() => {
              props.onChange(one().id);
            }}
          />
        )}
      </Each>
    </ActionMenu>
  );
}
