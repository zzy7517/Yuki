import {
  Breadcrumb,
  BreadcrumbList,
  BreadcrumbItem,
  BreadcrumbSeparator,
} from "../../../ui/breadcrumb";
import {
  type JSX,
  keymap,
  cleanup,
  effect,
  signal,
  untracked,
  View,
} from "nsh";
import type {
  PlaceEntry,
  PlaceListing,
  PlaceRef,
  PlaceResolved,
  PlacesResults,
} from "@yuki/client-contracts";
import type { IconName } from "../../../ui/icons";

import {
  SearchField,
  Button,
  colors,
  focusRing,
  grow,
  Icon,
  Label,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
  control,
  icon,
  opacity,
  space,
} from "../../../ui";

import { ListSkeleton } from "../../../components/loading-skeleton";

import { uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { sshUp, useSshHosts } from "../../../services/ssh-hosts";
import { failureText, placeFailure } from "../place-errors";

/** The list's height: it scrolls within, so the dialog around it does not move from folder to folder (orca's). */
const browserListHeight = 240;
/** How long a typed path waits for the rest of it (orca's 300ms). */
const pathDebounce = 300;
/** How long a click on a folder waits for a second one, which chooses it instead of entering it. */
const doubleClickWait = 220;
/** How long the bottom line says a file is no project. */
const fileNoteTime = 2000;

/** Whether what was typed names a path rather than filters the folder shown. */
const isPath = (query: string): boolean => /^(\/|~|\.)/u.test(query);

/**
 * A path's directory, as the machine writes it (`/home/dev` of `/home/dev/x`; `/` of `/x`).
 */
const dirname = (path: string): string => {
  const at = path.lastIndexOf("/");
  return at <= 0 ? "/" : path.slice(0, at);
};
/** The last of a path, as a name to filter by. */
const shortName = (path: string): string =>
  path.replace(/\/+$/u, "").split("/").at(-1) ?? path;

/** Two paths joined as one, for the machine to normalize (`..`, a doubled separator). */
const joined = (base: string, more: string): string =>
  `${base.replace(/\/+$/u, "")}/${more.replace(/^\/+/u, "")}`;

/**
 * What the box asks for: a folder to list and the names to keep.
 *
 * - nothing typed: the folder shown;
 * - a filter (anything not starting `/`, `~`, `.`): the folder shown, keeping the names that match;
 * - a path (`/home/dev/al`, `~/work`): the machine resolves it; a folder is listed whole, a name
 *   half typed lists its directory and keeps the names that start like it (the listing's own
 *   `kept`). A path ending in a separator is listed whole. `.` and `..` are taken from the
 *   folder shown.
 */
function askOf(
  typed: string,
  current: string,
): { target: string; filter: string; byPath: boolean } {
  const text = typed.trim();
  if (text === "") {
    return { target: current, filter: "", byPath: false };
  }
  if (!isPath(text)) {
    return { target: current, filter: text.toLowerCase(), byPath: false };
  }
  if (
    text === "." ||
    text === ".." ||
    text.startsWith("./") ||
    text.startsWith("../")
  ) {
    return { target: joined(current, text), filter: "", byPath: true };
  }
  if (text.endsWith("/")) {
    return { target: text, filter: "", byPath: true };
  }
  return { target: text, filter: "", byPath: true };
}

/** A typed path that is no folder yet: said under the box, while its directory is listed. */
const whyNot = (resolved: PlaceResolved): string | undefined => {
  if (!resolved.exists) {
    return uiText("apNotFound", { path: resolved.path });
  }
  return !resolved.directory
    ? uiText("apNotDirectory", { path: resolved.path })
    : undefined;
};

/**
 * The browser that walks to a folder on a machine, this computer or an SSH host (after orca's
 * `RemoteFileBrowser`, used for both here): one level at a time, with breadcrumbs, a box that
 * filters the folder shown or takes a path (`/`, `~`, `.`, `..`), the files beside the folders
 * (to be seen, not chosen), and a button that chooses the folder shown. A folder is entered by
 * a click or chosen by a double click; the keyboard walks it too.
 */
export function FolderBrowser(props: {
  /** The machine whose folders these are; absent is this computer. */
  machineId: string | undefined;
  /** Where to start; the machine's home when absent. */
  start?: string | undefined;
  onPick: (folder: PlaceRef) => void;
  onCancel: () => void;
  /** What the button that chooses the folder shown is called. */
  confirmLabel?: string;
  /**
   * What the line above the buttons says about the folder shown, which the button would choose.
   * By default that it opens as a project; another chooser says what it does with a folder
   * (the skill library copies it in).
   */
  chosenNote?: (folder: PlaceListing) => string;
  /** What the line says for a moment when a file is pressed; by default that a file is no project. */
  fileNote?: string;
  /** A phone's rows and buttons are taller, for a finger. */
  phone?: boolean;
  /** Drawn above the listing: what the chooser needs beside the folder (a new project's Leader). */
  /** False while the folder may be looked at but not chosen (the project's Leader is not picked). */
}): JSX.Element {
  const touch = (): 32 | 44 =>
    props.phone === true ? control.touch : control.lg;
  /** The footer's buttons' size: a finger's on a phone. */
  const finger = (): 28 | 44 =>
    props.phone === true ? control.touch : control.md;
  const host = useHost();
  const sshHosts = useSshHosts();
  const c = colors();
  const type = textFaces();
  follow(() => "places");
  const listing = signal<PlaceListing | undefined>();
  const loading = signal(false);
  /** Why the folder asked for could not be listed, said under the box. */
  const failure = signal<string | undefined>();
  const query = signal("");
  /** The entry highlighted from the keyboard; none while the pointer is what moves. */
  const active = signal<number | undefined>();
  /** What the bottom line says for a moment instead of what will be chosen: that a file is no project. */
  const note = signal<string | undefined>();
  /** The machine's home, known once it listed it. */
  const home = signal<string | undefined>();
  /** The names the listing shown was asked to keep, when a typed path named some: set as each listing comes. */
  const keptNames = signal("");
  const ask = signal(askOf("", props.start ?? ""));
  let sequence = 0;
  let alive = true;
  cleanup(() => {
    alive = false;
  });

  /** Asks for a folder, listed as the box asks (`askOf`). */
  function show(typedValue: string): void {
    const current = untracked(listing)?.path ?? props.start ?? "";
    ask.set(askOf(typedValue, current));
  }
  function enter(folder: { path: string }): void {
    query.set("");
    failure.set(undefined);
    note.set(undefined);
    active.set(undefined);
    ask.set({ target: folder.path, filter: "", byPath: false });
  }
  function up(): void {
    const parent = untracked(listing)?.parent;
    if (parent) {
      enter(parent);
    }
  }
  function goHome(): void {
    query.set("");
    failure.set(undefined);
    ask.set({ target: "", filter: "", byPath: false });
  }
  function choose(folder: PlaceRef): void {
    props.onPick(folder);
  }
  function typed(text: string): void {
    query.set(text);
    note.set(undefined);
    show(text);
  }
  /** A folder pressed: entered after a moment, unless a second press turns that into choosing it. */
  let pending: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    clearTimeout(pending);
  });
  function pressFolder(entry: PlaceRef, clicks: number): void {
    if (clicks > 1) {
      clearTimeout(pending);
      pending = undefined;
      choose(entry);
      return;
    }
    clearTimeout(pending);
    pending = setTimeout(() => {
      enter(entry);
    }, doubleClickWait);
  }
  let noteTimer: ReturnType<typeof setTimeout> | undefined;
  cleanup(() => {
    clearTimeout(noteTimer);
  });
  function pressFile(): void {
    note.set(props.fileNote ?? uiText("apBrowserFile"));
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => {
      note.set(undefined);
    }, fileNoteTime);
  }

  // Where home is, asked of the machine once, so Home is a button from the first moment.
  effect(() => {
    const machineId = props.machineId;
    if (!host.can("places.capabilities")) {
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    void host
      .call<PlacesResults["capabilities"]>("places", "capabilities", {
        machineId,
      })
      .then(
        (value) => {
          if (current && value.home) {
            home.set(value.home);
          }
        },
        () => {},
      );
  });

  // The folder asked for is listed; a typed path waits for the typing to rest, and the machine
  // resolves it first (so `~`, `..` and a name half typed are its to read, not this one's).
  effect(() => {
    const { target, filter, byPath } = ask();
    if (!host.can("places.list")) {
      return;
    }
    let current = true;
    cleanup(() => {
      current = false;
    });
    const mine = ++sequence;
    const machineId = props.machineId;
    const list = async (path: string | undefined): Promise<PlaceListing> => {
      const result = await host.call<PlacesResults["list"]>("places", "list", {
        machineId,
        ...(path !== undefined && path !== "" ? { path } : {}),
        files: true,
      });
      return result;
    };
    const run = (): void => {
      loading.set(true);
      const request = byPath
        ? host
            .call<PlacesResults["resolve"]>("places", "resolve", {
              machineId,
              path: target,
            })
            .then((resolved: PlaceResolved) =>
              resolved.exists && resolved.directory
                ? list(resolved.path).then((value) => ({
                    value,
                    kept: "",
                    why: undefined,
                  }))
                : list(dirname(resolved.path)).then((value) => ({
                    value,
                    kept: shortName(resolved.path),
                    why: whyNot(resolved),
                  })),
            )
        : list(target || undefined).then((value) => ({
            value,
            kept: filter,
            why: undefined,
          }));
      request
        .then(
          ({ value, kept: names, why }) => {
            if (!current || !alive || mine !== sequence) {
              return;
            }
            failure.set(why);
            // Home is where the first crumb `~` leads, or the folder listed when none was asked for.
            const tilde = value.crumbs.find((crumb) => crumb.name === "~");
            if (tilde) {
              home.set(tilde.path);
            } else if (!target) {
              home.set(value.path);
            }
            keptNames.set(names);
            listing.set(value);
            active.set(undefined);
          },
          (problem: unknown) => {
            if (!current || !alive || mine !== sequence) {
              return;
            }
            const place = placeFailure(problem);
            failure.set(
              place.code === "not_found"
                ? uiText("apNotFound", { path: target })
                : place.code === "not_directory"
                  ? uiText("apNotDirectory", { path: target })
                  : failureText(place),
            );
          },
        )
        .finally(() => {
          if (current) {
            loading.set(false);
          }
        });
    };
    if (!byPath) {
      run();
      return;
    }
    const timer = setTimeout(run, pathDebounce);
    cleanup(() => {
      clearTimeout(timer);
    });
  });
  // The host's connection coming back lists the folder again, if its going had left the
  // listing failed: a kept connection finds its way back on its own, and so does the browser.
  let wasUp = true;
  effect(() => {
    const one = sshHosts().find((entry) => entry.machineId === props.machineId);
    const isUp = one === undefined || sshUp(one);
    const before = wasUp;
    wasUp = isUp;
    if (isUp && !before && untracked(failure) !== undefined) {
      show(untracked(query));
    }
  });
  const filter = (): string => (ask().byPath ? keptNames() : ask().filter);

  const entries = (): PlaceEntry[] => {
    const words = filter();
    const all = listing()?.entries ?? [];
    return words
      ? all.filter((entry) => entry.name.toLowerCase().includes(words))
      : all;
  };

  // The keyboard walks the list while the browser is shown, wherever the focus is in the dialog.
  // Backspace is not among them: while the box is being typed in, it has to delete a character
  // of the path or the filter. Binding it here (`always`) took the key before the box saw it,
  // so nothing typed could be removed. An empty box still goes up a folder, and only then,
  // when the box is not being edited (the field does that itself while it is focused and empty).
  keymap.bind(
    {
      down: () => {
        const count = entries().length;
        if (count) {
          active.set(Math.min((active() ?? -1) + 1, count - 1));
        }
      },
      up: () => {
        const now = active();
        if (now !== undefined) {
          active.set(Math.max(now - 1, 0));
        }
      },
      enter: () => {
        // The one walked to by the keys; else a filter that leaves one folder means it; else the first.
        const all = entries();
        const firstFolder = all.find((entry) => entry.kind !== "file");
        const index = active();
        const entry =
          index !== undefined && index < all.length
            ? all.at(index)
            : (firstFolder ?? all.at(0));
        if (entry === undefined) {
          return;
        }
        if (entry.kind === "file") {
          pressFile();
        } else {
          enter(entry);
        }
      },
      escape: () => {
        // The box first, the browser after it.
        if (query() !== "") {
          typed("");
        } else {
          props.onCancel();
        }
      },
    },
    { when: "always" },
  );
  keymap.bind(
    {
      backspace: () => {
        if (query() === "") {
          up();
        }
      },
    },
    { when: "notEditing" },
  );

  const shown = (): PlaceListing | undefined => listing();
  const current = (): string => shown()?.path ?? "";
  const canChoose = (): boolean => shown() !== undefined;
  /** What the button would choose: said by the chooser, else as a project that opens. */
  const chosen = (folder: PlaceListing): string =>
    props.chosenNote?.(folder) ??
    uiText(
      props.machineId !== undefined && props.machineId !== ""
        ? "apOpensHost"
        : "apOpensHere",
      {
        path: folder.display,
        // The host's own name: "this host" would read as the computer in hand.
        name:
          sshHosts().find((entry) => entry.machineId === props.machineId)
            ?.name ?? "",
      },
    );
  const fieldStyle = {
    height: touch(),
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
    backgroundColor: c().canvas,
  };
  return (
    <>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingTop: space[12],
          gap: space[8],
        }}
      >
        {/* Where this is: up, home, and the way down, each step pressable. */}
        <View style={{ ...row, gap: space[4], alignItems: "center" }}>
          <FolderIconButton
            icon="back"
            label={uiText("apBrowserUp")}
            size={touch()}
            disabled={!shown()?.parent}
            onPress={up}
          />
          <FolderIconButton
            icon="house"
            label={uiText("apBrowserHome")}
            size={touch()}
            disabled={(home() ?? "") === "" || current() === home()}
            onPress={goHome}
          />
          <SmoothScroll horizontal style={grow} scrollbar={false}>
            <Breadcrumb accessibilityLabel={uiText("apBrowserTitle")}>
              <BreadcrumbList style={{ flexWrap: "nowrap", gap: space[2] }}>
                <Each of={shown()?.crumbs ?? []} key={(crumb) => crumb.path}>
                  {(crumb, index) => (
                    <BreadcrumbItem style={{ gap: space[2] }}>
                      <If when={index() > 0}>
                        <BreadcrumbSeparator>
                          <Label variant="small" tone="faint">
                            ›
                          </Label>
                        </BreadcrumbSeparator>
                      </If>
                      <View
                        accessibilityState={{
                          current:
                            crumb().path === current() ? "page" : undefined,
                        }}
                        role="button"
                        accessibilityLabel={crumb().name}
                        onPress={() => {
                          enter(crumb());
                        }}
                        hoverStyle={{ backgroundColor: c().selected }}
                        focusVisibleStyle={focusRing(c())}
                        style={{
                          paddingHorizontal: space[4],
                          paddingVertical: space[2],
                          cursor: "pointer",
                        }}
                      >
                        <Label
                          variant="small"
                          tone={crumb().path === current() ? "ink" : "muted"}
                          lines={1}
                        >
                          {crumb().name}
                        </Label>
                      </View>
                    </BreadcrumbItem>
                  )}
                </Each>
              </BreadcrumbList>
            </Breadcrumb>
          </SmoothScroll>
        </View>
        <SearchField
          label={uiText("apBrowserTitle")}
          placeholder={uiText("apBrowserFilter")}
          clearLabel={uiText("apBrowserClear")}
          value={query()}
          autoFocus
          onChange={typed}
          onKeyDown={(event) => {
            // Focused and empty: Backspace goes up, as it does when the box is not being
            // edited. With text, the field deletes; this does not take the key.
            const key = event.key.toLowerCase();
            if (key !== "backspace" || query() !== "") {
              return;
            }
            up();
          }}
          onSubmit={() => shown() && choose(shown()!)}
          inputStyle={{
            ...fieldStyle,
            backgroundColor: c().canvas,
          }}
        />
        <If when={failure()}>
          {(why) => (
            <Label variant="small" tone="red">
              {why()}
            </Label>
          )}
        </If>
      </View>
      <View
        style={{
          marginHorizontal: space[16],
          borderWidth: 1,
          borderColor: c().border,
          backgroundColor: c().canvas,
        }}
      >
        <SmoothScroll style={{ height: browserListHeight }} scrollbar={false}>
          <If when={loading() && !shown()}>
            <ListSkeleton label={uiText("apBrowserTitle")} />
          </If>
          <If when={shown() && entries().length === 0 && !loading()}>
            <Label variant="small" tone="muted" style={{ padding: space[12] }}>
              {filter()
                ? uiText("apBrowserNoMatch", { query: filter() })
                : uiText("apBrowserEmpty")}
            </Label>
          </If>
          <Each of={entries()} key={(entry) => entry.path}>
            {(entry, index) => {
              const file = (): boolean => entry().kind === "file";
              const highlighted = (): boolean => active() === index();
              return (
                <View
                  role={file() ? undefined : "button"}
                  accessibilityLabel={entry().name}
                  onPress={
                    file()
                      ? pressFile
                      : (event): void => {
                          pressFolder(entry(), event.clickCount);
                        }
                  }
                  hoverStyle={
                    file() ? undefined : { backgroundColor: c().selected }
                  }
                  style={{
                    ...row,
                    alignItems: "center",
                    height: touch(),
                    paddingHorizontal: space[12],
                    gap: space[8],
                    backgroundColor: highlighted() ? c().selected : undefined,
                    cursor: file() ? "default" : "pointer",
                    opacity: file() ? opacity.disabled : 1,
                  }}
                >
                  <Icon
                    name={file() ? "file" : "folder"}
                    size={icon.md}
                    tone="muted"
                  />
                  <Label variant="small" lines={1} style={grow}>
                    {entry().name}
                  </Label>
                  <If when={entry().git}>
                    <Label variant="caption" tone="muted">
                      {uiText("projectKindGit")}
                    </Label>
                  </If>
                  <If when={!file()}>
                    <Icon name="right" size={icon.sm} tone="faint" />
                  </If>
                </View>
              );
            }}
          </Each>
        </SmoothScroll>
      </View>
      {/* What the button chooses, and for a moment that a file is no folder. */}
      <Label
        variant="small"
        tone={(note() ?? "") !== "" ? "red" : "muted"}
        lines={1}
        style={{ paddingHorizontal: space[16], paddingTop: space[8] }}
      >
        {note() ?? (shown() ? chosen(shown()!) : "")}
      </Label>
      <View
        style={{
          ...row,
          justifyContent: "flex-end",
          alignItems: "center",
          gap: space[8],
          paddingHorizontal: space[16],
          paddingTop: space[12],
        }}
      >
        <Button
          label={uiText("cancel")}
          exit
          tone="ghost"
          size={finger()}
          onPress={props.onCancel}
        />
        <Button
          label={props.confirmLabel ?? uiText("apSelectFolder")}
          tone="primary"
          size={finger()}
          disabled={!canChoose()}
          onPress={() => shown() && choose(shown()!)}
        />
      </View>
    </>
  );
}

/** A small square button with an icon alone, named for what it does. */
export function FolderIconButton(props: {
  icon: IconName;
  label: string;
  /** The square's side; a control's height. */
  size?: number;
  disabled?: boolean;
  onPress: () => void;
}): JSX.Element {
  const c = colors();
  return (
    <View
      role="button"
      accessibilityLabel={props.label}
      accessibilityState={{ disabled: props.disabled }}
      onPress={props.disabled === true ? undefined : props.onPress}
      hoverStyle={
        props.disabled === true ? undefined : { backgroundColor: c().selected }
      }
      focusVisibleStyle={focusRing(c())}
      style={{
        width: props.size ?? control.lg,
        height: props.size ?? control.lg,
        alignItems: "center",
        justifyContent: "center",
        cursor: props.disabled === true ? "default" : "pointer",
        opacity: props.disabled === true ? opacity.disabled : 1,
      }}
    >
      <Icon name={props.icon} size={icon.md} />
    </View>
  );
}
