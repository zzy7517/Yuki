import type { MessageView } from "@yuki/client-contracts";
import { uiText } from "../../i18n";

export function draftTitle(message: MessageView): string {
  const title = message.data.title;
  if (typeof title === "string" && title.trim()) {
    return title;
  }
  return message.text.trim() ? message.text : uiText("draftNoTitle");
}
