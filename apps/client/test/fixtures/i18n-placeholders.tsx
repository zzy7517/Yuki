import { mount, Text, View } from "nsh";
import { uiText } from "../../src/i18n";

// A counted line, filled and not: what the onboarding and settings rows read.
function Fixture() {
  return (
    <View>
      <Text testID="count">{uiText("sourceModelCount", { count: 3 })}</Text>
      <Text testID="untouched">
        {uiText("sourceModelCount", { models: 3 })}
      </Text>
    </View>
  );
}

mount(Fixture);
