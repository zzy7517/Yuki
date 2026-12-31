import { type JSX, cleanup, effect, signal, untracked, View } from "nsh";

import { uiText } from "../../../i18n";
import {
  Button,
  Card,
  Label,
  SearchField,
  row,
  control,
  space,
  weight,
} from "../../../ui";
import { SectionHeader } from "../section";

/**
 * Discover: what is left to add, from wherever lists it (the MCP Registry, skills.sh), as a
 * search and the cards it finds. With nothing searched, the few the host names itself.
 * `docs/DESIGN.md` §17.
 */

/** One thing Discover lists: a server of the Registry or a skill of skills.sh. */
export interface DiscoverItem {
  id: string;
  title: string;
  /** Who published it: a repository's owner; null where that is not said. */
  by: string | null;
  description: string;
  /** The name of the one in the library that is this same thing; null where there is none. */
  have: string | null;
}

/** How many cards are shown before the rest wait behind "Show more". */
const SHOWN = 6;

/** The narrowest list that still puts two cards next to each other. */
const TWO = 480;

/** How long after the last keystroke a search is made. */
const WAIT_MS = 350;

export function Discover<I extends DiscoverItem>(props: {
  title: string;
  searchLabel: string;
  /** What is listed when nothing is searched. */
  featured: () => readonly I[];
  /** What a search lists; an empty list where it could not. */
  find: (query: string) => Promise<readonly I[]>;
  /** Said when a search lists nothing. */
  nothing: string;
  /** A line under a card's description that is the kind's own. */
  meta?: (item: I) => JSX.Element;
  /** The card's button: Add, or a word that says it is in. */
  action: (item: I) => JSX.Element;
}): JSX.Element {
  const query = signal("");
  const answer = signal<readonly I[]>([]);
  const busy = signal(false);
  const failed = signal(false);
  const again = signal(0);
  const shown = signal(SHOWN);
  const searching = (): boolean => query().trim() !== "";
  const items = (): readonly I[] => (searching() ? answer() : props.featured());
  const left = (): number => items().length - shown();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let asked = 0;
  effect(() => {
    const text = query().trim();
    again();
    clearTimeout(timer);
    untracked(() => {
      shown.set(SHOWN);
      failed.set(false);
    });
    if (text === "") {
      untracked(() => {
        busy.set(false);
      });
      return;
    }
    const mine = ++asked;
    untracked(() => {
      busy.set(true);
    });
    timer = setTimeout(() => {
      void props.find(text).then(
        (found) => {
          if (mine !== asked) {
            return;
          }
          answer.set(found);
          busy.set(false);
        },
        () => {
          if (mine !== asked) {
            return;
          }
          answer.set([]);
          busy.set(false);
          failed.set(true);
        },
      );
    }, WAIT_MS);
  });
  cleanup(() => {
    clearTimeout(timer);
  });

  // Two cards to a row where two fit, each half of the room less the gap between them. The
  // room is what is inside the list's own sides (the width a layout tells of includes a view's
  // padding): a card as wide as the whole of it would run past the screen's edge.
  const room = signal(0);
  const inner = (): number => room() - space[16] * 2;
  const width = (): number | undefined => {
    const all = inner();
    return room() === 0
      ? undefined
      : all < TWO
        ? all
        : Math.floor((all - space[8]) / 2);
  };

  return (
    <View style={{ gap: space[8], paddingTop: space[8] }}>
      <SectionHeader title={props.title} />
      <View style={{ paddingHorizontal: space[16] }}>
        <SearchField
          testID="discover-search"
          label={props.searchLabel}
          placeholder={props.searchLabel}
          value={query()}
          onChange={(value) => {
            query.set(value);
          }}
        />
      </View>
      <If when={failed()}>
        <View
          style={{
            ...row,
            paddingHorizontal: space[16],
            gap: space[8],
            flexWrap: "wrap",
          }}
        >
          <Label variant="small" tone="muted">
            {uiText("discoverFailed")}
          </Label>
          <Button
            label={uiText("retry")}
            size={control.sm}
            onPress={() => {
              again.set(again() + 1);
            }}
          />
        </View>
      </If>
      <If
        when={items().length === 0}
        else={
          <View
            onLayout={(event) => {
              room.set(event.bounds.size.width);
            }}
            style={{
              ...row,
              flexWrap: "wrap",
              alignItems: "stretch",
              gap: space[8],
              paddingHorizontal: space[16],
            }}
          >
            <Each of={items().slice(0, shown())} key={(item) => item.id}>
              {(item) => (
                <Card
                  testID={`discover-card-${items().findIndex((one) => one.id === item().id)}`}
                  padding={space[12]}
                  style={{
                    width: width(),
                    flexShrink: 0,
                    gap: space[4],
                  }}
                >
                  <View style={{ ...row, gap: space[8] }}>
                    <Label weight={weight.strong} lines={1} style={{ flex: 1 }}>
                      {item().title}
                    </Label>
                    {props.action(item())}
                  </View>
                  <If when={item().description !== ""}>
                    <Label variant="small" tone="mutedInk" lines={3}>
                      {item().description}
                    </Label>
                  </If>
                  <View style={{ ...row, gap: space[8] }}>
                    <Label
                      variant="small"
                      tone="muted"
                      lines={1}
                      style={{ flex: 1 }}
                    >
                      {item().by ?? ""}
                    </Label>
                    {props.meta?.(item())}
                  </View>
                </Card>
              )}
            </Each>
          </View>
        }
      >
        <View style={{ paddingHorizontal: space[16] }}>
          <Label variant="small" tone="muted">
            {searching() && busy()
              ? uiText("discoverSearching")
              : props.nothing}
          </Label>
        </View>
      </If>
      <If when={left() > 0}>
        <View style={{ paddingHorizontal: space[16] }}>
          <Button
            label={uiText("discoverMore", { count: left() })}
            size={control.sm}
            onPress={() => {
              shown.set(items().length);
            }}
          />
        </View>
      </If>
    </View>
  );
}
