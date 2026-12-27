import {
  type Layout,
  Button,
  Label,
  Modal,
  Palette,
  Screen,
} from "../../src/ui";
import type { MessageView } from "@yuki/client-contracts";
import { palette } from "../../src/components";
import {
  type ViewedPicture,
  Lightbox,
} from "../../src/components/picture-viewer";
import { colorScheme, mount, signal, View, windowSize } from "nsh";

import { Message } from "../../src/pages/chat/message";
import { createHost, Host } from "../../src/services/host";
import { bindEscapeStack } from "../../src/ui/behaviors/dismissable";

export const HIRES_ID = "6a0d3f0e-1000-4000-8000-000000000001";
export const WIDE_ID = "6a0d3f0e-1000-4000-8000-000000000002";
export const TALL_ID = "6a0d3f0e-1000-4000-8000-000000000003";

const tinyDataUrl =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

const sizedPictures: ViewedPicture[] = [
  {
    key: "sized-hires",
    caption: "sized-hires.png · 2400×1600",
    size: { width: 2400, height: 1600 },
    src: () => tinyDataUrl,
    failed: () => false,
  },
  {
    key: "sized-wide",
    caption: "sized-wide.png · 3200×400",
    size: { width: 3200, height: 400 },
    src: () => tinyDataUrl,
    failed: () => false,
  },
  {
    key: "sized-tall",
    caption: "sized-tall.png · 400×3200",
    size: { width: 400, height: 3200 },
    src: () => tinyDataUrl,
    failed: () => false,
  },
  {
    key: "sized-zero",
    caption: "sized-zero.png · 0×0",
    size: { width: 0, height: 0 },
    src: () => tinyDataUrl,
    failed: () => false,
  },
];

/**
 * Mirrors Workspace's Escape stack (`bindEscapeStack()`) with a sent chat message
 * carrying high-resolution, ultra-wide, and ultra-tall PNG attachments, plus an
 * optional underlying modal to verify stacked Escape behavior.
 */
function Fixture() {
  const host = createHost();
  host.address.set({ origin: "http://example.invalid", token: "secret" });
  host.state.update((state) => ({ ...state, status: "open" }));
  bindEscapeStack();

  const layout = (): Layout =>
    windowSize().width < 600
      ? "phone"
      : windowSize().width < 1200
        ? "tablet"
        : "desktop";
  const c = () => palette(colorScheme());
  const modalOpen = signal(false);
  const sizedIndex = signal<number>();

  const item: MessageView = {
    id: "m-large",
    conversationId: "group",
    seq: 1,
    kind: "message",
    author: "user",
    agentId: null,
    text: "Check these screenshots",
    thinking: "",
    status: "done",
    revision: 1,
    mentions: [],
    rootMessageId: null,
    replyToId: null,
    data: {
      attachments: [
        {
          id: HIRES_ID,
          name: "hires.png",
          contentType: "image/png",
          size: 4096,
        },
        {
          id: WIDE_ID,
          name: "ultrawide.png",
          contentType: "image/png",
          size: 2048,
        },
        {
          id: TALL_ID,
          name: "ultratall.png",
          contentType: "image/png",
          size: 2048,
        },
      ],
    },
    createdAt: Date.UTC(2026, 11, 24, 9, 0),
    updatedAt: Date.UTC(2026, 11, 24, 9, 0),
  };

  return (
    <Host.Provider value={host}>
      <Palette.Provider value={c}>
        <Screen.Provider value={layout}>
          <View style={{ flex: 1, padding: 16, gap: 12 }}>
            <Button
              label="Open modal"
              onPress={() => {
                modalOpen.set(true);
              }}
            />
            <Button
              label="Open sized gallery"
              onPress={() => {
                sizedIndex.set(0);
              }}
            />
            <Button
              label="Open invalid index"
              onPress={() => {
                sizedIndex.set(-1);
              }}
            />
            <Message
              item={item}
              additions={[]}
              canInsert={false}
              onInsert={() => {}}
              phone={layout() === "phone"}
              members={[]}
              onWidgetDraft={() => {}}
              onTask={() => {}}
              onReadDraft={() => {}}
              registerAction={() => () => {}}
            />
            <If when={modalOpen()}>
              <Modal
                title="Underlying modal"
                phone={layout() === "phone"}
                onClose={() => {
                  modalOpen.set(false);
                }}
              >
                <View style={{ padding: 16, gap: 12 }}>
                  <Label variant="body">Underlying modal body</Label>
                  <Message
                    item={item}
                    additions={[]}
                    canInsert={false}
                    onInsert={() => {}}
                    phone={layout() === "phone"}
                    members={[]}
                    onWidgetDraft={() => {}}
                    onTask={() => {}}
                    onReadDraft={() => {}}
                    registerAction={() => () => {}}
                  />
                </View>
              </Modal>
            </If>
            <Lightbox
              pictures={() => sizedPictures}
              index={sizedIndex}
              onIndex={sizedIndex.set}
            />
          </View>
        </Screen.Provider>
      </Palette.Provider>
    </Host.Provider>
  );
}

mount(Fixture);
