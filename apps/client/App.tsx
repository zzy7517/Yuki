import { type JSX, mount } from "nsh";
import { AppServices } from "./src/app/app-services";
import { AppFrame } from "./src/app/app-frame";
import { createApplicationHost } from "./src/app/application-host";
import { createAppConnection } from "./src/app/connection";
import { createAppearancePreferences } from "./src/app/appearance-preferences";
import { AppContent } from "./src/app/app-content";
import { NotificationHost } from "./src/components/notifications";
import { DialogOverlay } from "./src/ui/dialog";
import { installRandomUUID } from "./src/services/random-uuid";

function App(): JSX.Element {
  const host = createApplicationHost();
  const appearance = createAppearancePreferences();
  const connection = createAppConnection(host);
  return (
    <AppServices host={host}>
      <AppFrame appearance={appearance}>
        {(win) => (
          <AppContent
            appearance={appearance}
            connection={connection}
            win={win}
          />
        )}
      </AppFrame>
    </AppServices>
  );
}

// Before anything the app does: what a page opened over plain http at another address lacks.
installRandomUUID();
mount(() => (
  <DialogOverlay.Provider value={NotificationHost}>
    <App />
  </DialogOverlay.Provider>
));
