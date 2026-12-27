import { mount, signal, Text, View } from "nsh";
import { palette } from "../../src/components/theme";
import {
  Banner,
  Button,
  CodeBlock,
  ConfirmDialog,
  FloatingBar,
  KpiCard,
  Progress,
  ThinkingShimmer,
  Palette,
  control,
  space,
} from "../../src/ui";

function ToneV13PrimitivesFixture() {
  const count = signal(2);
  const bannerActed = signal(false);
  const barActed = signal(false);
  const confirmOpen = signal(false);
  const light = () => palette("light");
  return (
    <Palette.Provider value={light}>
      <View
        style={{
          padding: space[16],
          paddingBottom: space[64],
          gap: space[12],
          minHeight: 600,
        }}
      >
        <Banner
          testID="tone-banner"
          tone="warning"
          text="Connection offline"
          action={
            <Button
              label="Reconnect"
              size={control.sm}
              onPress={() => {
                bannerActed.set(true);
              }}
            />
          }
        />
        <Banner testID="tone-danger-banner" tone="danger" text="Write failed" />
        <View style={{ gap: space[4] }}>
          <Progress value={64} label="Upload progress" />
          <Progress label="Checking status" />
        </View>
        <KpiCard
          label="Tokens"
          value="1,482"
          sub="7 days"
          delta="+12%"
          deltaDirection="up"
        />
        <CodeBlock
          title="Example"
          language="ts"
          showLineNumbers
          code={"const a = 1;\nconst b = 2;"}
          copyLabel="Copy code"
        />
        <ThinkingShimmer text="Analyzing workspace" />
        <Button
          label="Open confirm"
          onPress={() => {
            confirmOpen.set(true);
          }}
        />
        <If when={confirmOpen()}>
          <ConfirmDialog
            title="Remove item?"
            confirmLabel="Remove"
            tone="danger"
            phone={false}
            onConfirm={() => {
              confirmOpen.set(false);
            }}
            onClose={() => {
              confirmOpen.set(false);
            }}
          />
        </If>
        <If when={count() > 0}>
          <FloatingBar
            count={count()}
            label={`${count()} selected`}
            clearLabel="Clear selection"
            onClear={() => {
              count.set(0);
            }}
          >
            <Button
              label="Archive selected"
              tone="ghost"
              size={control.sm}
              onPress={() => {
                barActed.set(true);
              }}
            />
          </FloatingBar>
        </If>
        <Text>{`banner:${bannerActed()} bar:${barActed()}`}</Text>
      </View>
    </Palette.Provider>
  );
}

mount(() => <ToneV13PrimitivesFixture />);
