import { holdHostWhile } from "../host-switch";
import type { McpServerView } from "@yuki/client-contracts";
import { effect, openUrl, signal, untracked, View, type JSX } from "nsh";

import { useLibraryEffects } from "../library/controller";
import { uiText } from "../../../i18n";
import { problemDetail } from "../../../services/problem-text";
import { useHost } from "../../../services/host";
import {
  Button,
  ConfirmDialog,
  Field,
  Label,
  Fonts,
  monoFontFamily,
  row,
  Screen,
  space,
} from "../../../ui";

/** How long the host's own wait for the browser is given to show on the row before the box
 * gives up on it (the host's wait itself is minutes). */
const GRACE_MS = 4000;

/**
 * The sign-in of a server that asks for one: a button that opens the provider's page, a wait
 * that ends by itself when the browser comes back to this host, and the address pasted by hand
 * where it does not (docs/DESIGN.md §17).
 */
export function SignInBox(props: { id: string }): JSX.Element {
  const host = useHost();
  const { notify, current, online } = useLibraryEffects();
  const layout = Screen();
  const fonts = Fonts();
  const server = (): McpServerView | undefined =>
    host.list<McpServerView>("mcp").find((one) => one.id === props.id);
  const waiting = signal(server()?.signIn?.state === "waiting");
  const pasting = signal(false);
  const callback = signal("");
  const busy = signal(false);
  const confirming = signal(false);
  holdHostWhile(() => callback().trim() !== "");
  let since = Date.now();

  // The browser came back, or the host stopped waiting.
  effect(() => {
    const one = server();
    if (!waiting()) {
      return;
    }
    if (one === undefined || one.auth === "signed_in") {
      untracked(() => {
        reset();
      });
      return;
    }
    if (one.signIn === null && Date.now() - since > GRACE_MS) {
      untracked(() => {
        reset();
      });
    }
  });

  function reset(): void {
    waiting.set(false);
    pasting.set(false);
    callback.set("");
  }

  async function signIn(): Promise<void> {
    const id = server()?.id;
    if (id === undefined || busy()) {
      return;
    }
    busy.set(true);
    try {
      const started = await host.call("mcp", "login", { id });
      if (!current()) {
        return;
      }
      since = Date.now();
      waiting.set(true);
      openUrl(started.authorizationUrl);
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      busy.set(false);
    }
  }

  async function finish(): Promise<void> {
    const id = server()?.id;
    const text = callback().trim();
    if (id === undefined || !online() || text === "" || busy()) {
      return;
    }
    busy.set(true);
    try {
      await host.call("mcp", "completeLogin", { id, callback: text });
      reset();
    } catch (error) {
      notify({ title: problemDetail(error) });
    } finally {
      busy.set(false);
    }
  }

  async function signOut(): Promise<void> {
    const id = server()?.id;
    if (id === undefined) {
      return;
    }
    confirming.set(false);
    try {
      await host.call("mcp", "logout", { id });
    } catch (error) {
      notify({ title: problemDetail(error) });
    }
  }

  const phone = (): boolean => layout() === "phone";
  const signedIn = (): boolean => server()?.auth === "signed_in";
  const refused = (): boolean => server()?.signIn?.state === "failed";
  return (
    <View style={{ gap: space[8] }}>
      <If
        when={signedIn()}
        else={
          <>
            <Label variant="small" tone={refused() ? "red" : "muted"} lines={3}>
              {refused()
                ? (server()?.signIn as { detail: string }).detail
                : uiText(
                    host.can("agents.library")
                      ? "mcpSignInHintRuntime"
                      : "mcpSignInHint",
                  )}
            </Label>
            <If when={waiting()}>
              <>
                <Label variant="small" tone="muted">
                  {uiText(online() ? "mcpWaitingHint" : "reviewOffline")}
                </Label>
                <If when={pasting()}>
                  <Field
                    label={uiText("callbackUrl")}
                    value={callback()}
                    placeholder="http://127.0.0.1:…/callback?code=…"
                    style={{ fontFamily: monoFontFamily(fonts()) }}
                    onChange={(value) => {
                      callback.set(value);
                    }}
                    onSubmit={() => void finish()}
                  />
                </If>
                <View style={{ ...row, gap: space[8], flexWrap: "wrap" }}>
                  <Button
                    label={uiText(
                      pasting() ? "finishSignIn" : "mcpPasteInstead",
                    )}
                    busy={busy()}
                    disabled={!online()}
                    onPress={() => {
                      if (pasting()) {
                        void finish();
                      } else {
                        pasting.set(true);
                      }
                    }}
                  />
                  <Button
                    label={uiText("cancel")}
                    disabled={busy()}
                    onPress={reset}
                  />
                </View>
              </>
            </If>
            <If when={!waiting()}>
              <View style={{ ...row, gap: space[8] }}>
                <Button
                  label={uiText("mcpSignIn")}
                  tone="primary"
                  busy={busy()}
                  onPress={() => void signIn()}
                />
              </View>
            </If>
          </>
        }
      >
        <View style={{ ...row, gap: space[8] }}>
          <Label variant="small" tone="muted" style={{ flex: 1 }}>
            {uiText("mcpSignedIn")}
          </Label>
          <Button
            label={uiText("signOut")}
            onPress={() => {
              confirming.set(true);
            }}
          />
        </View>
      </If>
      <If when={confirming()}>
        <ConfirmDialog
          title={uiText("mcpConfirmSignOut", { server: server()?.name ?? "" })}
          description={uiText(
            host.can("agents.library")
              ? "mcpSignOutHintRuntime"
              : "mcpSignOutHint",
          )}
          confirmLabel={uiText("signOut")}
          tone="danger"
          phone={phone()}
          onConfirm={() => void signOut()}
          onClose={() => {
            confirming.set(false);
          }}
        />
      </If>
    </View>
  );
}
