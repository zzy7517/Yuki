import { type JSX } from "nsh";
import { type Layout } from "../ui";
import { ElementPickerOverlay } from "../ui/element-picker";
import { NotificationHost } from "../components/notifications";
import { AttachmentFiles as useAttachmentFiles } from "../services/attachment-files";
import { UpgradeOverlay } from "./upgrade-overlay";

export function AppOverlays(props: { layout: Layout }): JSX.Element {
  const files = useAttachmentFiles();
  return (
    <>
      <UpgradeOverlay layout={props.layout} />
      <NotificationHost />
      <ElementPickerOverlay />
      {files?.writer()}
    </>
  );
}
