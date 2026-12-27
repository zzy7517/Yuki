import { type JSX } from "nsh";
import { Host, type createHost } from "../services/host";
import { createPictureMode, PictureModes } from "../services/picture-mode";
import {
  createNotificationPreferences,
  NotificationPreferences,
} from "../services/notification-preferences";
import {
  createAttachmentFiles,
  AttachmentFiles,
} from "../services/attachment-files";
import {
  createBrowserHostBridge,
  BrowserHostBridge,
} from "../services/browser-host-bridge";
import { createLanguagePreference, LanguageSettings } from "../i18n";
import { createElementPicker, ElementPicking } from "../ui/element-picker";

export function AppServices(props: {
  host: ReturnType<typeof createHost>;
  children: JSX.Element;
}): JSX.Element {
  const host = props.host;
  const pictureMode = createPictureMode();
  const notifications = createNotificationPreferences();
  const attachmentFiles = createAttachmentFiles(host);
  const browserHostBridge = createBrowserHostBridge(host);
  const language = createLanguagePreference();
  const elementPicker = createElementPicker();
  return (
    <LanguageSettings.Provider value={language}>
      <ElementPicking.Provider value={elementPicker}>
        <Host.Provider value={host}>
          <PictureModes.Provider value={pictureMode}>
            <NotificationPreferences.Provider value={notifications}>
              <BrowserHostBridge.Provider value={browserHostBridge}>
                <AttachmentFiles.Provider value={attachmentFiles}>
                  {props.children}
                </AttachmentFiles.Provider>
              </BrowserHostBridge.Provider>
            </NotificationPreferences.Provider>
          </PictureModes.Provider>
        </Host.Provider>
      </ElementPicking.Provider>
    </LanguageSettings.Provider>
  );
}
