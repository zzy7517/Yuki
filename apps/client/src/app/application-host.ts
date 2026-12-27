import { cleanup, effect, platform, UrlScheme } from "nsh";
import { createHost } from "../services/host";
import { checkForUpdates } from "../pages/settings/updates/update";
import {
  resumeComposerOutbox,
  composerReadyToRestart,
} from "../pages/chat/composer-draft";
import { hasArtifactDrafts } from "../services/artifacts";
import { hasWorkspaceDrafts } from "../pages/chat/workspace-state";
import { shouldPersistHostAddress } from "../services/host-storage-key";
import { rememberHost } from "../services/remembered-host";

/** How long after the host said hello the app looks for an update once: past its own start. */
const updateLookMs = 60_000;

function secureContext(page: object): boolean | undefined {
  return "isSecureContext" in page && typeof page.isSecureContext === "boolean"
    ? page.isSecureContext
    : undefined;
}

export function createApplicationHost(): ReturnType<typeof createHost> {
  const host = createHost();
  resumeComposerOutbox(host);
  host.mac.setGuard(
    async () =>
      (await composerReadyToRestart()) &&
      !hasWorkspaceDrafts(host) &&
      !hasArtifactDrafts(host),
  );
  // One look for an update, a minute after the host said hello, each run of the app: when there
  // is one, the way to Settings carries a mark. Nothing is installed on its own.
  let looked = false;
  effect(() => {
    if (looked || !host.can("upgrade.check")) {
      return;
    }
    looked = true;
    const timer = setTimeout(() => void checkForUpdates(host), updateLookMs);
    cleanup((): void => {
      clearTimeout(timer);
    });
  });
  effect(() => {
    const current = host.address();
    if (
      current &&
      shouldPersistHostAddress(current, {
        os: platform.os,
        hasConnected: host.hasConnected(),
        pageUrl: UrlScheme.url(),
        secureContext: secureContext(globalThis),
      })
    ) {
      void rememberHost(current);
    }
  });
  return host;
}
