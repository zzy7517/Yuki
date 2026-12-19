import type {
  CloneView,
  PlaceFailure,
  PlaceRef,
  PlacesResults,
  RecentPlace,
} from "@eta/client-contracts";
import type { JSX } from "nsh";
import type { Layout } from "../../../components";
import { cleanup, computed, effect, signal, untracked, View } from "nsh";
import {
  Button,
  colors,
  Field,
  grow,
  Label,
  row,
  SmoothScroll,
  textFaces,
  textStyle,
} from "../../../components";
import { createFieldValidation, FormField } from "../../../ui/input";
import { DownloadProgressBar } from "../../../components/download-progress";
import { shownWhile } from "../../../components/pending";
import { control, opacity, space } from "../../../components/tokens";
import { uiText } from "../../../i18n";
import { follow, useHost } from "../../../services/host";
import { failureText, placeFailure } from "../place-errors";
import { FolderBrowser, IconIconButton } from "./folder-browser";

/** The repository's own name in a URL: the last of the path, without `.git`. */
const nameOfUrl = (url: string): string =>
  url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .at(-1) ?? "";

/** Two paths joined as one, for the machine to normalize. */
const joined = (parent: string, name: string): string =>
  `${parent.trim().replace(/\/+$/, "")}/${name.trim().replace(/^\/+/, "")}`;

/** What a failure of a clone says, after orca: the places' words, and for the three a person can act on what to do. */
function cloneFailureText(failure: PlaceFailure): string {
  const detail = failure.detail ?? "";
  if (failure.code === "exists") {
    return uiText("apCloneExists", { path: detail });
  }
  if (failure.code === "auth") {
    if (/host key verification failed/i.test(detail)) {
      return uiText("apCloneHostKey");
    }
    if (/permission denied \(publickey/i.test(detail)) {
      return `${uiText("apCloneKeyPassphrase")}${detail ? `\n${detail}` : ""}`;
    }
  }
  const words = failureText(failure);
  // What git said, under the words for it, as orca shows the last of stderr.
  return detail && failure.code !== "other" ? `${words}\n${detail}` : words;
}

/**
 * Clone from a URL (after orca's `AddRepoCloneStep`): the Git URL, the folder it goes into
 * (typed or browsed to with the folder browser), and a folder name only when the one the
 * repository would have is taken. The clone is the machine's; its progress is drawn under the
 * button, so the button does not move. Back or closing while it runs stops it.
 */
export function CloneStep(props: {
  layout: Layout;
  machineId: string | undefined;
  hostName: string | undefined;
  hasBack: boolean;
  onBack: () => void;
  /** What has to happen before the dialog leaves this step or closes: stopping a running clone. */
  registerLeave: (done: () => void) => void;
  /** Hears whether a clone is running, so the dialog knows what may close it. */
  onRunning?: (running: boolean) => void;
  /** Hears whether the folder browser stands in for the form, which is taller. */
  onPicking?: (picking: boolean) => void;
  onCloned: (folder: PlaceRef) => void;
  /** Drawn above the form: what the project is made with (its Leader). */
  leading?: JSX.Element;
  /** False while the form may be filled but not started (the project's Leader is not picked). */
  ready?: boolean;
}): JSX.Element {
  const host = useHost();
  const c = colors();
  const type = textFaces();
  const phone = (): boolean => props.layout === "phone";
  follow(() => "places");
  const url = signal("");
  const urlField = createFieldValidation(() =>
    url().trim() ? undefined : uiText("apGitUrlRequired"),
  );
  const parent = signal("");
  /** Shown once the name the repository would have is taken in the folder. */
  const name = signal("");
  const nameNeeded = signal(false);
  const nameWhy = signal<string | undefined>(undefined);
  const busy = signal(false);
  /** The machine is asked whether the folder is taken, before anything is cloned: from the press, the button is not to be pressed again (DESIGN §12), and nothing dims but it. */
  const asking = signal(false);
  /** The step was left while the machine was being asked: nothing is cloned then. */
  let gone = false;
  cleanup(() => {
    gone = true;
  });
  const clone = signal<CloneView | undefined>(undefined);
  const failure = signal<string | undefined>(undefined);
  /** The folder browser stands in for the form while a parent is chosen. */
  const picking = signal(false);

  // The clone is followed in the host's list of clones; it ends in a folder to add, or in a failure.
  const current = computed<CloneView | undefined>(() => {
    const mine = clone();
    if (!mine) {
      return undefined;
    }
    return (
      host
        .list<CloneView>("places", "clones")
        .find((one) => one.id === mine.id) ?? mine
    );
  });
  effect(() => {
    const now = current();
    if (!now || now.status === "running") {
      return;
    }
    clone.set(undefined);
    busy.set(false);
    if (now.status === "done") {
      props.onCloned(now.target);
      return;
    }
    if (now.status === "cancelled") {
      props.onBack();
      return;
    }
    failure.set(cloneFailureText(now.failure ?? { code: "other" }));
  });
  /** Stops the clone running, if one is. */
  async function stop(): Promise<void> {
    const mine = untracked(clone);
    if (!mine || !host.can("places.cancelClone")) {
      return;
    }
    clone.set(undefined);
    busy.set(false);
    await host
      .call("places", "cancelClone", { cloneId: mine.id })
      .catch(() => {});
  }
  effect(() => {
    props.registerLeave(() => void stop());
    cleanup(() => props.registerLeave(() => {}));
  });

  // Where a clone goes by default: where the machine keeps them; a host that does not say,
  // beside the directory used last on it. Asked once, and only filling what is still empty.
  effect(() => {
    const machineId = props.machineId;
    if (!host.can("places.capabilities")) {
      const recent = host
        .list<RecentPlace>("places", "recent")
        .find((one) => one.machineId === machineId || machineId === undefined);
      if (recent?.parent && untracked(parent) === "") {
        parent.set(recent.parent.path);
      }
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
          if (current && untracked(parent) === "") {
            parent.set(value.cloneParent.path);
          }
        },
        () => {},
      );
  });

  const valid = (): boolean =>
    urlField.valid() &&
    parent().trim() !== "" &&
    (!nameNeeded() || name().trim() !== "") &&
    props.ready !== false;

  /** A name not taken in the folder, after the repository's own (which is): `name-2`, `name-3`… */
  async function freeName(base: string): Promise<string> {
    for (let at = 2; at < 50; at += 1) {
      const candidate = `${base}-${at}`;
      const resolved = await host
        .call<PlacesResults["resolve"]>("places", "resolve", {
          machineId: props.machineId,
          path: joined(parent(), candidate),
        })
        .catch(() => undefined);
      if (resolved && !resolved.exists) {
        return candidate;
      }
    }
    return `${base}-new`;
  }
  async function start(): Promise<void> {
    if (busy() || asking()) {
      return;
    }
    urlField.reveal();
    if (!valid()) {
      return;
    }
    failure.set(undefined);
    const own = nameOfUrl(url());
    const folder = nameNeeded() ? name().trim() : own;
    if (folder !== "" && host.can("places.resolve")) {
      // Asked of the machine first, so a folder already there is a field to fill, not a failure.
      asking.set(true);
      try {
        const taken = await host
          .call<PlacesResults["resolve"]>("places", "resolve", {
            machineId: props.machineId,
            path: joined(parent(), folder),
          })
          .then(
            (value) => value.exists,
            () => false,
          );
        if (gone) {
          return;
        }
        if (taken) {
          nameNeeded.set(true);
          nameWhy.set(uiText("apFolderNameTaken", { name: own }));
          name.set(await freeName(own));
          return;
        }
      } finally {
        asking.set(false);
      }
    }
    if (gone) {
      return;
    }
    busy.set(true);
    try {
      const result = await host.call<PlacesResults["clone"]>(
        "places",
        "clone",
        {
          machineId: props.machineId,
          url: url().trim(),
          parent: parent().trim(),
          ...(nameNeeded() ? { name: name().trim() } : {}),
        },
      );
      clone.set(result.clone);
    } catch (problem) {
      busy.set(false);
      const place = placeFailure(problem);
      if (place.code === "exists") {
        nameNeeded.set(true);
        name.set(await freeName(own));
        nameWhy.set(uiText("apFolderNameTaken", { name: own }));
      }
      failure.set(cloneFailureText(place));
    }
  }
  /** Back: a running clone is stopped first, then the way back is taken. */
  async function back(): Promise<void> {
    if (untracked(busy)) {
      await stop();
    }
    props.onBack();
  }

  const field = {
    height: phone() ? control.touch : control.lg,
    paddingHorizontal: space[12],
    ...textStyle(type("small")),
    borderColor: c().strong,
  };
  const box = (
    label: string,
    control: JSX.Element,
    hint?: string,
  ): JSX.Element => (
    <FormField label={label} hint={hint}>
      {control}
    </FormField>
  );
  effect(() => {
    props.onRunning?.(busy());
  });
  effect(() => {
    props.onPicking?.(picking());
  });
  const progress = () => current()?.progress;
  // Said to be cloning only once it has lasted a moment (DESIGN §12): the button is disabled
  // from the press, and a clone that is done at once never says "Cloning…".
  const shown = shownWhile(() => busy());
  const browser = (): JSX.Element => (
    <FolderBrowser
      machineId={props.machineId}
      phone={phone()}
      start={parent() || undefined}
      confirmLabel={uiText("apChooseFolder")}
      onPick={(folder) => {
        parent.set(folder.path);
        picking.set(false);
      }}
      onCancel={() => picking.set(false)}
    />
  );
  const form = (): JSX.Element => (
    <>
      <SmoothScroll style={grow} scrollbar={false}>
        <View
          style={{
            paddingHorizontal: space[16],
            paddingTop: space[12],
            paddingBottom: space[12],
            gap: space[16],
          }}
        >
          {props.leading}
          <Label variant="small" tone="muted">
            {props.hostName
              ? uiText("apCloneHintHost", { name: props.hostName })
              : uiText("apCloneHint")}
          </Label>
          <FormField label={uiText("apGitUrl")} error={urlField.error()}>
            <Field
              label={uiText("apGitUrl")}
              placeholder="https://github.com/user/repo.git"
              value={url()}
              autoFocus
              invalid={!!urlField.error()}
              onBlur={urlField.reveal}
              onChange={(text) => {
                url.set(text);
                if (!nameNeeded()) {
                  failure.set(undefined);
                }
              }}
              onSubmit={() => void start()}
              style={field}
            />
          </FormField>
          {box(
            uiText("apParentFolder"),
            <View style={{ ...row, gap: space[8], alignItems: "center" }}>
              <Field
                label={uiText("apParentFolder")}
                placeholder={
                  props.hostName
                    ? uiText("apParentPlaceholderHost")
                    : uiText("apParentPlaceholder")
                }
                value={parent()}
                onChange={parent.set}
                onSubmit={() => void start()}
                style={{ ...field, flex: 1, minWidth: 0 }}
              />
              <View
                style={{
                  height: phone() ? control.touch : control.lg,
                  width: phone() ? control.touch : control.lg,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <IconIconButton
                  icon="folder"
                  label={uiText("apChooseFolder")}
                  onPress={() => picking.set(true)}
                />
              </View>
            </View>,
          )}
          <If when={nameNeeded()}>
            {box(
              uiText("apFolderName"),
              <Field
                label={uiText("apFolderName")}
                value={name()}
                onChange={name.set}
                onSubmit={() => void start()}
                style={field}
              />,
              nameWhy(),
            )}
          </If>
          <If when={failure()}>
            {(why) => (
              <View role="alert" accessibilityLiveRegion="assertive">
                <Label variant="small" tone="red">
                  {why()}
                </Label>
              </View>
            )}
          </If>
        </View>
      </SmoothScroll>
      <View
        style={{
          paddingHorizontal: space[16],
          paddingBottom: space[16],
          gap: space[8],
        }}
      >
        <View style={{ ...row, gap: space[8], alignItems: "center" }}>
          <If when={props.hasBack}>
            <Button
              label={uiText("back")}
              tone="ghost"
              size={phone() ? control.touch : control.sm}
              onPress={() => void back()}
            />
          </If>
          <Button
            label={uiText(shown() ? "apCloning" : "apCloneButton")}
            tone="primary"
            size={phone() ? control.touch : control.md}
            expanded
            busy={busy()}
            disabled={!valid() || asking()}
            onPress={() => void start()}
          />
        </View>
        <If when={shown() ? (progress() ?? undefined) : undefined}>
          {(now) => (
            <View style={{ opacity: opacity.muted }}>
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Label variant="caption" tone="muted" lines={1} style={grow}>
                  {now().phase}
                </Label>
                <If when={now().percent ?? undefined}>
                  {(percent) => (
                    <Label variant="caption" tone="muted">
                      {`${percent()}%`}
                    </Label>
                  )}
                </If>
              </View>
              <DownloadProgressBar
                value={now().percent ?? undefined}
                monochrome
              />
            </View>
          )}
        </If>
      </View>
    </>
  );
  return (
    <If when={picking()} else={form()}>
      {browser()}
    </If>
  );
}
