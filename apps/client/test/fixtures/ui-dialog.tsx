import { mount, signal, Text, View } from "nsh";
import { Button, dialogWidth, Modal } from "../../src/ui";

function App() {
  const open = signal(false);
  const stayedOpen = signal(false);
  const blockedOnce = signal(true);
  const clicks = signal(0);
  return (
    <View>
      <Button
        label="Open modal"
        onPress={() => {
          open.set(true);
        }}
      />
      <Button
        label="Open guarded modal"
        onPress={() => {
          blockedOnce.set(true);
          clicks.set(0);
          stayedOpen.set(true);
        }}
      />
      <If when={open()}>
        <Modal
          title="Settings dialog"
          width={dialogWidth.sm}
          onClose={() => {
            open.set(false);
          }}
        >
          <Text>Dialog body</Text>
        </Modal>
      </If>
      <If when={stayedOpen()}>
        <Modal
          title="Guarded dialog"
          width={dialogWidth.sm}
          onClose={() => {
            if (blockedOnce()) {
              blockedOnce.set(false);
              return;
            }
            stayedOpen.set(false);
          }}
        >
          <Text>{`Clicks: ${clicks()}`}</Text>
          <Button
            label="Count click"
            onPress={() => {
              clicks.set(clicks() + 1);
            }}
          />
        </Modal>
      </If>
    </View>
  );
}

mount(() => <App />);
